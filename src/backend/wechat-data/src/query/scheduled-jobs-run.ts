/**
 * 到点执行定时任务。
 *
 * 发消息：把正文写入消息列表，由已有的 Webhook 或托管应用发出。
 * 触发任务：给「任务信息」补一条定时触发记录，再走它原来的投递。
 */
import { insertScheduledMessageListRecord } from './message-list-store-records.ts'
import { listTasks } from './wechat-tasks.ts'
import { listTaskInfos } from './task-center.ts'
import { withWritableDb } from './db-open.ts'
import { taskDbPath } from './task-db.ts'
import { readReplyPublicHttps } from './reply-tools/public-http.ts'
import {
  dueScheduledJobs,
  listScheduledJobs,
  markScheduledJobRun,
} from './scheduled-jobs.ts'
import type { ScheduledJob, ScheduledJobRunResult } from '../types-schedule.ts'

export interface ScheduleRunDeps {
  generateText: (prompt: string) => Promise<string>
  dispatchTrigger: (triggerId: number) => Promise<{ ok: boolean; error?: string }>
}

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : text.slice(0, max)
}

async function messageText(job: ScheduledJob, decryptedDir: string, deps: ScheduleRunDeps): Promise<string> {
  if (job.contentSource === 'custom') return clip(job.body, 800)
  if (job.contentSource === 'llm') {
    const text = await deps.generateText(job.body)
    return clip(text, 500)
  }
  if (job.contentSource === 'todos') {
    const open = listTasks(decryptedDir).items.filter((task) => task.status === 'open').slice(0, 8)
    if (open.length === 0) throw new Error('没有未完成的待办')
    return clip('待办提醒：\n' + open.map((task) => '- ' + task.title).join('\n'), 800)
  }
  const ac = new AbortController()
  const timer = setTimeout(() => { ac.abort() }, 6500)
  try {
    const response = await readReplyPublicHttps(job.apiUrl, { signal: ac.signal })
    const raw = response.text.trim()
    if (response.contentType.includes('json')) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const picked = [parsed['text'], parsed['message'], parsed['content']].find((item) => typeof item === 'string' && item.trim() !== '')
      if (typeof picked === 'string') return clip(picked, 800)
    }
    if (raw === '') throw new Error('接口没有返回正文')
    return clip(raw, 800)
  } finally {
    clearTimeout(timer)
  }
}

async function sendMessage(decryptedDir: string, job: ScheduledJob, deps: ScheduleRunDeps): Promise<string> {
  const text = await messageText(job, decryptedDir, deps)
  if (text === '') throw new Error('没有可发送的内容')
  const saved = insertScheduledMessageListRecord(decryptedDir, {
    chatName: job.chatName,
    chatUsername: job.chatUsername,
    targetName: job.targetName,
    targetUsername: job.targetUsername,
    text,
    note: '定时任务「' + job.name + '」',
  })
  if (!saved.ok) throw new Error(saved.error ?? '写入消息列表失败')
  return '已写入消息列表，等待已配置的下游发出'
}

async function fireTask(decryptedDir: string, job: ScheduledJob, deps: ScheduleRunDeps): Promise<string> {
  const task = listTaskInfos(decryptedDir).items.find((item) => item.id === job.taskId)
  if (task === undefined) throw new Error('任务信息不存在')
  if (task.status !== 'ready') throw new Error('这条任务还是待完善，不会发出去')
  const now = Date.now()
  const triggerId = withWritableDb(taskDbPath(decryptedDir), (db) => {
    const info = db.prepare(`INSERT INTO task_triggers
      (task_id, task_name, chat_username, chat_name, target_username, target_name, keyword, text, images, texts,
       message_local_id, message_sort_seq, triggered_at, callback_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?, 'pending')`).run(
      task.id, task.name, task.chatUsername, task.chatName, task.targetUsername, task.targetName,
      '定时', '定时触发：' + job.name, -now, now, now,
    )
    db.prepare('UPDATE task_info SET last_triggered_at = ?, trigger_count = trigger_count + 1 WHERE id = ?').run(now, task.id)
    return Number(info.lastInsertRowid)
  })
  const sent = await deps.dispatchTrigger(triggerId)
  if (!sent.ok) throw new Error(sent.error ?? '任务投递失败')
  return '已触发任务「' + task.name + '」'
}

export async function runScheduledJob(decryptedDir: string, job: ScheduledJob, deps: ScheduleRunDeps): Promise<ScheduledJobRunResult> {
  try {
    const detail = job.kind === 'task'
      ? await fireTask(decryptedDir, job, deps)
      : await sendMessage(decryptedDir, job, deps)
    markScheduledJobRun(decryptedDir, job.id, 'ok', '', job.repeat === 'once')
    return { ok: true, detail }
  } catch (e) {
    const error = ((e as Error).message || String(e)).slice(0, 200)
    try { markScheduledJobRun(decryptedDir, job.id, 'fail', error, false) } catch { /* 状态写失败不掩盖原因 */ }
    return { ok: false, error }
  }
}

let busy = false

export async function runDueScheduledJobs(decryptedDir: string, deps: ScheduleRunDeps, now = new Date()): Promise<number> {
  if (busy) return 0
  busy = true
  let ran = 0
  try {
    const due = dueScheduledJobs(listScheduledJobs(decryptedDir).items, now)
    for (const job of due) {
      await runScheduledJob(decryptedDir, job, deps)
      ran += 1
    }
    return ran
  } finally {
    busy = false
  }
}

export function scheduledJobById(decryptedDir: string, id: number): ScheduledJob | undefined {
  return listScheduledJobs(decryptedDir).items.find((job) => job.id === id)
}
