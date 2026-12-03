/**
 * 定时任务的两条行为判据（手动运行与后台到点都走同一条 `runScheduledJob`）。
 *
 * 为什么单开一份：`scheduled-jobs.spec.ts` 只测了「到期判定」与「保存校验」两件事，
 * 真正的**副作用**（写进消息列表时来源是什么、成功/失败有没有回写状态）一条都没覆盖。
 * 这正是「立即运行之后记录看起来像手动发的」那个 bug 能溜进来的原因。
 *
 * @vitest-environment node
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { runScheduledJob } from '../src/query/scheduled-jobs-run.ts'
import { listScheduledJobs, saveScheduledJob } from '../src/query/scheduled-jobs.ts'
import { withWritableDb } from '../src/query/db-open.ts'
import { ensureMessageListSchema } from '../src/query/message-list-store-schema.ts'
import { listMessageListRecords } from '../src/query/message-list-store.ts'
import { taskDbPath } from '../src/query/task-db.ts'
import type { ScheduledJob } from '../src/types-schedule.ts'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function decrypted(): string {
  const root = mkdtempSync(join(tmpdir(), 'sched-run-'))
  roots.push(root)
  const dir = join(root, 'decrypted')
  mkdirSync(join(dir, 'contact'), { recursive: true })
  return dir
}

/** 造一张最小可用的任务库：消息列表记录表由第一次写入时自动建。 */
function seedDb(dir: string): void {
  mkdirSync(dirname(taskDbPath(dir)), { recursive: true })
  const db = new DatabaseSync(taskDbPath(dir))
  try { db.exec('PRAGMA journal_mode=WAL') } finally { db.close() }
}

/** 直接读库，绕过被测代码的读路径 —— 判据要看的是落盘的事实。 */
function rows(dir: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(taskDbPath(dir))
  try {
    // 表由第一次写入时才建（`ensureMessageListSchema` 在建表里跑）：
    // 「一条都没写」的库本来就没有这张表，那不是错误，是"零行"。
    const exists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_list_records'",
    ).get()
    if (exists === undefined) return []
    return db.prepare('SELECT * FROM message_list_records ORDER BY id').all() as Array<Record<string, unknown>>
  } finally { db.close() }
}

const deps = {
  generateText: async (): Promise<string> => '模型生成的一句',
  dispatchTrigger: async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true }),
}

const base = {
  id: undefined,
  name: '早报',
  enabled: true,
  kind: 'message' as const,
  repeat: 'daily' as const,
  timeHm: '09:30',
  onceDate: '',
  weekdays: [] as number[],
  chatUsername: 'wxid_a',
  chatName: '小王',
  targetUsername: 'wxid_a',
  targetName: '小王',
  contentSource: 'custom' as const,
  body: '早',
  apiUrl: '',
  webhookUrl: 'https://down.example/hook',
  appInstanceId: '',
  taskId: 0,
}

describe('定时任务执行', () => {
  it('发消息这一路写进消息列表时来源是 schedule，不是 manual', async () => {
    const dir = decrypted()
    seedDb(dir)
    const saved = saveScheduledJob(dir, base)
    expect(saved.ok).toBe(true)
    const job = listScheduledJobs(dir).items[0] as ScheduledJob

    const result = await runScheduledJob(dir, job, deps)
    expect(result.ok).toBe(true)
    expect(result.detail).toContain('消息列表')

    const [row] = rows(dir)
    // 这条就是行为判据：下游与面板靠 `source` 区分「人写的」和「到点写的」。
    // 写回 'manual' 会让定时任务在消息列表里冒充人工操作，排查时对不上账。
    expect(row?.['source']).toBe('schedule')
    expect(row?.['text']).toBe('早')
    expect(row?.['status']).toBe('pending')

    // 光落库对还不够：读路径的 `sourceOf` 是白名单，漏掉 'schedule' 会把这条
    // 记录静默降级成 manual —— 面板与筛选看起来完全正常，只是分类错了。
    const listed = listMessageListRecords(dir, { source: 'schedule' })
    expect(listed.items.map((item) => item.id)).toEqual([row?.['id']])
    expect(listed.items[0]?.source).toBe('schedule')
  })

  it('执行成功后回写 lastStatus 与 lastRunAt，只跑一次的任务会自己停用', async () => {
    const dir = decrypted()
    seedDb(dir)
    expect(saveScheduledJob(dir, { ...base, repeat: 'once', onceDate: '2026-11-29' }).ok).toBe(true)
    const job = listScheduledJobs(dir).items[0] as ScheduledJob

    expect((await runScheduledJob(dir, job, deps)).ok).toBe(true)

    const after = listScheduledJobs(dir).items[0] as ScheduledJob
    expect(after.lastStatus).toBe('ok')
    expect(after.lastRunAt).toBeGreaterThan(0)
    // `repeat: 'once'` 成功一次就关掉 —— 否则第二天同一分钟它还会再跑一遍。
    expect(after.enabled).toBe(false)
  })

  it('失败时 lastStatus 记 fail 与可读原因，且不写入消息列表', async () => {
    const dir = decrypted()
    seedDb(dir)
    // 接口源给了不可达地址：`readReplyPublicHttps` 会在取正文时失败。
    expect(saveScheduledJob(dir, {
      ...base, contentSource: 'api', apiUrl: 'https://127.0.0.1:9/never',
    }).ok).toBe(true)
    const job = listScheduledJobs(dir).items[0] as ScheduledJob

    const result = await runScheduledJob(dir, job, deps)
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()

    const after = listScheduledJobs(dir).items[0] as ScheduledJob
    expect(after.lastStatus).toBe('fail')
    expect(after.lastError).not.toBe('')
    // 失败的这一拍不该在消息列表里留下半条 —— 那条记录会被下游当成待发。
    expect(rows(dir)).toEqual([])
  })

  it('空地址的占位规则不会挡住已经配好的发送地址', async () => {
    const dir = decrypted()
    seedDb(dir)
    const now = Date.now()
    withWritableDb(taskDbPath(dir), (db) => {
      ensureMessageListSchema(db)
      db.prepare(`INSERT INTO message_list_rules
        (account_key, chat_username, chat_name, target_name, webhook_url, created_at, updated_at)
        VALUES ('', '', '小王', '小王', '', ?, ?)`).run(now, now)
      db.prepare(`INSERT INTO message_list_rules
        (account_key, chat_username, chat_name, target_name, webhook_url, created_at, updated_at)
        VALUES ('acct', 'wxid_a', '小王', '小王', 'https://down.example/hook', ?, ?)`).run(now, now)
    })
    expect(saveScheduledJob(dir, base).ok).toBe(true)
    const job = listScheduledJobs(dir).items[0] as ScheduledJob
    expect((await runScheduledJob(dir, job, deps)).ok).toBe(true)
    expect(rows(dir)[0]?.['webhook_url']).toBe('https://down.example/hook')
  })
})
