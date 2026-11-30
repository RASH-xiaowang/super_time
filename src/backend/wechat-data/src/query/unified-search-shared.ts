/**
 * 全局搜索的**共享契约与小工具**：范围类型、域失败类型、选项、联系人域、
 * 日期范围解析。总控与两类资源域都从这里取。
 *
 * 从 `unified-search.ts`（1525 行）拆出（2026-11-29，M21 单文件上限 1000）。
 * 依赖方向单向：总控 → 资源域 → 本文件；本文件不 import 任何域。
 *
 * @module query/unified-search-shared
 */
import type { UnifiedSearchContact, UnifiedSearchDomainError, UnifiedSearchRecord, UnifiedSearchResourceDomain } from '../types.ts'
import { withDb, type DatabaseSync } from './db-open.ts'
import { isMessageTableHash, messageTableHash, messageTableName, resolveTalkerUsername } from './message-identity.ts'
import { isEnterpriseWechatUser, loadOpenimDirectoryFromDb } from './openim.ts'
import { queryRecords } from './records.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function cellString(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' || typeof v === 'symbol') return String(v)
  if (v instanceof Uint8Array) return new TextDecoder('utf-8', { fatal: false }).decode(v)
  return ''
}

export function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map(r => r.name))
}

/** Session titles provide a group/contact fallback when contact.db has no display name. */
export function loadRecordSessionTitles(decryptedDir: string): Map<string, string> {
  const titles = new Map<string, string>()
  const path = join(decryptedDir, 'session', 'session.db')
  if (!existsSync(path)) return titles
  try {
    withDb(path, (db) => {
      const has = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='SessionNoContactInfoTable'",
      ).get() !== undefined
      if (!has) return
      const rows = db.prepare(
        'SELECT username, session_title FROM SessionNoContactInfoTable',
      ).all() as Array<{ username: unknown; session_title: unknown }>
      for (const row of rows) {
        const stored = cellString(row.username).trim()
        const username = stored ? resolveTalkerUsername(decryptedDir, stored) : ''
        const title = cellString(row.session_title).trim()
        if (username !== '' && title !== '' && title !== stored && !isMessageTableHash(title)) {
          titles.set(username, title)
        }
      }
    })
  } catch { /* session.db schema drift: records still use contact/participant fallbacks */ }
  return titles
}

export function like(q: string): string {
  return '%' + q + '%'
}

/** Stored references may predate canonical identities: accept both the real
 * username and the physical message-table forms when scoping a query. */
export function storedChatAliases(username: string, displayName?: string): string[] {
  const aliases = [
    username,
    messageTableHash(username),
    messageTableName(username),
    displayName?.trim() ?? '',
  ].filter(Boolean)
  return [...new Set(aliases)]
}

/**
 * 一个域读失败时记一笔（域名 + 原因）。
 *
 * 域名用中文是刻意的：这个字符串会原样出现在全局搜索的下拉里，
 * 用户看得懂的「联系人读不到」才有用，`contacts` 只是给日志看的。
 */
export interface DomainFailure {
  domain: string
  key: 'contacts' | 'moments' | 'favorites' | 'files' | 'records'
  reason: string
}
export function noteFailure(
  sink: DomainFailure[],
  domain: string,
  key: DomainFailure['key'],
  err: unknown,
): void {
  const msg = err instanceof Error ? err.message : String(err)
  sink.push({ domain, key, reason: msg.slice(0, 160) })
}

/**
 * 域错误的运行时类别。
 *
 * `types-insights.ts` 里的联合类型只有 `read_failed | unsupported_scope`；
 * 工具路径还需要把「库还没解密/生成」单独说清楚，否则会被模型转述成「没有记录」。
 * 这里只在运行时扩展，快照对外仍按原有形状序列化（多的 code 是超集）。
 */
export type DomainErrorCode = UnifiedSearchDomainError['code'] | 'not_configured'
export interface DomainErrorEntry {
  code: DomainErrorCode
  message: string
}
export type DomainErrorMap = Partial<Record<UnifiedSearchResourceDomain, DomainErrorEntry>>

/**
 * 内容域工具的过滤/排序选项（全局搜索面板不传 ⇒ 行为与旧版一致）。
 *
 * `domains` 是工具路径的开关：只有显式指定时，空查询才会去列「最近的资源」；
 * 不指定时保持旧语义（空查询直接返回空快照，不把 LIKE '%%' 扫全库）。
 */
export interface UnifiedSearchOptions {
  from?: string
  to?: string
  username?: string
  /** 只运行这些资源域；提供后允许空查询 = 最近条目。 */
  domains?: ReadonlyArray<UnifiedSearchResourceDomain>
  /** 缺库/缺表时写入 domainErrors（工具路径要区分「缺库」与「确实没有」）。 */
  reportMissing?: boolean
  /** 时间排序：recent = 最新在前（默认），oldest = 最早在前。 */
  order?: 'recent' | 'oldest'
  /** 记录类型过滤（`revokes` 走 `queryRecords` 的撤回域）。 */
  recordKind?: 'all' | 'transfers' | 'redpackets' | 'revokes'
  /** 收支方向；只有转账/红包能判定。 */
  direction?: 'all' | 'in' | 'out'
  /** 金额区间（分，含边界）；仅转账/红包，未知金额的行不满足区间。 */
  minAmountCents?: number
  maxAmountCents?: number
  /** 收藏类型过滤（未知类型归 other）。 */
  favoriteType?: 'all' | 'text' | 'image' | 'video' | 'file' | 'link' | 'other'
  /** 文件大类过滤。 */
  fileCategory?: 'all' | 'file' | 'image' | 'video'
  /** 文件排序：recent = 修改时间倒序，size = 体积倒序。 */
  fileOrder?: 'recent' | 'size'
  /** 文件体积区间（字节，含边界）。 */
  minSize?: number
  maxSize?: number
  /** 从消息分片解析支付卡片金额（仅工具路径开启）。 */
  resolveRecordMoney?: boolean
}

/** 记录行的内部形状：在公开的 `UnifiedSearchRecord` 上补金额/方向/状态。 */
export interface UnifiedSearchRecordInternal extends UnifiedSearchRecord {
  /** 排序用的原始秒级时间（`time` 是格式化字符串）。 */
  timeSec?: number
  /** 金额（分）；`null` = 已查但支付卡片没有金额。 */
  amountCents?: number | null
  direction?: 'in' | 'out' | 'unknown'
  /** 人类可读状态（与「转账红包」面板一致：未验证的字段只展示原始值）。 */
  statusLabel?: string
  /** 精确类型（公开字段 `kind` 是 string）。 */
  recordKind?: 'transfers' | 'redpackets' | 'revokes'
}

/** Contact names: remark > nick > username, plus category label. */
export function searchContacts(
  sink: DomainFailure[],
  decryptedDir: string,
  q: string,
  cap: number,
  username?: string,
): UnifiedSearchContact[] {
  const p = join(decryptedDir, 'contact', 'contact.db')
  if (!existsSync(p)) return []
  try {
    return withDb(p, (db) => {
      const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='contact'").get() !== undefined
      if (!has) return []
      const cols = tableColumns(db, 'contact')
      const userCol = cols.has('username') ? 'username' : cols.has('UserName') ? 'UserName' : ''
      const remarkCol = cols.has('remark') ? 'remark' : cols.has('Remark') ? 'Remark' : ''
      const nickCol = cols.has('nick_name') ? 'nick_name' : cols.has('NickName') ? 'NickName' : ''
      const aliasCol = cols.has('alias') ? 'alias' : ''
      const quanCol = cols.has('quan_pin') ? 'quan_pin' : ''
      // 第 86 轮：`remark_quan_pin` 是**备注**（列表里显示的那个名字）的拼音。
      // 此前只搜 `quan_pin`（昵称拼音）—— 全局搜索框的 placeholder 明写「联系人」，
      // 但按显示名的拼音搜不到（实测「桂西北_教练黄剑腾」搜 guixibeijiaolianhuangjianteng 无结果）。
      const remarkQuanCol = cols.has('remark_quan_pin') ? 'remark_quan_pin' : ''
      if (!userCol) return []
      const searchCols = [userCol, remarkCol, nickCol, aliasCol, quanCol, remarkQuanCol].filter(Boolean)
      const likeClauses = searchCols.map(c => `${c} LIKE ?`).join(' OR ')
      if (!likeClauses) return []
      const params = searchCols.map(() => like(q))
      const enterpriseNames = loadOpenimDirectoryFromDb(db).enterpriseNames
      const matchedEnterpriseUsers = [...enterpriseNames]
        .filter(([, name]) => name.toLocaleLowerCase().includes(q.toLocaleLowerCase()))
        .map(([contactUsername]) => contactUsername)
      const enterpriseSql = matchedEnterpriseUsers.length > 0
        ? ` OR ${userCol} IN (${matchedEnterpriseUsers.map(() => '?').join(', ')})`
        : ''
      const userSql = username ? ` AND ${userCol} = ?` : ''
      const userParam = username ? [username] : []
      const rows = db.prepare(`SELECT ${userCol} AS u, ${remarkCol || 'NULL'} AS r, ${nickCol || 'NULL'} AS n, ${aliasCol || 'NULL'} AS a FROM contact WHERE (${likeClauses}${enterpriseSql})${userSql} LIMIT ?`).all(...params, ...matchedEnterpriseUsers, ...userParam, cap) as Array<Record<string, unknown>>
      // 群人数只服务群聊结果。一次把 room → count 读成 Map，避免每行再开一次查询。
      const memberCounts = new Map<string, number>()
      try {
        const roomTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_room'").get()
        const memberTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chatroom_member'").get()
        if (roomTable !== undefined && memberTable !== undefined) {
          const rooms = db.prepare('SELECT id, username FROM chat_room').all() as Array<{ id: unknown; username: unknown }>
          const roomUsers = new Map<number, string>()
          for (const room of rooms) {
            const id = Number(room.id ?? 0)
            const roomUsername = cellString(room.username).trim()
            if (id > 0 && roomUsername !== '') roomUsers.set(id, roomUsername)
          }
          const counts = db.prepare('SELECT room_id, COUNT(*) AS c FROM chatroom_member GROUP BY room_id').all() as Array<{ room_id: unknown; c: unknown }>
          for (const row of counts) {
            const roomUsername = roomUsers.get(Number(row.room_id ?? 0))
            if (roomUsername !== undefined) memberCounts.set(roomUsername, Number(row.c ?? 0))
          }
        }
      } catch { /* 群表缺失或版本不同：不阻断联系人主结果 */ }
      return rows.map((r) => {
        const contactUsername = cellString(r.u)
        const remark = cellString(r.r).trim()
        const nickname = cellString(r.n).trim()
        const alias = cellString(r.a).trim()
        const memberCount = contactUsername.endsWith('@chatroom') ? memberCounts.get(contactUsername) : undefined
        const enterpriseName = enterpriseNames.get(contactUsername)?.trim()
        const category = contactUsername.endsWith('@chatroom')
          ? 'group'
          : contactUsername.startsWith('gh_')
            ? 'official'
            : contactUsername.endsWith('@kefu.openim')
              ? 'service'
              : isEnterpriseWechatUser(contactUsername)
                ? 'enterprise'
                : 'contact'
        return {
          username: contactUsername,
          name: remark || nickname || alias || contactUsername,
          category,
          ...(enterpriseName ? { enterpriseName } : {}),
          ...(remark !== '' ? { remark } : {}),
          ...(nickname !== '' ? { nickname } : {}),
          ...(alias !== '' ? { alias } : {}),
          ...(memberCount !== undefined ? { memberCount } : {}),
        }
      })
    })
  } catch (e) {
    noteFailure(sink, '联系人', 'contacts', e)
    return []
  }
}

/** 时间过滤条件：`from` = 当天 00:00，`to` = 当天 23:59:59（本地时区）。 */
export interface TimeRange {
  fromSec: number
  toSec: number
}

/** 严格校验 `YYYY-MM-DD`（拒绝 `2026-02-30`）。 */
export function validDay(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const probe = new Date(year, month - 1, day)
  return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day
}

/**
 * 把 `YYYY-MM-DD` 转成时间过滤范围。
 *
 * 这里只接受严格格式；调用方（`searchUnified`）会先校验一次并返回
 * `unsupported_scope`，所以本函数不会把非法日期静默变成「不过滤」。
 */
export function dayRange(from: string, to: string): TimeRange {
  const start = (d: string): number => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d)
    if (!m) return 0
    return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0).getTime() / 1000)
  }
  const fromSec = from ? start(from) : 0
  const toStart = to ? start(to) : 0
  return { fromSec, toSec: toStart === 0 ? 0 : toStart + 86399 }
}


/** Moments by author + content LIKE (or recent list when the query is empty). */
