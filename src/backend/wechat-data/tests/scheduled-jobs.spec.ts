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
  contentSource: 'custom', body: '早', apiUrl: '', webhookUrl: 'https://down.example/hook', appInstanceId: '', taskId: 0, lastRunAt: 0, lastStatus: '', lastError: '',
  createdAt: 1, updatedAt: 1,
}

describe('定时任务到期', () => {
  it('每天只在指定分钟到期，同一分钟不重复', () => {
    const now = new Date(2026, 10, 27, 9, 30, 10)
    expect(dueScheduledJobs([base], now).map((job) => job.id)).toEqual([1])
    expect(dueScheduledJobs([{ ...base, lastRunAt: now.getTime() - 10_000 }], now)).toEqual([])
  })

  it('晚于设定时刻几十秒仍然算这一轮，早一分钟或超过宽限则不到期', () => {
    const early = new Date(2026, 10, 27, 9, 29, 50)
    const late = new Date(2026, 10, 27, 9, 31, 20)
    const missed = new Date(2026, 10, 27, 9, 32, 0)
    expect(dueScheduledJobs([base], early)).toEqual([])
    expect(dueScheduledJobs([base], late).map((job) => job.id)).toEqual([1])
    expect(dueScheduledJobs([base], missed)).toEqual([])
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
    expect(listScheduledJobs(dir).items[0]?.webhookUrl).toBe('https://down.example/hook')
  })

  it('没有发送地址也没有托管应用时不能保存', () => {
    const dir = decrypted()
    const saved = saveScheduledJob(dir, { ...base, id: undefined, webhookUrl: '', appInstanceId: '' })
    expect(saved.ok).toBe(false)
    expect(saved.error).toContain('发送地址或托管应用')
  })
})
