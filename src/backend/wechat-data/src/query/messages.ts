/**
 * Message queries over st_control's decrypted message DBs (wechat 4.x).
 * Each talker's messages live in a `Msg_<md5(username)>` table spread across
 * message_<n>.db / biz_message_<n>.db shards; the shard is located by scanning
 * for the table.
 *
 * Sender identity mirrors st_control: `real_sender_id` is an internal rowid
 * resolved through each shard's Name2Id table (rowid -> wxid); when that is
 * empty the content `wxid_xxx:\n` prefix is used. `is_self` is computed
 * (the raw `is_sender` column does not exist in wechat 4.x) by comparing the
 * sender with the logged-in account wxid. An empty Name2Id row only means the
 * logged-in account when the shard has no explicit row for it — see
 * `message-attribution.ts#shardMarksSelfWithEmptyRow`.
 *
 * Pagination is keyset-based on `sort_seq` (the millisecond-level stable
 * order key), matching st_control: newer messages have a larger sort_seq, and
 * the next page cursor is the smallest sort_seq of the current page. Sorting
 * by `create_time` + OFFSET is unstable — many WeChat 4.x rows share a
 * second-precision create_time, so OFFSET pages silently skip/duplicate rows.
 * `message_content` may be zstd-compressed (magic 0x28B52FFD) or GBK; both
 * are decoded here so text/rich parsing sees the real content.
 *
 * ## 2026-11-29：拆成 4 份（M21 单文件 ≤1000 行）
 *
 *   · `messages-decode`  类型归一 + 内容解码（纯函数，零表访问）
 *   · `messages-shards`  分片定位与行读取（唯一知道「表在哪个 db」的地方）
 *   · `messages-rows`    原始行 → 对外消息（发送者归因、企业消息展开）
 *   · 本文件              五个查询入口
 *
 * @module query/messages
 */
import type { MessageTypeStat, MessagesSnapshot, WechatMessage } from '../types.ts'
import { boundedSet, cachedBySigAsync, contactMeta, fileSigOf, shardCatalog, shardCatalogSig } from './meta.ts'
import { yieldToLoop } from './search-build.ts'
import { clampLimit } from './limits.ts'
import { DatabaseSync } from './db-open.ts'
import { resolveChatIdentity } from './message-identity.ts'
import {
  chatIdentityFields,
  msgTableName,
  queryShardRows,
  queryShardRowsWith,
  rawColumnSelection,
  rawMsgRow,
  unresolvedChatSnapshot,
  withShards,
  type MsgServerIdLookup,
  type MsgShard,
  type RawMsgRow,
} from './messages-shards.ts'
import { toWechatMessages } from './messages-rows.ts'
import { decodeBlobText, msgText, msgTypeLabel, normalizeMsgType, withRichEnterprise } from './messages-decode.ts'
import { parseMessageContent, RENDER_LABEL, classifyRender } from './parse.ts'
import { createEnterpriseDisplayIndex } from './enterprise-display.ts'
/**
 * 打开一批消息分片，把连接交给回调使用，并在回调返回/抛错后无条件关闭。
 *
 * 打开失败的分片直接跳过；句柄所有权不跨出这个 helper，调用点不用再各写一遍
 * `finally` 循环关闭。
 */
export function queryNewMessages(
  decryptedDir: string,
  /** 会话微信 ID —— 同一个概念的正名见 `WechatSession.username`（P3-6：问答链沿用库里更早的列名）。 */
  talker: string,
  after: number,
  limit?: number,
  selfUsername?: string,
  afterLocalId?: number,
): MessagesSnapshot {
  const identity = resolveChatIdentity(decryptedDir, talker)
  if (!identity.username) return unresolvedChatSnapshot(identity)
  const canonicalTalker = identity.username
  const table = msgTableName(canonicalTalker)
  return withShards(decryptedDir, table, (shards) => {
    if (shards.length === 0) return { messages: [], total: 0, hasMore: false, ...chatIdentityFields(identity) }
    // 负值在 SQLite 的 `LIMIT -1` 里等于「整表物化」，NaN/小数则直接抛错；
    // 统一夹到 [1, 1000]。正常分页语义（默认 200）不变。
    const cap = clampLimit(limit, 200, 1000)
    const localAfter = afterLocalId !== undefined && Number.isSafeInteger(afterLocalId) && afterLocalId >= 0
      ? afterLocalId
      : undefined
    const merged: RawMsgRow[] = []
    for (const shard of shards) {
      merged.push(...queryShardRowsWith(
        shard, table, undefined, after, cap + 1, true, undefined, undefined, localAfter, selfUsername,
      ))
    }
    merged.sort((a, b) => a.sortSeq - b.sortSeq || a.localId - b.localId)
    const hasMore = merged.length > cap
    const rows = merged.slice(0, cap)
    const last = rows[rows.length - 1]
    const meta = contactMeta(decryptedDir)
    const contactNames = meta.names
    const isGroup = canonicalTalker.endsWith('@chatroom')
    const messages = toWechatMessages(rows, canonicalTalker, isGroup, contactNames, meta.enterpriseNames, selfUsername)
    const out: MessagesSnapshot = {
      messages,
      total: messages.length,
      hasMore,
      ...(last === undefined ? {} : { cursor: last.sortSeq, cursorLocalId: last.localId }),
      ...chatIdentityFields(identity),
    }
    if (selfUsername && selfUsername.length > 0) out.selfWxid = selfUsername
    return out
  })
}

interface MessageStats {
  total: number
  typeStats: MessageTypeStat[]
}

const statsCache = new Map<string, { sig: string; stats: MessageStats }>()

/**
 * Fingerprint the shard files backing one talker's table.
 *
 * 用 `fileSigOf`（纳秒 mtime + size + change counter + **WAL 尾巴**）而不是裸
 * `mtimeMs:size`：WAL 模式下新消息先落 `-wal`，主库可能长时间不变 —— 旧口径
 * 会把「刚收到一条」的统计缓存判成没变。
 */
function shardStatsFingerprint(shards: MsgShard[]): string {
  return shards.map((s) => `${s.file}:${fileSigOf(s.file)}`).join('|')
}

/** Cached per-talker typeStats + total; invalidated by shard file signatures. */
function messageStats(decryptedDir: string, table: string, shards: MsgShard[]): MessageStats {
  const sig = shardStatsFingerprint(shards)
  const key = decryptedDir + ':' + table
  const hit = statsCache.get(key)
  if (hit && hit.sig === sig) return hit.stats
  const statsMap = new Map<number, number>()
  // 总数从 GROUP BY 的结果里累加：旧实现为拿 total 再对每张分片跑一次
  // `COUNT(*)`，等于每拍把同一批行扫两遍（导出/轮询都会走到这里）。
  let total = 0
  for (const shard of shards) {
    const { db, cols } = shard
    if (!cols.has('local_type')) {
      try { total += Number(db.prepare('SELECT COUNT(*) AS c FROM ' + table).get()?.c ?? 0) } catch { /* skip */ }
      continue
    }
    try {
      const rows = db.prepare('SELECT local_type AS t, COUNT(*) AS c FROM ' + table + ' GROUP BY local_type').all() as Array<{ t: number; c: number }>
      for (const r of rows) {
        total += r.c
        const key2 = normalizeMsgType(r.t)
        statsMap.set(key2, (statsMap.get(key2) ?? 0) + r.c)
      }
    } catch { /* skip */ }
  }
  const typeStats = [...statsMap.entries()]
    .map(([type, count]) => ({ type, label: msgTypeLabel(type), count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
  const stats: MessageStats = { total, typeStats }
  boundedSet(statsCache, key, { sig, stats }, 512)
  return stats
}

/** Resolve the composite global order bound for one conversation-scoped local id. */
function messageOrderBound(
  shards: MsgShard[],
  table: string,
  localId: number,
): { order: number; localId: number } | undefined {
  let bound: { order: number; localId: number } | undefined
  for (const shard of shards) {
    if (!shard.cols.has('local_id')) continue
    const orderCol = shard.cols.has('sort_seq') ? 'sort_seq' : 'local_id'
    try {
      const row = shard.db.prepare(
        `SELECT ${orderCol} AS ord FROM "${table}" WHERE local_id = ? ORDER BY ${orderCol} DESC LIMIT 1`,
      ).get(Math.trunc(localId)) as { ord?: unknown } | undefined
      const order = Number(row?.ord ?? Number.NaN)
      if (!Number.isFinite(order)) continue
      if (bound === undefined || order > bound.order) bound = { order, localId: Math.trunc(localId) }
    } catch {
      // A damaged/older shard is skipped; a missing bound is reported as not found.
    }
  }
  return bound
}

/**
 * Read one talker's messages (keyset pagination across all shards).
 * @param decryptedDir - decrypted data root.
 * @param talker - conversation username.
 * @param limit - max rows (per page).
 * @param cursor - previous page's smallest sort_seq (exclusive), or undefined for the newest page.
 * @param selfUsername - logged-in account wxid (used to mark own messages);
 *   when empty, a private-chat heuristic compares the sender against the talker.
 * @param cursorLocalId - 上一页最后一行的 local_id。与 cursor 组成复合游标，
 *   用于消除 sort_seq 重复导致的分页丢消息；不传则退回只按 sort_seq 分页。
 * @param beforeLocalId - optional target local id. When present, the page ends at
 *   this message (inclusive), so jumping to an old quote does not require paging
 *   through the entire conversation.
 * @returns the messages snapshot.
 */
export function queryMessages(
  decryptedDir: string,
  /** 会话微信 ID —— 同一个概念的正名见 `WechatSession.username`（P3-6：问答链沿用库里更早的列名）。 */
  talker: string,
  limit?: number,
  cursor?: number,
  selfUsername?: string,
  cursorLocalId?: number,
  beforeLocalId?: number,
): MessagesSnapshot {
  // Defensive boundary: old annual reports / cached navigation targets may
  // still contain Msg_ table hashes. Resolve before deriving the table name so
  // those links no longer open an empty conversation.
  const identity = resolveChatIdentity(decryptedDir, talker)
  if (!identity.username) return unresolvedChatSnapshot(identity)
  const canonicalTalker = identity.username
  const table = msgTableName(canonicalTalker)
  return withShards(decryptedDir, table, (shards) => {
    if (shards.length === 0) return { messages: [], total: 0, ...chatIdentityFields(identity) }
    // 见 `clampLimit`：负值会让 SQLite 返回全表，NaN/小数会抛错。
    const pageSize = clampLimit(limit, 100, 1000)
    const requestedBound = beforeLocalId !== undefined && Number.isSafeInteger(beforeLocalId) && beforeLocalId > 0
      ? beforeLocalId
      : undefined
    if (beforeLocalId !== undefined && requestedBound === undefined) {
      return { messages: [], total: 0, hasMore: false, ...chatIdentityFields(identity) }
    }
    const bound = requestedBound === undefined
      ? undefined
      : messageOrderBound(shards, table, requestedBound)
    if (requestedBound !== undefined && bound === undefined) {
      return { messages: [], total: 0, hasMore: false, ...chatIdentityFields(identity) }
    }
    // Read one extra row per shard to detect hasMore, like st_control.
    const limitPerShard = pageSize + 1
    const merged: RawMsgRow[] = []
    for (const shard of shards) {
      merged.push(...(bound
        ? queryShardRowsWith(shard, table, undefined, undefined, limitPerShard, false, undefined, bound, undefined, selfUsername)
        : queryShardRows(shard, table, cursor, limitPerShard, cursorLocalId, selfUsername)))
    }
    // Global sort: sort_seq DESC, local_id DESC (stable across shards).
    merged.sort((a, b) => b.sortSeq - a.sortSeq || b.localId - a.localId)

    const hasMore = merged.length > pageSize
    const pageRows = merged.slice(0, pageSize)
    const lastRow = pageRows[pageRows.length - 1]
    const nextCursor = lastRow ? lastRow.sortSeq : 0
    // 复合游标的第二段：与 cursor 一起返回，下一页据此跳过同 sort_seq 的已读行。
    const nextCursorLocalId = lastRow ? lastRow.localId : 0

    const meta = contactMeta(decryptedDir)
    const contactNames = meta.names
    const isGroup = canonicalTalker.endsWith('@chatroom')
    // pageRows are newest-first; the UI prepends older pages, so emit oldest→newest.
    const messages = toWechatMessages(
      pageRows.reverse(), canonicalTalker, isGroup, contactNames, meta.enterpriseNames, selfUsername,
    )

    const stats = messageStats(decryptedDir, table, shards)
    const base: MessagesSnapshot = {
      messages,
      total: stats.total,
      typeStats: stats.typeStats,
      ...chatIdentityFields(identity),
    }
    if (selfUsername && selfUsername.length > 0) base.selfWxid = selfUsername
    return hasMore
      ? { ...base, hasMore, cursor: nextCursor, cursorLocalId: nextCursorLocalId }
      : { ...base, hasMore: false }
  })
}

/** 「截至某条消息」的消息窗口；`found=false` 表示目标已不在当前解密快照里。 */
export interface MessageAtOrBeforeSnapshot {
  messages: WechatMessage[]
  found: boolean
}

/**
 * Read a bounded message window ending at a specific local message.
 *
 * 推荐回复原先固定读会话最新 20 条；分析面板选中历史消息时，候选会错答最新一句。
 * 这里按 `local_id` 找到目标的全局排序键，再取 `(sort_seq, local_id) <= 目标`
 * 的最后一页，因此无论目标多旧都只读取当前会话，且不会越过目标看到后续消息。
 * @param decryptedDir - 解密数据根。
 * @param localId - 目标消息在当前会话内的 local_id。
 * @param limit - 窗口最多包含多少条消息（含目标）。
 * @param selfUsername - 登录账号 wxid，用于区分「我」和对方/群成员。
 * @param talker - 会话 `WechatSession.username` 的别名（范围边界）。
 * @returns 按时间正序的消息窗口与目标是否存在。
 */
export function queryMessagesAtOrBefore(
  decryptedDir: string,
  talker: string,
  localId: number,
  limit = 20,
  selfUsername?: string,
): MessageAtOrBeforeSnapshot {
  if (!Number.isFinite(localId) || localId <= 0) return { messages: [], found: false }
  const identity = resolveChatIdentity(decryptedDir, talker)
  if (!identity.username) return { messages: [], found: false }
  const canonicalTalker = identity.username
  const table = msgTableName(canonicalTalker)
  return withShards(decryptedDir, table, (shards) => {
    if (shards.length === 0) return { messages: [], found: false }

    const bound = messageOrderBound(shards, table, localId)
    if (bound === undefined) return { messages: [], found: false }

    // `Math.trunc(NaN)` 仍是 NaN，旧的 Math.max/min 组合会把 NaN 漏进 SQL。
    const pageSize = clampLimit(limit, 20, 60)
    const merged: RawMsgRow[] = []
    for (const shard of shards) {
      merged.push(...queryShardRowsWith(
        shard, table, undefined, undefined, pageSize, false, undefined, bound, undefined, selfUsername,
      ))
    }
    merged.sort((a, b) => b.sortSeq - a.sortSeq || b.localId - a.localId)
    const rows = merged.slice(0, pageSize).reverse()
    const meta = contactMeta(decryptedDir)
    const contactNames = meta.names
    const isGroup = canonicalTalker.endsWith('@chatroom')
    return {
      messages: toWechatMessages(
        rows, canonicalTalker, isGroup, contactNames, meta.enterpriseNames, selfUsername,
      ),
      found: true,
    }
  })
}

/** Result of locating one message by its conversation-scoped local id. */
export interface MessageByLocalIdResult {
  found: boolean
  message?: WechatMessage
  error?: string
}

/**
 * Locate one message by `(username, local_id)` without scanning every chat.
 *
 * Attachment export must derive the file name, size, MD5 and creation time from
 * the message itself; taking those values from renderer props would let a stale
 * or forged card point at another conversation's same-name file. WeChat 4.x
 * often keeps the same local id in more than one message shard. Those copies
 * are the same message, so the newest non-empty row is used instead of refusing
 * the export.
 * @param decryptedDir - decrypted data root.
 * @param talker - conversation username or legacy message-table reference.
 * @param localId - conversation-scoped message id.
 * @param selfUsername - optional logged-in account for sender normalization.
 * @returns the canonical parsed message, or an explicit lookup failure.
 */
export function queryMessageByLocalId(
  decryptedDir: string,
  /** 会话微信 ID —— 正名见 `WechatSession.username`。 */
  talker: string,
  localId: number,
  selfUsername?: string,
): MessageByLocalIdResult {
  if (!Number.isSafeInteger(localId) || localId <= 0) {
    return { found: false, error: '消息 id 无效' }
  }
  const identity = resolveChatIdentity(decryptedDir, talker)
  if (!identity.username) {
    return { found: false, error: '会话身份无法解析，请重新同步微信数据后再试' }
  }
  const table = msgTableName(identity.username)
  return withShards(decryptedDir, table, (shards) => {
    if (shards.length === 0) return { found: false, error: '消息库中找不到该会话的消息表' }
    const matches: RawMsgRow[] = []
    for (const shard of shards) {
      if (!shard.cols.has('local_id')) continue
      const sel = (column: string, fallback: string): string => shard.cols.has(column) ? column : fallback
      const serverSel = shard.cols.has('server_id') ? 'CAST(server_id AS TEXT) AS server_id' : "'0' AS server_id"
      try {
        const rows = shard.db.prepare([
          'SELECT',
          [sel('local_id', '0'), sel('sort_seq', 'local_id'), sel('local_type', '0'), sel('is_sender', '0'),
            sel('create_time', '0'), sel('real_sender_id', '0'), sel('message_content', 'NULL'), serverSel,
            sel('source', 'NULL')].join(', '),
          'FROM "' + table + '" WHERE local_id = ?',
        ].join(' ')).all(localId) as Array<Record<string, unknown>>
        for (const row of rows) matches.push(rawMsgRow(shard, row, sel, selfUsername))
      } catch {
        // A damaged/older shard is skipped; the result still says whether a
        // unique canonical row was found in any readable shard.
      }
    }
    if (matches.length === 0) {
      return { found: false, error: '消息库中找不到这条消息（可能已删除或尚未同步）' }
    }
    // 同一 local_id 常在多个消息分片里各有一份。有正文的、sort_seq 更大的那份
    // 是当前会话里能看到的那条，导出就用它。
    matches.sort((a, b) => {
      const weight = (row: RawMsgRow): number => row.content.length > 0 ? 1 : 0
      return weight(b) - weight(a) || b.sortSeq - a.sortSeq || b.createTime - a.createTime
    })
    const chosen = matches[0]
    if (chosen === undefined) {
      return { found: false, error: '消息库中找不到这条消息（可能已删除或尚未同步）' }
    }
    const meta = contactMeta(decryptedDir)
    const isGroup = identity.username.endsWith('@chatroom')
    const message = toWechatMessages(
      [chosen],
      identity.username,
      isGroup,
      meta.names,
      meta.enterpriseNames,
      selfUsername,
    )[0]
    return message
      ? { found: true, message }
      : { found: false, error: '消息解析失败，无法确认附件归属' }
  })
}

/**
 * Resolve one message by its server_id (merged chat-log nested pointers and
 * quoted-message jumps). With `talker`, the lookup is scoped to that
 * conversation and resolves every message type. Without it, the historical
 * behavior is preserved: scan every message table and only resolve type-49
 * appmsg cards.
 *
 * **带签名缓存**（M11）：本机实测「命中」中位 1.8–3.8ms，而**未命中**要 77–80ms —— 它是两轮
 * 扫描（先按整型走 `server_id` 覆盖索引，再对未命中的整轮 `CAST(server_id AS TEXT)` 全表扫，
 * 本机 4 个分片共 304 张 `Msg_` 表 ⇒ 最坏 2432 次查询）。
 *
 * 收益范围要说准（复审纠正过我的说法）：`cachedBySig` 的 maxAge **从写入计时、不是从访问计时**，
 * 所以真正省掉的是「**5 秒内**的重复」——双击、重渲染、失败重试这一类；而「用户点了没找到 →
 * 等同步完成再点」的间隔通常 > 5s（实时同步 tick ≈10s），**那一次仍要重新扫**。
 * 失效按分片目录签名（任一分片被原子替换就变），所以同步落地后不会返回旧结论
 * —— 这条只对「同步走 rename 替换」成立：签名是 mtime+size 指纹，理论上保住时间戳的写入者
 * 可以击穿它（与仓库其它 `cachedBySig` 条目同款限制，非本处新引入）。
 * @param decryptedDir - decrypted data root.
 * @param serverId - server_id as string (may exceed 2^53).
 * @param talker - optional conversation username for a scoped, all-type lookup.
 * @param selfUsername - optional logged-in account for sender normalization.
 * @returns found flag plus the parsed message (when found).
 */
export async function queryMessageByServerId(
  decryptedDir: string,
  serverId: string,
  /** 会话微信 ID —— 正名见 `WechatSession.username`。 */
  talker?: string,
  selfUsername?: string,
): Promise<{ found: boolean; message?: WechatMessage }> {
  const sig = shardCatalogSig(decryptedDir, ['message'])
  // 2026-09-28：同步 `cachedBySig` → async 版 —— 真实 @Remote 探针实测
  // `resolveChatHistory` 冷跑 **84ms 且一次都不让出**（`working/probe-remote.txt`，
  // 是当时最后一个独占项）。整段要做两次「全分片 × 全表」的等值查找，
  // 每次都要开库，串行 worker 上别的请求进不来。
  const scope = talker?.trim() ?? ''
  return cachedBySigAsync(
    'msg-by-sid:' + decryptedDir + ':' + scope + ':' + (selfUsername ?? '') + ':' + serverId,
    sig,
    () => queryMessageByServerIdUncached(decryptedDir, serverId, scope, selfUsername),
  )
}

/**
 * Scoped server_id lookup: one message table, all local types, exact match.
 * Numeric ids first use the integer index; text ids fall back to CAST text.
 */
function queryMessageByServerIdInTalker(
  decryptedDir: string,
  /** 会话微信 ID —— 正名见 `WechatSession.username`。 */
  talker: string,
  serverId: string,
  selfUsername?: string,
): { found: boolean; message?: WechatMessage } {
  const identity = resolveChatIdentity(decryptedDir, talker)
  if (!identity.username) return { found: false }
  const table = msgTableName(identity.username)
  let numeric: bigint | null = null
  if (/^\d+$/.test(serverId)) {
    try { numeric = BigInt(serverId) } catch { /* keep text path */ }
  }
  return withShards(decryptedDir, table, (shards) => {
    for (const shard of shards) {
      if (!shard.cols.has('server_id')) continue
      const sel = (column: string, fallback: string): string => shard.cols.has(column) ? column : fallback
      let row: Record<string, unknown> | undefined
      if (numeric !== null) {
        try {
          row = shard.db.prepare(
            `SELECT ${rawColumnSelection(shard)} FROM "${table}" WHERE server_id = ? LIMIT 1`,
          ).get(numeric) as Record<string, unknown> | undefined
        } catch {
          // Text-stored ids fall through to CAST below.
        }
      }
      if (!row) {
        try {
          row = shard.db.prepare(
            `SELECT ${rawColumnSelection(shard)} FROM "${table}" WHERE CAST(server_id AS TEXT) = ? LIMIT 1`,
          ).get(serverId) as Record<string, unknown> | undefined
        } catch {
          continue
        }
      }
      if (!row) continue
      const meta = contactMeta(decryptedDir)
      const message = toWechatMessages(
        [rawMsgRow(shard, row, sel, selfUsername)],
        identity.username,
        identity.username.endsWith('@chatroom'),
        meta.names,
        meta.enterpriseNames,
        selfUsername,
      )[0]
      if (message) return { found: true, message }
    }
    return { found: false }
  })
}

/**
 * 真正干活的实现（无缓存）。与 {@link queryMessageByServerId} 分开，便于用例直接测扫描语义。
 * @param decryptedDir - decrypted data root.
 * @param serverId - server_id as string.
 * @param talker - optional conversation scope.
 * @param selfUsername - optional logged-in account.
 * @returns found flag plus the parsed message (when found).
 */
async function queryMessageByServerIdUncached(
  decryptedDir: string,
  serverId: string,
  /** 会话微信 ID —— 正名见 `WechatSession.username`。 */
  talker?: string,
  selfUsername?: string,
): Promise<{ found: boolean; message?: WechatMessage }> {
  const sid = serverId
  if (talker) return queryMessageByServerIdInTalker(decryptedDir, talker, sid, selfUsername)
  // 纯数字 server_id 先走整型等值命中索引，未命中再回退 CAST 文本（兼容
  // 文本存储/非数字 id），避免 askWechat/resolveChatHistory 每表全量 CAST 扫描。
  let numeric: bigint | null = null
  if (/^\d+$/.test(sid)) {
    try { numeric = BigInt(sid) } catch { /* keep text path */ }
  }
  const tryLookup = async (predicate: string, param: string | bigint): Promise<{ found: boolean; message?: WechatMessage }> => {
    for (const shard of shardCatalog(decryptedDir)) {
      // 2026-09-28：**分片级让出**。真实 @Remote 探针实测 `resolveChatHistory` 冷跑
      // **84ms 且一次都不让出**（`working/probe-remote.txt`，当时最后一个独占项）。
      // 放在开库之前：让出的是"上一张分片已经干完的活"。
      await yieldToLoop()
      let db: DatabaseSync
      // readBigInts: 64 位 server_id 原样读回，避免 double 精度损失。
      try { db = new DatabaseSync(shard.file, { readOnly: true, readBigInts: true }) } catch { continue }
      try {
        for (const [table, meta] of shard.tables) {
          if (!meta.cols.has('server_id') || !meta.cols.has('local_type')) continue
          try {
            // 注意：Msg_ 表中【不存在】is_sender 列（本机 235 个 Msg_ 表普查：0 个含该列）。
            // 原实现把 is_sender 写进 SELECT，导致每条 SQL 都抛
            // "no such column: is_sender"，异常又被下面的 catch 吞掉，
            // 于是本方法在所有分片上恒返回 { found: false }。
            // 该列的值本来也没被读取（下面 isSender 硬编码为 0），故直接从 SELECT 移除。
            const sql = 'SELECT local_id, sort_seq, local_type, create_time, real_sender_id, message_content FROM "' + table + '" WHERE ' + predicate + ' = ? AND (local_type & 4294967295) = 49 LIMIT 1'
            const row = db.prepare(sql).get(param) as Record<string, unknown> | undefined
            if (!row) continue
            const normType = normalizeMsgType(Number(row['local_type'] ?? 0))
            const content = decodeBlobText(row['message_content'])
            const parsed = parseMessageContent(normType, content, false)
            const msg: WechatMessage = {
              localId: Number(row['local_id'] ?? 0),
              sortSeq: Number(row['sort_seq'] ?? 0),
              type: normType,
              isSender: 0,
              createTime: Number(row['create_time'] ?? 0),
              msgContent: content,
              strContent: content,
              typeLabel: msgTypeLabel(normType),
            }
            if (parsed.text) msg.displayText = parsed.text
            if (parsed.rich) {
              const meta = contactMeta(decryptedDir)
              msg.rich = withRichEnterprise(
                parsed.rich,
                createEnterpriseDisplayIndex(meta.names, meta.enterpriseNames),
              )
            }
            const render = classifyRender(normType, parsed.rich, parsed.sysKind)
            msg.renderType = render
            msg.renderLabel = RENDER_LABEL[render] ?? '未知消息'
            if (parsed.sysKind) msg.sysKind = parsed.sysKind
            return { found: true, message: msg }
          } catch {
            // try the next table
          }
        }
      } finally {
        db.close()
      }
    }
    return { found: false }
  }
  if (numeric !== null) {
    const hit = await tryLookup('server_id', numeric)
    if (hit.found) return hit
  }
  return await tryLookup('CAST(server_id AS TEXT)', sid)
}

/* 2026-11-29 拆分：这两个是 `graph.ts` 等既有调用点的入口，仍从本文件导出。 */

/* 2026-11-29 拆分：这些名字随实现搬进了子模块，但仍从本文件导出 ——
   既有 import 点（graph.ts / revoke-retain.ts / 各 spec）一行都不用改。
   `decodeBlobText` / `msgTypeLabel` / `normalizeMsgType` 本文件自己也在用，
   所以走「import 进来 + export 本地绑定」，不用再写一遍 `export … from`。 */
export { decodeBlobText, msgText, msgTypeLabel, normalizeMsgType }
export { msgCreateTimeByServerId, msgCreateTimesByServerIds } from './messages-shards.ts'
export { richPlaceholder } from './parse.ts'
export type { MsgServerIdLookup } from './messages-shards.ts'
