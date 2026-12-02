/**
 * 入站消息的消费队列。
 *
 * 同一条消息先给已完善的任务看：关键词命中就记成 `task`，任务不再交给 AI。
 * 这个会话里的每个已完善任务都把水位推进过这条消息、且没有任务领取时，记成 `open`，
 * AI 回复才可以把它当作锚点。没有已完善任务时，任务队列是空的，AI 可以直接消费。
 */
import { withDb, withWritableDb } from './db-open.ts'
import type { DatabaseSync } from './db-open.ts'
import { storeExists, taskDbPath } from './task-db.ts'

export type InboundConsumeState = 'task' | 'open'

export interface SeenInbound {
  chatUsername: string
  localId: number
  sortSeq: number
}

/** 建消费队列表。可在每次打开任务库时重复调用。 */
export function ensureInboundConsumeSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS inbound_consume (
    chat_username TEXT NOT NULL,
    local_id INTEGER NOT NULL,
    sort_seq INTEGER NOT NULL,
    state TEXT NOT NULL,
    claimed_at INTEGER NOT NULL,
    PRIMARY KEY (chat_username, local_id)
  )`)
}

/** 任务命中这条消息。之后 AI 不能再领取。 */
export function claimInboundForTask(
  db: DatabaseSync,
  chatUsername: string,
  localId: number,
  sortSeq: number,
): void {
  if (chatUsername === '' || !Number.isSafeInteger(localId) || localId <= 0) return
  ensureInboundConsumeSchema(db)
  db.prepare(`INSERT INTO inbound_consume (chat_username, local_id, sort_seq, state, claimed_at)
    VALUES (?, ?, ?, 'task', ?)
    ON CONFLICT(chat_username, local_id) DO UPDATE SET
      state = 'task',
      sort_seq = excluded.sort_seq,
      claimed_at = excluded.claimed_at`).run(
    chatUsername,
    localId,
    Math.max(0, sortSeq),
    Date.now(),
  )
}

/**
 * 任务扫描结束后，把「每个已完善任务都已经看过、且没有任务领取」的消息放开给 AI。
 * 已是 `task` 的行不会被改回去。
 */
export function releaseInboundAfterTasks(decryptedDir: string, seen: readonly SeenInbound[]): void {
  if (!storeExists(decryptedDir) || seen.length === 0) return
  withWritableDb(taskDbPath(decryptedDir), (db) => {
    ensureInboundConsumeSchema(db)
    const marksOf = new Map<string, number[]>()
    const open = db.prepare(`INSERT INTO inbound_consume (chat_username, local_id, sort_seq, state, claimed_at)
      VALUES (?, ?, ?, 'open', ?)
      ON CONFLICT(chat_username, local_id) DO UPDATE SET
        sort_seq = excluded.sort_seq,
        claimed_at = excluded.claimed_at,
        state = 'open'
      WHERE inbound_consume.state != 'task'`)
    const now = Date.now()
    for (const message of seen) {
      if (message.chatUsername === '' || !Number.isSafeInteger(message.localId) || message.localId <= 0) continue
      const marks = watermarks(db, marksOf, message.chatUsername)
      if (marks.length === 0 || marks.some((seq) => seq < message.sortSeq)) continue
      open.run(message.chatUsername, message.localId, Math.max(0, message.sortSeq), now)
    }
  })
}

/**
 * AI 是否可以消费这条消息。
 *
 * 任务库打不开时返回 false：宁可这一拍不回复，也不要抢在任务前面。
 */
export function aiMayConsumeInbound(
  decryptedDir: string,
  chatUsername: string,
  localId: number,
  sortSeq: number,
): boolean {
  if (chatUsername === '' || !Number.isSafeInteger(localId) || localId <= 0) return false
  if (!storeExists(decryptedDir)) return true
  try {
    return withWritableDb(taskDbPath(decryptedDir), (db) => {
      ensureInboundConsumeSchema(db)
      const row = db.prepare(`SELECT state FROM inbound_consume
        WHERE chat_username = ? AND local_id = ?`).get(chatUsername, localId) as { state?: unknown } | undefined
      if (row?.state === 'task') return false
      const marks = watermarks(db, new Map(), chatUsername)
      if (marks.some((seq) => seq < sortSeq)) return false
      return true
    })
  } catch {
    return false
  }
}

function watermarks(db: DatabaseSync, cache: Map<string, number[]>, chatUsername: string): number[] {
  const found = cache.get(chatUsername)
  if (found !== undefined) return found
  const table = db.prepare(`SELECT 1 AS ok FROM sqlite_master
    WHERE type = 'table' AND name = 'task_info'`).get()
  if (table === undefined) {
    cache.set(chatUsername, [])
    return []
  }
  const rows = db.prepare(`SELECT last_scan_seq FROM task_info
    WHERE status = 'ready' AND chat_username = ?`).all(chatUsername) as Array<{ last_scan_seq?: unknown }>
  const marks = rows.map((row) => {
    const seq = Number(row.last_scan_seq)
    return Number.isSafeInteger(seq) && seq > 0 ? seq : 0
  })
  cache.set(chatUsername, marks)
  return marks
}

/** 测试可读消费状态。库或行不存在时返回空串。 */
export function inboundConsumeState(
  decryptedDir: string,
  chatUsername: string,
  localId: number,
): InboundConsumeState | '' {
  if (!storeExists(decryptedDir)) return ''
  try {
    return withDb(taskDbPath(decryptedDir), (db) => {
      const row = db.prepare(`SELECT state FROM inbound_consume
        WHERE chat_username = ? AND local_id = ?`).get(chatUsername, localId) as { state?: unknown } | undefined
      return row?.state === 'task' || row?.state === 'open' ? row.state : ''
    })
  } catch {
    return ''
  }
}
