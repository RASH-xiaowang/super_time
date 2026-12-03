/**
 * 定时任务的本机表。库与任务信息相同（`wechat_task_center.db`），单独一张表。
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { withWritableDb } from './db-open.ts'
import { taskDbPath } from './task-db.ts'
import type {
  ScheduleContentSource,
  ScheduleKind,
  ScheduleRepeat,
  ScheduledJob,
  ScheduledJobInput,
  ScheduledJobMutation,
  ScheduledJobSnapshot,
} from '../types-schedule.ts'

const KINDS = new Set<ScheduleKind>(['message', 'task'])
const REPEATS = new Set<ScheduleRepeat>(['once', 'daily', 'weekly'])
const SOURCES = new Set<ScheduleContentSource>(['custom', 'llm', 'api', 'todos'])

function text(value: unknown, max: number): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  return raw.slice(0, max)
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

function weekdaysOf(value: unknown): number[] {
  const list = Array.isArray(value) ? value : []
  const days = [...new Set(list.map((item) => num(item)).filter((day) => day >= 1 && day <= 7))]
  return days.sort((a, b) => a - b)
}

function ensure(decryptedDir: string): void {
  const file = taskDbPath(decryptedDir)
  try { mkdirSync(dirname(file), { recursive: true }) } catch { /* 打开时再报 */ }
  withWritableDb(file, (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS scheduled_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL,
      repeat_kind TEXT NOT NULL,
      time_hm TEXT NOT NULL,
      once_date TEXT NOT NULL DEFAULT '',
      weekdays TEXT NOT NULL DEFAULT '',
      chat_username TEXT NOT NULL DEFAULT '',
      chat_name TEXT NOT NULL DEFAULT '',
      target_username TEXT NOT NULL DEFAULT '',
      target_name TEXT NOT NULL DEFAULT '',
      content_source TEXT NOT NULL DEFAULT 'custom',
      body TEXT NOT NULL DEFAULT '',
      api_url TEXT NOT NULL DEFAULT '',
      webhook_url TEXT NOT NULL DEFAULT '',
      app_instance_id TEXT NOT NULL DEFAULT '',
      task_id INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER NOT NULL DEFAULT 0,
      last_status TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`)
    const columns = new Set((db.prepare('PRAGMA table_info(scheduled_jobs)').all() as { name?: string }[])
      .map((column) => column.name ?? ''))
    if (!columns.has('webhook_url')) {
      db.exec("ALTER TABLE scheduled_jobs ADD COLUMN webhook_url TEXT NOT NULL DEFAULT ''")
    }
    if (!columns.has('app_instance_id')) {
      db.exec("ALTER TABLE scheduled_jobs ADD COLUMN app_instance_id TEXT NOT NULL DEFAULT ''")
    }
  })
}

function rowOf(row: Record<string, unknown>): ScheduledJob {
  return {
    id: num(row['id']),
    name: text(row['name'], 40),
    enabled: num(row['enabled']) === 1,
    kind: text(row['kind'], 16) === 'task' ? 'task' : 'message',
    repeat: (['once', 'daily', 'weekly'].includes(text(row['repeat_kind'], 16)) ? text(row['repeat_kind'], 16) : 'daily') as ScheduleRepeat,
    timeHm: text(row['time_hm'], 5),
    onceDate: text(row['once_date'], 10),
    weekdays: text(row['weekdays'], 20).split(',').map((part) => num(part)).filter((day) => day >= 1 && day <= 7),
    chatUsername: text(row['chat_username'], 80),
    chatName: text(row['chat_name'], 80),
    targetUsername: text(row['target_username'], 80),
    targetName: text(row['target_name'], 80),
    contentSource: (SOURCES.has(text(row['content_source'], 16) as ScheduleContentSource) ? text(row['content_source'], 16) : 'custom') as ScheduleContentSource,
    body: text(row['body'], 800),
    apiUrl: text(row['api_url'], 500),
    webhookUrl: text(row['webhook_url'], 500),
    appInstanceId: text(row['app_instance_id'], 64),
    taskId: num(row['task_id']),
    lastRunAt: num(row['last_run_at']),
    lastStatus: text(row['last_status'], 16),
    lastError: text(row['last_error'], 200),
    createdAt: num(row['created_at']),
    updatedAt: num(row['updated_at']),
  }
}

export function listScheduledJobs(decryptedDir: string): ScheduledJobSnapshot {
  try {
    ensure(decryptedDir)
    const items = withWritableDb(taskDbPath(decryptedDir), (db) => {
      const rows = db.prepare('SELECT * FROM scheduled_jobs ORDER BY enabled DESC, time_hm ASC, id DESC').all() as Record<string, unknown>[]
      return rows.map(rowOf)
    })
    return { items }
  } catch (e) {
    return { items: [], readError: '定时任务读不出来：' + ((e as Error).message || String(e)) }
  }
}

function validate(input: ScheduledJobInput): { error?: string; job?: Omit<ScheduledJob, 'id' | 'lastRunAt' | 'lastStatus' | 'lastError' | 'createdAt' | 'updatedAt'> } {
  const name = text(input.name, 40)
  if (name === '') return { error: '请填写任务名称' }
  const kind = input.kind === 'task' ? 'task' : input.kind === 'message' ? 'message' : null
  if (kind === null || !KINDS.has(kind)) return { error: '请选择做什么' }
  const repeat = input.repeat
  if (repeat === undefined || !REPEATS.has(repeat)) return { error: '请选择重复方式' }
  const timeHm = text(input.timeHm, 5)
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeHm)) return { error: '时间要用 24 小时制，例如 09:30' }
  const onceDate = text(input.onceDate, 10)
  if (repeat === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(onceDate)) return { error: '只跑一次需要选择日期' }
  const weekdays = weekdaysOf(input.weekdays)
  if (repeat === 'weekly' && weekdays.length === 0) return { error: '每周至少选一天' }
  const chatUsername = text(input.chatUsername, 80)
  const chatName = text(input.chatName, 80)
  let targetUsername = text(input.targetUsername, 80)
  let targetName = text(input.targetName, 80)
  if (kind === 'message') {
    if (chatUsername === '' || chatName === '') return { error: '请选择要发到的会话' }
    if (chatUsername.includes('@chatroom')) {
      if (targetUsername === '' || targetName === '') return { error: '群里要指定发给哪一位成员' }
    } else {
      targetUsername = targetUsername || chatUsername
      targetName = targetName || chatName
    }
    const source = input.contentSource
    if (source === undefined || !SOURCES.has(source)) return { error: '请选择消息从哪来' }
    if (source === 'custom' && text(input.body, 800) === '') return { error: '请填写要发送的内容' }
    if (source === 'llm' && text(input.body, 800) === '') return { error: '请写一句生成要求' }
    if (source === 'api') {
      const url = text(input.apiUrl, 500)
      if (!/^https:\/\/[^\s]+$/.test(url)) return { error: '接口地址必须是 https' }
    }
  }
  const taskId = num(input.taskId)
  if (kind === 'task' && taskId <= 0) return { error: '请选择一条任务信息' }
  const webhookUrl = text(input.webhookUrl, 500)
  const appInstanceId = text(input.appInstanceId, 64)
  const hasAddress = appInstanceId !== '' || /^https?:\/\/\S+$/i.test(webhookUrl)
  if (!hasAddress) return { error: '请选择发送地址或托管应用' }
  return {
    job: {
      name, enabled: input.enabled !== false, kind, repeat, timeHm, onceDate, weekdays,
      chatUsername, chatName, targetUsername, targetName,
      contentSource: kind === 'message' ? (input.contentSource as ScheduleContentSource) : 'custom',
      body: text(input.body, 800),
      apiUrl: text(input.apiUrl, 500),
      webhookUrl,
      appInstanceId,
      taskId,
    },
  }
}

export function saveScheduledJob(decryptedDir: string, input: ScheduledJobInput | undefined): ScheduledJobMutation {
  if (input === undefined || input === null || typeof input !== 'object') return { ok: false, error: '缺少定时任务' }
  const checked = validate(input)
  if (checked.error !== undefined || checked.job === undefined) return { ok: false, error: checked.error ?? '校验失败' }
  const job = checked.job
  const now = Date.now()
  try {
    ensure(decryptedDir)
    return withWritableDb(taskDbPath(decryptedDir), (db) => {
      const id = num(input.id)
      const days = job.weekdays.join(',')
      if (id > 0) {
        const info = db.prepare(`UPDATE scheduled_jobs SET
          name=?, enabled=?, kind=?, repeat_kind=?, time_hm=?, once_date=?, weekdays=?,
          chat_username=?, chat_name=?, target_username=?, target_name=?,
          content_source=?, body=?, api_url=?, webhook_url=?, app_instance_id=?, task_id=?, updated_at=?
          WHERE id=?`).run(
          job.name, job.enabled ? 1 : 0, job.kind, job.repeat, job.timeHm, job.onceDate, days,
          job.chatUsername, job.chatName, job.targetUsername, job.targetName,
          job.contentSource, job.body, job.apiUrl, job.webhookUrl, job.appInstanceId, job.taskId, now, id,
        )
        if (Number(info.changes) <= 0) return { ok: false, error: '这条定时任务已经不在了' }
        return { ok: true, id }
      }
      const info = db.prepare(`INSERT INTO scheduled_jobs (
        name, enabled, kind, repeat_kind, time_hm, once_date, weekdays,
        chat_username, chat_name, target_username, target_name,
        content_source, body, api_url, webhook_url, app_instance_id, task_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        job.name, job.enabled ? 1 : 0, job.kind, job.repeat, job.timeHm, job.onceDate, days,
        job.chatUsername, job.chatName, job.targetUsername, job.targetName,
        job.contentSource, job.body, job.apiUrl, job.webhookUrl, job.appInstanceId, job.taskId, now, now,
      )
      return { ok: true, id: num(info.lastInsertRowid) }
    })
  } catch (e) {
    return { ok: false, error: '保存失败：' + ((e as Error).message || String(e)) }
  }
}

export function deleteScheduledJob(decryptedDir: string, id: number): ScheduledJobMutation {
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: '任务不存在' }
  try {
    ensure(decryptedDir)
    return withWritableDb(taskDbPath(decryptedDir), (db) => {
      const info = db.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(id)
      return Number(info.changes) > 0 ? { ok: true, id } : { ok: false, error: '任务不存在' }
    })
  } catch (e) {
    return { ok: false, error: '删除失败：' + ((e as Error).message || String(e)) }
  }
}

export function markScheduledJobRun(decryptedDir: string, id: number, status: string, error: string, disable: boolean): void {
  const now = Date.now()
  withWritableDb(taskDbPath(decryptedDir), (db) => {
    db.prepare(`UPDATE scheduled_jobs SET last_run_at=?, last_status=?, last_error=?, enabled=CASE WHEN ? = 1 THEN 0 ELSE enabled END, updated_at=? WHERE id=?`)
      .run(now, status.slice(0, 16), error.slice(0, 200), disable ? 1 : 0, now, id)
  })
}

/** 过了设定时刻之后还认这一轮的宽限。事件循环忙过整分钟时，不会直接拖到第二天。 */
export const SCHEDULE_GRACE_MS = 90_000

function dateKey(now: Date): string {
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
}

/** 今天这个 HH:mm 的起点。格式不对时返回 null，调用方当作不到期。 */
function slotStartMs(now: Date, timeHm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeHm)
  if (match === null) return null
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(match[1]), Number(match[2]), 0, 0).getTime()
}

/**
 * 这一轮该跑的任务。
 *
 * 从设定时刻起的 90 秒内都算这一轮，同一轮用 lastRunAt 挡住重复。
 * 只认「当前这一分钟」会让检查晚几秒就整段错过，下一次要等到明天。
 */
export function dueScheduledJobs(jobs: readonly ScheduledJob[], now: Date): ScheduledJob[] {
  const weekday = now.getDay() === 0 ? 7 : now.getDay()
  const today = dateKey(now)
  return jobs.filter((job) => {
    if (!job.enabled) return false
    const start = slotStartMs(now, job.timeHm)
    if (start === null) return false
    const late = now.getTime() - start
    if (late < 0 || late > SCHEDULE_GRACE_MS) return false
    if (job.lastRunAt >= start) return false
    if (job.repeat === 'once') return job.onceDate === today
    if (job.repeat === 'weekly') return job.weekdays.includes(weekday)
    return true
  })
}

/** 距离下一个本地分钟 0 秒还有多久。已经卡在 0 秒时等到下一分钟，避免 0 延时连着触发。 */
export function msUntilNextLocalMinute(now: Date): number {
  const remain = ((60 - now.getSeconds()) * 1000) - now.getMilliseconds()
  return remain > 0 ? remain : 60_000
}
