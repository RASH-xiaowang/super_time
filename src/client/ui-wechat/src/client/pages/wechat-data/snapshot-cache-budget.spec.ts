/**
 * 快照缓存的**字节记账**（2026-11-30 W10/MM-7）。
 *
 * 背景：`SNAPSHOT_CACHE_MAX = 60` 原来只管条数，而单条大小差两个数量级 ——
 * 60 条 50 消息的会话快照约 0.4MB，但 `kb:graph` 那种全量图快照单条 1.5MB，
 * 最坏 **60 × 1.5MB ≈ 90MB** 常驻。
 *
 * 这里钉住四件事，任何一条坏了都意味着「内存上界只是注释」：
 *  1. 写入按 `JSON.stringify(...).length` 记账；
 *  2. 超字节预算时从**最久未用**那端淘汰（不是最早写入）；
 *  3. 所有删除路径都同步扣减记账（否则记账只增不减，缓存会自己把自己饿死）；
 *  4. 单条超预算 ⇒ 不缓存（否则刚写进去就被自己挤掉，白序列化一次还带走好条目）。
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearSnapshotCache,
  invalidateSnapshotCache,
  snapshotCacheUsage,
  snapshotDelete,
  snapshotHit,
  snapshotSet,
} from './cache.ts'

/** 造一个序列化后大约 `chars` 个字符的值。 */
function blob(chars: number): { payload: string } {
  // JSON.stringify({payload:'xxx'}) 的固定开销是 `{"payload":""}` = 14 个字符。
  return { payload: 'x'.repeat(Math.max(0, chars - 14)) }
}

/** 一条值的实际记账大小（与实现同一个口径，便于断言精确值）。 */
function sizeOf(value: unknown): number {
  return JSON.stringify(value).length
}

beforeEach(() => {
  clearSnapshotCache()
})

describe('快照缓存字节记账', () => {
  it('写入后 usage.chars 等于该值的序列化长度', () => {
    const v = blob(1000)
    snapshotSet('k1', v)
    expect(snapshotCacheUsage().chars).toBe(sizeOf(v))
    expect(snapshotCacheUsage().entries).toBe(1)
  })

  it('同一个键写两次不重复记账', () => {
    const a = blob(500)
    const b = blob(900)
    snapshotSet('k', a)
    snapshotSet('k', b)
    expect(snapshotCacheUsage().chars, '覆盖写没扣旧值 ⇒ 记账会只增不减').toBe(sizeOf(b))
    expect(snapshotCacheUsage().entries).toBe(1)
  })

  it('所有删除路径都扣减记账（drop / delete / clear / invalidate）', () => {
    snapshotSet('a', blob(400))
    snapshotSet('b', blob(600))
    expect(snapshotCacheUsage().chars).toBe(1000)

    snapshotDelete('a')
    expect(snapshotCacheUsage().chars, 'snapshotDelete 没扣记账').toBe(600)

    // 让 b 老到超过 STALE_SERVE_CEILING_MS（5 分钟）再 invalidate：只有过期条目会被丢。
    const realNow = Date.now
    try {
      Date.now = () => realNow() + 6 * 60_000
      invalidateSnapshotCache()
    } finally {
      Date.now = realNow
    }
    expect(snapshotCacheUsage().chars, 'invalidateSnapshotCache 丢过期条目时没扣记账').toBe(0)
    expect(snapshotCacheUsage().entries).toBe(0)
  })

  it('过期读（snapshotHit）丢掉条目时也扣记账', () => {
    const v = blob(700)
    snapshotSet('k', v)
    const realNow = Date.now
    try {
      // SNAPSHOT_TTL_MS = 30s，越过它即视为过期。
      Date.now = () => realNow() + 31_000
      expect(snapshotHit('k')).toBeUndefined()
    } finally {
      Date.now = realNow
    }
    expect(snapshotCacheUsage().chars, 'TTL 过期丢弃没扣记账').toBe(0)
  })

  it('clearSnapshotCache 把记账归零', () => {
    snapshotSet('a', blob(300))
    snapshotSet('b', blob(300))
    clearSnapshotCache()
    expect(snapshotCacheUsage()).toMatchObject({ entries: 0, chars: 0 })
  })

  it('超字节预算时淘汰最久未用的那一条，而不是最早写入的', () => {
    const unit = 1024 * 1024
    // 24MB 预算：塞 25 条 1MB 会触发一次淘汰。
    for (let i = 0; i < 24; i++) snapshotSet(`k${String(i)}`, blob(unit))
    expect(snapshotCacheUsage().entries).toBe(24)
    // 把 k0 读一次 ⇒ 它变成「最近使用」，被淘汰的应该是 k1。
    expect(snapshotHit('k0')).toBeDefined()
    snapshotSet('k24', blob(unit))

    const usage = snapshotCacheUsage()
    expect(usage.chars, '字节预算没生效').toBeLessThanOrEqual(usage.maxChars)
    expect(snapshotHit('k0'), 'LRU 退化成 FIFO：用户正在看的那条被挤掉了').toBeDefined()
    expect(snapshotHit('k1'), '最久未用的那条应该先走').toBeUndefined()
    expect(snapshotHit('k24')).toBeDefined()
  })

  it('单条超预算 ⇒ 不缓存（不白序列化、不带走好条目）', () => {
    const small = blob(1000)
    snapshotSet('keep', small)
    const before = snapshotCacheUsage()
    // 25MB > 24MB 预算。
    snapshotSet('huge', blob(25 * 1024 * 1024))
    const after = snapshotCacheUsage()
    expect(after.entries, '超预算的单条不该入缓存').toBe(before.entries)
    expect(after.chars).toBe(before.chars)
    expect(snapshotHit('keep'), '超预算写入把好条目挤掉了').toBeDefined()
  })

  it('循环引用这类序列化不了的值不抛、不破坏记账', () => {
    snapshotSet('ok', blob(200))
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    expect(() => snapshotSet('cyclic', cyclic)).not.toThrow()
    // 记 0 字符，只受条数上限约束 —— 不会误删别人。
    expect(snapshotHit('ok')).toBeDefined()
    expect(snapshotCacheUsage().chars).toBe(sizeOf(blob(200)))
  })
})
