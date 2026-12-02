/**
 * 快照发布锁：同一目标的发布必须串行；等待有上限；抛错也要释放门闩。
 *
 * 场景是真实存在的：实时同步 tick 与「修复/立即解密」RPC 同进程并发，两边的
 * `atomicReplace` 都指向同一份快照。没有这把锁时语义是「最后写入者赢」——
 * 旧一代可能压在新一代之上。锁只覆盖发布几毫秒，不影响解密与推送节奏。
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PUBLISH_LOCK_WAIT_MS, withPublishLock } from '../src/query/snapshot-publish-lock.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('withPublishLock', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('同一目标的两次发布串行：后一个必须等前一个结束', async () => {
    const events: string[] = []
    const releaseFirst = deferred()
    const first = withPublishLock('t.db', async () => {
      events.push('first:start')
      await releaseFirst.promise
      events.push('first:end')
    })
    const second = withPublishLock('t.db', async () => {
      events.push('second:start')
      events.push('second:end')
    })
    await vi.advanceTimersByTimeAsync(0)
    releaseFirst.resolve()
    await Promise.all([first, second])
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end'])
  })

  it('不同目标互不阻塞', async () => {
    const events: string[] = []
    const releaseA = deferred()
    const a = withPublishLock('a.db', async () => {
      events.push('a:start')
      await releaseA.promise
      events.push('a:end')
    })
    const b = withPublishLock('b.db', async () => { events.push('b:end') })
    await vi.advanceTimersByTimeAsync(0)
    releaseA.resolve()
    await Promise.all([a, b])
    expect(events).toEqual(['a:start', 'b:end', 'a:end'])
  })

  it('唯一等待者超时后，新来的发布仍须等持有者结束', async () => {
    const events: string[] = []
    const releaseFirst = deferred()
    const first = withPublishLock('slow.db', async () => {
      events.push('first:start')
      await releaseFirst.promise
      events.push('first:end')
    })
    await vi.advanceTimersByTimeAsync(0)

    const expired = vi.fn(async () => {})
    const timeout = expect(withPublishLock('slow.db', expired)).rejects
      .toThrow(/^快照发布等待超时（另一写者仍在发布）$/)
    await Promise.all([timeout, vi.advanceTimersByTimeAsync(PUBLISH_LOCK_WAIT_MS)])

    const third = withPublishLock('slow.db', async () => {
      events.push('third:start')
      return 'third'
    })
    await vi.advanceTimersByTimeAsync(0)
    releaseFirst.resolve()

    await first
    await expect(third).resolves.toBe('third')
    expect(expired).not.toHaveBeenCalled()
    expect(events).toEqual(['first:start', 'first:end', 'third:start'])
  })

  it('跳过超时的队首与队中等待者，剩余发布仍按入队顺序执行', async () => {
    const events: string[] = []
    const releaseFirst = deferred()
    const releaseNext = deferred()
    const first = withPublishLock('queue.db', () => releaseFirst.promise)
    const expired = vi.fn(async () => {})
    const headTimeout = expect(withPublishLock('queue.db', expired, 5)).rejects.toThrow(/等待超时/)
    const next = withPublishLock('queue.db', async () => {
      events.push('next:start')
      await releaseNext.promise
      events.push('next:end')
    })
    const middleTimeout = expect(withPublishLock('queue.db', expired, 10)).rejects.toThrow(/等待超时/)
    const last = withPublishLock('queue.db', async () => { events.push('last:start') })

    await Promise.all([headTimeout, middleTimeout, vi.advanceTimersByTimeAsync(10)])
    expect(events).toEqual([])

    releaseFirst.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(events).toEqual(['next:start'])
    releaseNext.resolve()

    await Promise.all([first, next, last])
    expect(expired).not.toHaveBeenCalled()
    expect(events).toEqual(['next:start', 'next:end', 'last:start'])
  })

  it('发布抛错后交给已排队的发布，队列排空后仍可继续使用', async () => {
    const releaseFirst = deferred()
    const error = new Error('boom')
    const first = withPublishLock('err.db', async () => {
      await releaseFirst.promise
      throw error
    })
    const firstFailed = expect(first).rejects.toBe(error)
    const next = withPublishLock('err.db', async () => 'next')
    releaseFirst.resolve()

    await Promise.all([firstFailed, expect(next).resolves.toBe('next')])
    expect(vi.getTimerCount()).toBe(0)
    await expect(withPublishLock('err.db', async () => 'fresh')).resolves.toBe('fresh')
  })
})
