/**
 * 全局搜索的**资产类资源域**：文件（hardlink 表）、资金记录（转账 / 红包 / 撤回）。
 *
 * 从 `unified-search.ts` 拆出（2026-11-29）。资金域的金额/方向辅助函数只服务
 * 记录域，所以跟着一起搬 —— 它们合起来才看得出「一列金额有三种单位」的全貌。
 *
 * @module query/unified-search-assets
 */
import { resolveSelfUsername } from '../config/resolve.ts'
import { fmtDateTimeSec } from '../format.ts'
import type { UnifiedSearchFile, UnifiedSearchRecord, UnifiedSearchResourceDomain, UnifiedSearchSnapshot } from '../types.ts'
import { withDb } from './db-open.ts'
import { resolveChatIdentity, resolveTalkerUsername } from './message-identity.ts'
import { contactMeta, shardCatalogDirs } from './meta.ts'
import { parseMessageContent } from './parse.ts'
import { parseCnyAmount } from './payment-money.ts'
import { queryRecords } from './records.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cellString, like, loadRecordSessionTitles, noteFailure, storedChatAliases, tableColumns } from './unified-search-shared.ts'
import type { DomainErrorMap, DomainFailure, TimeRange, UnifiedSearchOptions, UnifiedSearchRecordInternal } from './unified-search-shared.ts'

export function searchFiles(
  sink: DomainFailure[],
  decryptedDir: string,
  q: string,
  cap: number,
  range?: TimeRange,
  username?: string,
  opts?: UnifiedSearchOptions,
): UnifiedSearchFile[] {
  const p = join(decryptedDir, 'hardlink', 'hardlink.db')
  // hardlink 表没有会话列；会话过滤无法在这里执行。
  if (username) {
    sink.push({
      domain: '文件',
      key: 'files',
      reason: 'unsupported_scope: 文件检索不支持按会话过滤',
    })
    return []
  }
  if (!existsSync(p)) {
    if (opts?.reportMissing) {
      sink.push({
        domain: '文件',
        key: 'files',
        reason: 'not_configured: 还没有文件索引数据（hardlink.db 不存在）：请先完成解密，或在微信里收发文件让该库生成',
      })
    }
    return []
  }
  const hasQuery = q.trim() !== ''
  const wantedCategory = opts?.fileCategory ?? 'all'
  const fileOrder = opts?.fileOrder ?? 'recent'
  const minSize = opts?.minSize
  const maxSize = opts?.maxSize
  const hasSizeFilter = minSize !== undefined || maxSize !== undefined
  try {
    return withDb(p, (db) => {
      const out: UnifiedSearchFile[] = []
      let seenTable = false
      for (const table of ['image_hardlink_info_v4', 'file_hardlink_info_v4', 'video_hardlink_info_v4']) {
        if (wantedCategory !== 'all' && fileCategory(table) !== wantedCategory) continue
        const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined
        if (!has) continue
        const cols = tableColumns(db, table)
        const nameCol = cols.has('file_name') ? 'file_name' : cols.has('fileName') ? 'fileName' : ''
        const md5Col = cols.has('md5') ? 'md5' : ''
        const sizeCol = cols.has('file_size') ? 'file_size' : cols.has('fileSize') ? 'fileSize' : ''
        if (!nameCol) continue
        seenTable = true
        const timeCol = cols.has('modify_time')
          ? 'modify_time'
          : cols.has('send_time')
            ? 'send_time'
            : cols.has('create_time') ? 'create_time' : ''
        if (range && timeCol === '') {
          sink.push({
            domain: '文件',
            key: 'files',
            reason: 'unsupported_scope: 该文件表没有 modify_time/send_time 列，无法应用日期范围',
          })
          continue
        }
        if (hasSizeFilter && sizeCol === '') {
          sink.push({
            domain: '文件',
            key: 'files',
            reason: 'unsupported_scope: 该文件表没有 file_size 列，无法按体积过滤',
          })
          continue
        }
        const conditions: string[] = []
        const params: Array<string | number> = []
        if (hasQuery) {
          // 名称/MD5 的 OR 必须整体加括号；否则后面的范围条件只会约束 MD5 分支。
          conditions.push(md5Col ? `(${nameCol} LIKE ? OR ${md5Col} LIKE ?)` : `${nameCol} LIKE ?`)
          params.push(like(q))
          if (md5Col) params.push(like(q))
        }
        if (range && timeCol !== '') {
          if (range.fromSec > 0) {
            conditions.push(`${timeCol} >= ?`)
            params.push(range.fromSec)
          }
          if (range.toSec > 0) {
            conditions.push(`${timeCol} <= ?`)
            params.push(range.toSec)
          }
        }
        if (hasSizeFilter && sizeCol !== '') {
          if (minSize !== undefined) {
            conditions.push(`${sizeCol} >= ?`)
            params.push(minSize)
          }
          if (maxSize !== undefined) {
            conditions.push(`${sizeCol} <= ?`)
            params.push(maxSize)
          }
        }
        const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''
        const orderSql = fileOrder === 'size' && sizeCol !== ''
          ? ` ORDER BY ${sizeCol} DESC`
          : (timeCol !== '' ? ` ORDER BY ${timeCol} DESC` : '')
        // 每张表各取 cap 条，再跨表全局排序 —— 否则「图片表先占满」会让最新文件被截掉。
        const rows = db.prepare(`SELECT ${nameCol} AS n, ${md5Col || "'0'"} AS m, ${sizeCol || '0'} AS s, ${timeCol || '0'} AS t FROM ${table}${whereSql}${orderSql} LIMIT ?`)
          .all(...params, cap) as Array<{ n: unknown; m: unknown; s: unknown; t: unknown }>
        for (const r of rows) {
          const modifyTime = Number(r.t ?? 0)
          out.push({
            fileName: cellString(r.n),
            md5: cellString(r.m),
            size: Number(r.s ?? 0),
            category: fileCategory(table),
            time: fmtDateTimeSec(modifyTime),
            modifyTime,
          })
        }
      }
      if (opts?.reportMissing && !seenTable) {
        sink.push({
          domain: '文件',
          key: 'files',
          reason: 'not_configured: 文件索引库里没有可读的文件表（image/file/video hardlink），无法列出文件',
        })
      }
      if (fileOrder === 'size') {
        out.sort((a, b) => b.size - a.size || b.modifyTime - a.modifyTime)
      } else {
        out.sort((a, b) => b.modifyTime - a.modifyTime)
      }
      return out.slice(0, cap)
    })
  } catch (e) {
    noteFailure(sink, '文件', 'files', e)
    return []
  }
}

/**
 * Resolve a transfer/red-packet session to a human-readable title.
 *
 * `contactMeta` intentionally stores the raw username when a contact has no
 * remark or nickname, so "name === username" must still count as unresolved.
 * For private chats we only use a participant as a fallback when the logged-in
 * account is known: this lets us ignore "self" and avoids putting the user's
 * own name on a record whose peer is still unknown.
 */
function recordIdentity(
  session: string,
  names: Map<string, string>,
  enterpriseNames: ReadonlyMap<string, string>,
  sessionTitles: ReadonlyMap<string, string>,
  participants: string[],
  selfUsername: string,
): { name: string; enterpriseName?: string } {
  if (session === '') return { name: '未命名会话' }
  const direct = names.get(session)?.trim() ?? ''
  const sessionEnterpriseName = enterpriseNames.get(session)?.trim()
  if (direct !== '' && direct !== session) {
    return {
      name: direct,
      ...(sessionEnterpriseName ? { enterpriseName: sessionEnterpriseName } : {}),
    }
  }

  const sessionTitle = sessionTitles.get(session)?.trim() ?? ''
  if (sessionTitle !== '' && sessionTitle !== session) {
    return {
      name: sessionTitle,
      ...(sessionEnterpriseName ? { enterpriseName: sessionEnterpriseName } : {}),
    }
  }

  if (/^wxid_/i.test(session) && selfUsername !== '') {
    const candidates = new Map<string, string>()
    for (const participant of participants) {
      const id = participant.trim()
      if (id === '' || id === session || id === selfUsername) continue
      const name = names.get(id)?.trim() ?? ''
      if (name !== '' && name !== id) candidates.set(id, name)
    }
    if (candidates.size === 1) {
      const [username, name] = [...candidates.entries()][0] ?? []
      if (username !== undefined && name !== undefined) {
        const enterpriseName = enterpriseNames.get(username)?.trim()
        return {
          name,
          ...(enterpriseName ? { enterpriseName } : {}),
        }
      }
    }
  }

  if (session.endsWith('@chatroom')) return { name: '未知群聊' }
  if (/^gh_/i.test(session)) return { name: '未知公众号' }
  if (/^wxid_/i.test(session)) return { name: '未知联系人' }
  return {
    name: session,
    ...(sessionEnterpriseName ? { enterpriseName: sessionEnterpriseName } : {}),
  }
}

/**
 * 记录表里可能出现的金额列（真机 schema 目前**没有**金额列：金额在支付卡片的
 * `wcpayinfo.feedesc` 里，由 `resolveRecordMoney` 从消息分片解析）。
 * 这里仍按列名探测，兼容未来/第三方 schema；金额列只在消息解析不到时兜底。
 */
const RECORD_AMOUNT_COLUMNS: ReadonlyArray<{ name: string; unit: 'cents' | 'yuan' }> = [
  { name: 'amount_cents', unit: 'cents' },
  { name: 'total_fee', unit: 'cents' },
  { name: 'pay_amount', unit: 'yuan' },
  { name: 'transfer_amount', unit: 'yuan' },
  { name: 'amount', unit: 'yuan' },
]

function recordAmountColumn(cols: Set<string>): { name: string; unit: 'cents' | 'yuan' } | undefined {
  return RECORD_AMOUNT_COLUMNS.find(column => cols.has(column.name))
}

/** 金额列 → 分；非法值返回 `null`（= 有列但读不出金额）。 */
function columnAmountCents(value: unknown, unit: 'cents' | 'yuan'): number | null {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return unit === 'cents' ? Math.round(n) : Math.round(n * 100)
}

interface PaymentMessageInfo {
  kind: 'transfer' | 'redpacket'
  cents: number | null
}

/** 支付卡片 XML → 类型 + 金额（分）；不是转账/红包消息时返回 undefined。 */
function paymentInfoFromContent(content: string): PaymentMessageInfo | undefined {
  if (content === '') return undefined
  const rich = parseMessageContent(49, content, false).rich
  if (rich?.type === 'transfer') return { kind: 'transfer', cents: parseCnyAmount(rich.title).cents }
  if (rich?.type === 'redpacket') return { kind: 'redpacket', cents: parseCnyAmount(rich.amount).cents }
  return undefined
}

/**
 * 从消息分片解析支付卡片的金额。
 *
 * 转账/红包表只有状态与单号，金额只存在于卡片 XML（`feedesc`）。这里按
 * `server_id` 两趟命中（整型等值走索引，文本 CAST 兜底），与账本同口径；
 * 只在工具路径开启，避免全局搜索每次按键都扫分片。
 * @param decryptedDir - 解密数据根。
 * @param serverIds - 当前结果页的消息服务端 id。
 * @returns server_id → 支付信息；解析不到的行不在 Map 里（调用方按「金额未知」展示）。
 */
export function resolveRecordMoney(
  decryptedDir: string,
  serverIds: readonly string[],
): Map<string, PaymentMessageInfo> {
  const out = new Map<string, PaymentMessageInfo>()
  const pending = [...new Set(serverIds.map(id => id.trim()).filter(id => id !== '' && id !== '0'))]
  if (pending.length === 0) return out
  const numeric = new Map<string, bigint>()
  for (const id of pending) {
    if (/^\d+$/.test(id)) {
      try { numeric.set(id, BigInt(id)) } catch { /* 非纯数字走文本兜底 */ }
    }
  }
  const shards = shardCatalogDirs(decryptedDir, ['message'])
  if (shards.length === 0) return out
  const scan = (serverExpr: string, params: Array<string | bigint>): void => {
    if (params.length === 0) return
    const placeholders = params.map(() => '?').join(',')
    for (const shard of shards) {
      // 只 SELECT CAST(... AS TEXT)：64 位 server_id 不经过 Number 读取，
      // 因此不需要 readBigInts，也能复用 withDb 的「必关」纪律。
      try {
        withDb(shard.file, (db) => {
          for (const [table, meta] of shard.tables) {
            if (!meta.cols.has('server_id') || !meta.cols.has('message_content')) continue
            try {
              const rows = db.prepare(
                `SELECT CAST(${serverExpr} AS TEXT) AS sid, message_content AS mc FROM "${table}" WHERE ${serverExpr} IN (${placeholders})`,
              ).all(...params) as Array<Record<string, unknown>>
              for (const row of rows) {
                const sid = cellString(row['sid']).trim()
                if (sid === '' || out.has(sid)) continue
                const info = paymentInfoFromContent(cellString(row['mc']))
                if (info) out.set(sid, info)
              }
            } catch { /* 单表读不动不影响其余分片 */ }
          }
        })
      } catch { /* 分片打不开：跳过 */ }
      if (out.size >= pending.length) return
    }
  }
  const numericIds = [...numeric.values()]
  if (numericIds.length > 0) scan('server_id', numericIds)
  const leftover = pending.filter(id => !out.has(id))
  if (leftover.length > 0) scan('CAST(server_id AS TEXT)', leftover)
  return out
}

/** 转账状态：字段域未验证，只展示原始值；`invalid_time` 是能直接证明的失效标记。 */
function transferStatusLabel(paySubType: unknown, invalidTime: unknown): string {
  const parts: string[] = []
  if (paySubType !== null && paySubType !== undefined && String(paySubType) !== '') {
    parts.push(`状态值 ${String(paySubType)}`)
  }
  if (Number(invalidTime ?? 0) > 0) parts.push('已失效')
  return parts.length > 0 ? parts.join('，') : '状态未知'
}

/** 红包状态：`hb_status/receive_status` 没有权威映射，只展示原始值（与面板一致）。 */
function redpacketStatusLabel(hbStatus: unknown, receiveStatus: unknown): string {
  if ((hbStatus === null || hbStatus === undefined) && (receiveStatus === null || receiveStatus === undefined)) {
    return '状态未知'
  }
  const hb = hbStatus === null || hbStatus === undefined ? '—' : String(hbStatus)
  const receive = receiveStatus === null || receiveStatus === undefined ? '—' : String(receiveStatus)
  return `原始状态 ${hb}/${receive}`
}

/** 收支方向：当前登录账号是付款方 = 支出，是收款方 = 收入；无法判定时不猜。 */
function recordDirection(
  kind: 'transfers' | 'redpackets',
  self: string,
  payer: string,
  receiver: string,
  sender: string,
): 'in' | 'out' | 'unknown' {
  if (self === '') return 'unknown'
  if (kind === 'transfers') {
    if (payer !== '' && payer === self) return 'out'
    if (receiver !== '' && receiver === self) return 'in'
    return 'unknown'
  }
  // 红包表没有收款方：发送人是自己 = 支出；否则在已知自己账号时按收入处理（与账本同口径）。
  if (sender === '') return 'unknown'
  return sender === self ? 'out' : 'in'
}

/**
 * Transfers/red packets whose session matches the query.
 *
 * 空 query = 最近记录；`recordKind`/`direction`/金额区间在取到候选行后统一过滤
 * （金额来自消息卡片，无法在 SQL 里比较）。`revokes` 复用 `queryRecords` 的撤回域。
 */
export function searchRecords(
  sink: DomainFailure[],
  decryptedDir: string,
  q: string,
  cap: number,
  range?: TimeRange,
  username?: string,
  opts?: UnifiedSearchOptions,
): UnifiedSearchRecord[] {
  const p = join(decryptedDir, 'general', 'general.db')
  const hasQuery = q.trim() !== ''
  const recordKind = opts?.recordKind ?? 'all'
  const directionFilter = opts?.direction ?? 'all'
  const order = opts?.order === 'oldest' ? 'asc' : 'desc'
  const minCents = typeof opts?.minAmountCents === 'number' && Number.isFinite(opts.minAmountCents)
    ? opts.minAmountCents
    : undefined
  const maxCents = typeof opts?.maxAmountCents === 'number' && Number.isFinite(opts.maxAmountCents)
    ? opts.maxAmountCents
    : undefined
  const hasAmountFilter = minCents !== undefined || maxCents !== undefined
  if (recordKind === 'revokes' && (directionFilter !== 'all' || hasAmountFilter)) {
    sink.push({
      domain: '转账红包',
      key: 'records',
      reason: 'unsupported_scope: 撤回记录没有收支方向和金额，不能按该条件过滤',
    })
    return []
  }
  const wantsMoneyKinds = recordKind === 'all' || recordKind === 'transfers' || recordKind === 'redpackets'
  if (!existsSync(p)) {
    if (opts?.reportMissing) {
      sink.push({
        domain: '转账红包',
        key: 'records',
        reason: 'not_configured: 还没有资金往来数据（general.db 不存在）：请先完成解密，或在微信里打开过转账/红包页面让该库生成',
      })
    }
    return []
  }
  const self = wantsMoneyKinds ? resolveSelfUsername(decryptedDir).trim() : ''
  if (wantsMoneyKinds && directionFilter !== 'all' && self === '') {
    sink.push({
      domain: '转账红包',
      key: 'records',
      reason: 'unsupported_scope: 无法确定当前登录账号，不能按收支方向过滤',
    })
    return []
  }
  // 方向/金额过滤是后置的：先多取候选，避免前 cap 条都被过滤掉后结果虚假为空。
  const scanCap = directionFilter !== 'all' || hasAmountFilter
    ? Math.min(Math.max(cap * 5, 50), 300)
    : cap
  const tables: Array<['transferTable' | 'redEnvelopeTable', 'transfers' | 'redpackets']> = []
  if (recordKind === 'all' || recordKind === 'transfers') tables.push(['transferTable', 'transfers'])
  if (recordKind === 'all' || recordKind === 'redpackets') tables.push(['redEnvelopeTable', 'redpackets'])
  try {
    return withDb(p, (db) => {
      const out: UnifiedSearchRecordInternal[] = []
      const meta = contactMeta(decryptedDir)
      const names = meta.names
      const sessionTitles = loadRecordSessionTitles(decryptedDir)
      let identitySelf: string | undefined
      let foundMoneyTable = false
      for (const [table, kind] of tables) {
        const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined
        if (!has) {
          // kind=all 时少一张表不代表整个域缺库（另一张表仍可能命中）；
          // 只有显式点名该类型时才报 not_configured。
          if (opts?.reportMissing && recordKind === kind) {
            sink.push({
              domain: '转账红包',
              key: 'records',
              reason: `not_configured: 资金往来库里没有 ${table} 表，无法列出${kind === 'transfers' ? '转账' : '红包'}记录`,
            })
          }
          continue
        }
        foundMoneyTable = true
        const cols = tableColumns(db, table)
        const sessionCol = cols.has('session_name') ? 'session_name' : cols.has('SessionName') ? 'SessionName' : ''
        if (!sessionCol) {
          sink.push({ domain: '转账红包', key: 'records', reason: `记录表 ${table} 缺少会话列，无法列出记录` })
          continue
        }
        // 与「转账红包」面板对齐：转账还能按单号查、红包还能按发送人查
        const idCol = kind === 'transfers'
          ? (cols.has('transfer_id') ? 'transfer_id' : '')
          : (cols.has('sender_user_name') ? 'sender_user_name' : '')
        const timeCol = kind === 'transfers'
          ? (cols.has('begin_transfer_time') ? 'begin_transfer_time' : '')
          : (cols.has('last_update_time') ? 'last_update_time' : '')
        const serverCol = cols.has('message_server_id') ? 'CAST(message_server_id AS TEXT)' : "''"
        const transferCol = kind === 'transfers' && cols.has('transfer_id') ? 'transfer_id' : "''"
        const payerCol = kind === 'transfers' && cols.has('pay_payer') ? 'pay_payer' : "''"
        const receiverCol = kind === 'transfers' && cols.has('pay_receiver') ? 'pay_receiver' : "''"
        const senderCol = kind === 'redpackets' && cols.has('sender_user_name') ? 'sender_user_name' : "''"
        const paySubCol = kind === 'transfers' && cols.has('pay_sub_type') ? 'pay_sub_type' : ''
        const invalidCol = kind === 'transfers' && cols.has('invalid_time') ? 'invalid_time' : ''
        const hbStatusCol = kind === 'redpackets' && cols.has('hb_status') ? 'hb_status' : ''
        const receiveStatusCol = kind === 'redpackets' && cols.has('receive_status') ? 'receive_status' : ''
        const amountColumn = recordAmountColumn(cols)
        if (range && timeCol === '') {
          sink.push({
            domain: '转账红包',
            key: 'records',
            reason: 'unsupported_scope: 该记录表没有时间列，无法应用日期范围',
          })
          continue
        }
        const displayName = username ? names.get(username) : undefined
        const scopeAliases = username ? storedChatAliases(username, displayName) : []
        const conditions: string[] = []
        const params: Array<string | number> = []
        if (hasQuery) {
          conditions.push(`(${sessionCol} LIKE ?${idCol ? ` OR ${idCol} LIKE ?` : ''})`)
          params.push(like(q))
          if (idCol) params.push(like(q))
        }
        if (username) {
          conditions.push(`(${scopeAliases.map(() => `${sessionCol} = ?`).join(' OR ')})`)
          params.push(...scopeAliases)
        }
        if (range && timeCol !== '') {
          if (range.fromSec > 0) {
            conditions.push(`${timeCol} >= ?`)
            params.push(range.fromSec)
          }
          if (range.toSec > 0) {
            conditions.push(`${timeCol} <= ?`)
            params.push(range.toSec)
          }
        }
        const whereSql = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''
        const orderSql = timeCol !== '' ? ` ORDER BY ${timeCol} ${order === 'asc' ? 'ASC' : 'DESC'}` : ''
        const rows = db.prepare(
          `SELECT ${sessionCol} AS s, ${timeCol || '0'} AS t, ${serverCol} AS sid, ${transferCol} AS tid,`
          + ` ${payerCol} AS payer, ${receiverCol} AS receiver, ${senderCol} AS sender,`
          + ` ${paySubCol || 'NULL'} AS pst, ${invalidCol || 'NULL'} AS inv,`
          + ` ${hbStatusCol || 'NULL'} AS hs, ${receiveStatusCol || 'NULL'} AS rs,`
          + ` ${amountColumn ? amountColumn.name : 'NULL'} AS amt`
          + ` FROM ${table}${whereSql}${orderSql} LIMIT ?`,
        ).all(...params, scanCap) as Array<Record<string, unknown>>
        for (const r of rows) {
          const storedSession = cellString(r['s'])
          if (!storedSession) continue
          const chatIdentity = resolveChatIdentity(decryptedDir, storedSession)
          const session = chatIdentity.username
          const messageServerId = cellString(r['sid'])
          const transferId = cellString(r['tid'])
          const payer = cellString(r['payer']).trim()
          const receiver = cellString(r['receiver']).trim()
          const sender = cellString(r['sender']).trim()
          const participants = [payer, receiver, sender].filter(Boolean)
          const directName = names.get(session)?.trim() ?? ''
          if (
            participants.length > 0
            && identitySelf === undefined
            && (directName === '' || directName === session)
          ) {
            identitySelf = self || resolveSelfUsername(decryptedDir).trim()
          }
          const displayIdentity = recordIdentity(
            session || chatIdentity.displayName,
            names,
            meta.enterpriseNames,
            sessionTitles,
            participants,
            identitySelf ?? '',
          )
          const timeSec = Number(r['t'] ?? 0)
          out.push({
            kind,
            recordKind: kind,
            name: displayIdentity.name,
            ...(displayIdentity.enterpriseName ? { enterpriseName: displayIdentity.enterpriseName } : {}),
            session,
            time: fmtDateTimeSec(timeSec),
            sourceId: transferId || messageServerId || `${kind}:${session || '未命名会话'}:${fmtDateTimeSec(timeSec)}`,
            timeSec,
            ...(transferId ? { transferId } : {}),
            ...(messageServerId ? { messageServerId } : {}),
            direction: recordDirection(kind, self, payer, receiver, sender),
            statusLabel: kind === 'transfers'
              ? transferStatusLabel(r['pst'], r['inv'])
              : redpacketStatusLabel(r['hs'], r['rs']),
            amountCents: amountColumn ? columnAmountCents(r['amt'], amountColumn.unit) : undefined,
          })
        }
      }
      // 两张资金表都不存在才算「记录域未配置」；一张缺表只影响该类型。
      if (opts?.reportMissing && wantsMoneyKinds && !foundMoneyTable) {
        sink.push({
          domain: '转账红包',
          key: 'records',
          reason: 'not_configured: 资金往来库里没有 transferTable/redEnvelopeTable 表，无法列出转账/红包记录',
        })
      }
      // 撤回记录：没有金额/方向，按时间与其余记录合并排序。
      if ((recordKind === 'all' || recordKind === 'revokes') && !hasAmountFilter) {
        const hasRevokeTable = db.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='revokebatchmessage'",
        ).get() !== undefined
        if (!hasRevokeTable) {
          // kind=all 时看不到撤回列表是常态（很多机器没有插件缓存），不报缺库。
          if (opts?.reportMissing && recordKind === 'revokes') {
            sink.push({
              domain: '转账红包',
              key: 'records',
              reason: 'not_configured: 资金往来库里没有 revokebatchmessage 表，无法列出撤回记录',
            })
          }
        } else {
          const revokes = queryRecords(decryptedDir, 'revokes', scanCap, 0, hasQuery ? q : undefined, {
            ...(range ? { from: range.fromSec, to: range.toSec } : {}),
            direction: order,
          })
          if (revokes.readError) {
            sink.push({ domain: '转账红包', key: 'records', reason: revokes.readError })
          }
          for (const item of revokes.items) {
            const storedSession = cellString(item['session_name'])
            const session = storedSession ? resolveTalkerUsername(decryptedDir, storedSession) : ''
            const timeSec = Number(item['msg_create_time'] ?? 0)
            const displayName = cellString(item['session_display']).trim()
              || (session ? names.get(session)?.trim() ?? '' : '')
              || storedSession
              || '未命名会话'
            const enterpriseName = cellString(item['session_enterprise']).trim()
            const sourceId = cellString(item['msg_unique_id'])
              || cellString(item['local_id'])
              || `${session || '未命名会话'}:${fmtDateTimeSec(timeSec)}`
            out.push({
              kind: 'revokes',
              recordKind: 'revokes',
              name: displayName,
              ...(enterpriseName ? { enterpriseName } : {}),
              session,
              time: fmtDateTimeSec(timeSec),
              sourceId,
              timeSec,
              direction: 'unknown',
              statusLabel: '已撤回',
            })
          }
        }
      }
      // 金额兜底：支付卡片 XML 是权威来源；记录表的金额列只在解析不到时使用。
      if (opts?.resolveRecordMoney) {
        const serverIds = out
          .filter(record => record.recordKind !== 'revokes' && (record.messageServerId ?? '') !== '')
          .map(record => record.messageServerId as string)
        const money = resolveRecordMoney(decryptedDir, serverIds)
        for (const record of out) {
          if (record.recordKind === 'revokes') continue
          const serverId = record.messageServerId ?? ''
          const info = serverId !== '' ? money.get(serverId) : undefined
          if (!info) continue
          if (record.recordKind === 'transfers' && info.kind !== 'transfer') continue
          if (record.recordKind === 'redpackets' && info.kind !== 'redpacket') continue
          if (typeof info.cents === 'number') record.amountCents = info.cents
        }
      }
      const kept = out.filter((record) => {
        if (record.recordKind === 'revokes') {
          return directionFilter === 'all' && !hasAmountFilter
        }
        if (directionFilter !== 'all' && record.direction !== directionFilter) return false
        if (hasAmountFilter) {
          if (typeof record.amountCents !== 'number') return false
          if (minCents !== undefined && record.amountCents < minCents) return false
          if (maxCents !== undefined && record.amountCents > maxCents) return false
        }
        return true
      })
      kept.sort((a, b) => {
        const delta = (a.timeSec ?? 0) - (b.timeSec ?? 0)
        if (delta !== 0) return order === 'asc' ? delta : -delta
        const kindCompare = (a.recordKind ?? '').localeCompare(b.recordKind ?? '')
        return kindCompare !== 0 ? kindCompare : (a.sourceId ?? '').localeCompare(b.sourceId ?? '')
      })
      return kept.slice(0, cap)
    })
  } catch (e) {
    noteFailure(sink, '转账红包', 'records', e)
    return []
  }
}

interface UnifiedSearchPreparation {
  ok: true
  q: string
  cap: number
  range?: TimeRange
  failures: DomainFailure[]
  domainErrors: DomainErrorMap
  /** 工具路径显式指定的资源域；`undefined` = 旧语义（空查询不跑任何域）。 */
  domains?: Set<UnifiedSearchResourceDomain>
}

export type UnifiedSearchPrepared =
  | UnifiedSearchPreparation
  | { ok: false; snapshot: UnifiedSearchSnapshot }


/** hardlink 表 → 文件大类。 */
export function fileCategory(table: string): string {
  if (table.startsWith('image_')) return 'image'
  if (table.startsWith('video_')) return 'video'
  return 'file'
}
