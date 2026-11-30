import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { dueScheduledJobs, listScheduledJobs, saveScheduledJob } from '../src/query/scheduled-jobs.ts'
import type { ScheduledJob } from '../src/types-schedule.ts'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function decrypted(): string {
  const root = mkdtempSync(join(tmpdir(), 'sched-'))
  roots.push(root)
  return join(root, 'decrypted')
}

const base: ScheduledJob = {
  id: 1, name: '早报', enabled: true, kind: 'message', repeat: 'daily', timeHm: '09:30',
  onceDate: '', weekdays: [], chatUsername: 'wxid_a', chatName: '小王', targetUsername: 'wxid_a', targetName: '小王',
  contentSource: 'custom', body: '早', apiUrl: '', taskId: 0, lastRunAt: 0, lastStatus: '', lastError: '',
  createdAt: 1, updatedAt: 1,
}

describe('定时任务到期', () => {
  it('每天只在指定分钟到期，同一分钟不重复', () => {
    const now = new Date(2026, 10, 27, 9, 30, 10)
    expect(dueScheduledJobs([base], now).map((job) => job.id)).toEqual([1])
    expect(dueScheduledJobs([{ ...base, lastRunAt: now.getTime() - 10_000 }], now)).toEqual([])
  })

  it('只一次必须对上日期，每周必须对上星期', () => {
    const friday = new Date(2026, 10, 27, 9, 30, 0)
    expect(dueScheduledJobs([{ ...base, repeat: 'once', onceDate: '2026-11-27' }], friday)).toHaveLength(1)
    expect(dueScheduledJobs([{ ...base, repeat: 'once', onceDate: '2026-11-26' }], friday)).toHaveLength(0)
    expect(dueScheduledJobs([{ ...base, repeat: 'weekly', weekdays: [5] }], friday)).toHaveLength(1)
    expect(dueScheduledJobs([{ ...base, repeat: 'weekly', weekdays: [1] }], friday)).toHaveLength(0)
  })
})

describe('定时任务保存', () => {
  it('群消息必须指定成员，保存后能读回', () => {
    const dir = decrypted()
    expect(saveScheduledJob(dir, { ...base, id: undefined, chatUsername: '1@chatroom', targetUsername: '', targetName: '' }).ok).toBe(false)
    const saved = saveScheduledJob(dir, { ...base, id: undefined, chatUsername: 'wxid_a' })
    expect(saved.ok).toBe(true)
    expect(listScheduledJobs(dir).items[0]?.name).toBe('早报')
  })
})
