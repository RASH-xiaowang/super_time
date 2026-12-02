/**
 * `sync-watch.ts` 的行为守卫（2026-10-13，WAL 实时推送）。
 *
 * 这一族决定「微信一写 WAL，后端要立刻拍一次同步而不是等下一个 10s 轮询拍」。
 * 坏形状都是**静默**的：
 *  · 防抖被拿掉 ⇒ 一个写入簇触发一串节拍，把单线程 worker 打成风暴；
 *  · 限频被拿掉 ⇒ 活跃会话期间节拍无上界（每个节拍是 42 stat + 一次 WAL 补丁 + 一次推送）；
 *  · 目录变化不重挂 ⇒ 数据根迁移/报错恢复后监听挂在旧目录上，实时性悄悄消失；
 *  · stop 不清定时器/不关监听 ⇒ 组件卸载后监听还活着，写任何文件都会调一个死回调。
 *
 * 集成用例用**真 fs.watch**（本机/CI 都是 NTFS）：写一个文件 → onTrigger 必须有界到达，
 * 这是「WAL 写入 → 推送」链路里唯一依赖操作系统的半环，mock 掉就等于没测。
 * @vitest-environment node
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as snapshotReconcile from '../src/query/snapshot-reconcile.ts'
import * as snapshotSidecars from '../src/query/snapshot-sidecars.ts'
import { SYNC_FALLBACK_FAST_MS, SYNC_INTERVAL_MS } from '../src/query/sync-pacing.ts'
import { SYNC_TRAILING_DELAY_MS } from '../src/query/sync-trigger.ts'
import * as syncWatchModule from '../src/query/sync-watch.ts'
import { startSyncWatch, WATCH_DEBOUNCE_MS, WATCH_MIN_GAP_MS, type SyncWatcherLike } from '../src/query/sync-watch.ts'
import { startRealtimeSync } from '../src/query/sync.ts'

interface FakeWatcher extends SyncWatcherLike {
  dir: string
  closed: boolean
  fire(evt: string, fname: string | null): void
  err(e: Error): void
}

function makeFakeWatch(): { watchDir: (dir: string, onChange: (evt: string, fname: string | null) => void) => FakeWatcher; watchers: FakeWatcher[] } {
  const watchers: FakeWatcher[] = []
  const watchDir = (dir: string, onChange: (evt: string, fname: string | null) => void): FakeWatcher => {
    const w: FakeWatcher = {
      dir,
      closed: false,
      fire: onChange,
      err: () => {},
      close() { this.closed = true },
      on(_e: 'error', cb: (err: Error) => void) { this.err = cb },
    }
    watchers.push(w)
    return w
  }
  return { watchDir, watchers }
}

const scratch: string[] = []
const handles: Array<{ stop(): void }> = []
afterEach(() => {
  for (const h of handles.splice(0)) h.stop()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `wx-watch-${tag}-`))
  scratch.push(dir)
  return dir
}

async function waitFor(predicate: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

describe('WAL 监听的触发纪律（注入假 watch + 假时钟）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('一个写入簇经 WATCH_DEBOUNCE_MS 防抖合并成一次触发（防抖前零触发）', () => {
    const fw = makeFakeWatch()
    const onTrigger = vi.fn()
    const h = startSyncWatch({ onTrigger }, { watchDir: fw.watchDir })
    handles.push(h)
    h.refresh('C:/wx/raw')
    expect(fw.watchers).toHaveLength(1)
    fw.watchers[0]!.fire('change', 'MSG0.db-wal')
    vi.advanceTimersByTime(100)
    fw.watchers[0]!.fire('change', 'MSG1.db-wal')
    vi.advanceTimersByTime(100)
    fw.watchers[0]!.fire('rename', 'MSG0.db')
    expect(onTrigger, '防抖窗口内不许触发').not.toHaveBeenCalled()
    vi.advanceTimersByTime(WATCH_DEBOUNCE_MS)
    expect(onTrigger, '一个簇只该合并成一次').toHaveBeenCalledTimes(1)
  })

  it('WATCH_MIN_GAP_MS 内的第二次写入改为尾随补发，不会被直接丢掉', () => {
    const fw = makeFakeWatch()
    const onTrigger = vi.fn()
    const h = startSyncWatch({ onTrigger }, { watchDir: fw.watchDir })
    handles.push(h)
    h.refresh('C:/wx/raw')
    fw.watchers[0]!.fire('change', 'MSG0.db-wal')
    vi.advanceTimersByTime(WATCH_DEBOUNCE_MS)
    expect(onTrigger).toHaveBeenCalledTimes(1)
    // 第一次触发后立刻再写：防抖结束时仍落在限频窗口内，必须排成尾随补发。
    fw.watchers[0]!.fire('change', 'MSG0.db-wal')
    vi.advanceTimersByTime(WATCH_DEBOUNCE_MS)
    expect(onTrigger, '限频窗口内先不许立即触发').toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(WATCH_MIN_GAP_MS - WATCH_DEBOUNCE_MS)
    expect(onTrigger, '窗口结束前必须补发这一次写入').toHaveBeenCalledTimes(2)
    // 尾随补发后，再越过一个完整窗口应该恢复即时触发。
    vi.advanceTimersByTime(WATCH_MIN_GAP_MS)
    fw.watchers[0]!.fire('change', 'MSG0.db-wal')
    vi.advanceTimersByTime(WATCH_DEBOUNCE_MS)
    expect(onTrigger, '越过窗口后必须恢复').toHaveBeenCalledTimes(3)
  })

  it('refresh 换目录 ⇒ 旧监听关闭、新目录重挂；同目录重复 refresh 是空操作', () => {
    const fw = makeFakeWatch()
    const onTrigger = vi.fn()
    const onAttached = vi.fn()
    const h = startSyncWatch({ onTrigger, onAttached }, { watchDir: fw.watchDir })
    handles.push(h)
    h.refresh('C:/wx/raw')
    h.refresh('C:/wx/raw')
    expect(fw.watchers, '同目录重复 refresh 不该重挂').toHaveLength(1)
    expect(onAttached, '新挂载成功必须上报一次（探针/诊断日志靠它确认挂在哪个目录）').toHaveBeenCalledTimes(1)
    h.refresh('D:/wx/raw2')
    expect(fw.watchers).toHaveLength(2)
    expect(fw.watchers[0]?.closed, '旧目录的监听必须关掉').toBe(true)
    expect(fw.watchers[1]?.dir).toBe('D:/wx/raw2')
    expect(onAttached).toHaveBeenCalledTimes(2)
    fw.watchers[1]!.fire('change', 'x.db-wal')
    vi.advanceTimersByTime(WATCH_DEBOUNCE_MS)
    expect(onTrigger, '新目录的事件必须能触发').toHaveBeenCalledTimes(1)
  })

  it('监听报错只上报一次并摘掉自己；refresh 重挂后自愈', () => {
    const fw = makeFakeWatch()
    const onTrigger = vi.fn()
    const onWatchError = vi.fn()
    const h = startSyncWatch({ onTrigger, onWatchError }, { watchDir: fw.watchDir })
    handles.push(h)
    h.refresh('C:/wx/raw')
    fw.watchers[0]!.err(new Error('句柄失效'))
    fw.watchers[0]!.err(new Error('再来一次'))
    expect(onWatchError, '同一段故障只报一次').toHaveBeenCalledTimes(1)
    expect(fw.watchers[0]?.closed, '报错的监听必须摘掉').toBe(true)
    h.refresh('C:/wx/raw')
    expect(fw.watchers, 'refresh 必须重挂').toHaveLength(2)
    fw.watchers[1]!.err(new Error('新监听又坏了'))
    expect(onWatchError, '重挂后的新故障要重新报一次').toHaveBeenCalledTimes(2)
  })

  it('watchDir 抛错（挂载失败）⇒ 上报一次、不崩溃；后续 refresh 照常重试', () => {
    const onTrigger = vi.fn()
    const onWatchError = vi.fn()
    const h = startSyncWatch({ onTrigger, onWatchError }, {
      watchDir: () => { throw new Error('ENOSPC') },
    })
    handles.push(h)
    h.refresh('C:/wx/raw')
    expect(onWatchError).toHaveBeenCalledTimes(1)
    expect(String(onWatchError.mock.calls[0]?.[0])).toContain('挂载失败')
  })

  it('stop ⇒ 防抖/尾随定时器都清掉、监听关闭（卸载后一个死回调都不留）', () => {
    const fw = makeFakeWatch()
    const onTrigger = vi.fn()
    const h = startSyncWatch({ onTrigger }, { watchDir: fw.watchDir })
    h.refresh('C:/wx/raw')
    fw.watchers[0]!.fire('change', 'MSG0.db-wal')
    vi.advanceTimersByTime(WATCH_DEBOUNCE_MS)
    expect(onTrigger).toHaveBeenCalledTimes(1)
    fw.watchers[0]!.fire('change', 'MSG0.db-wal')
    vi.advanceTimersByTime(WATCH_DEBOUNCE_MS)
    expect(onTrigger, '尾随还在等待限频窗口').toHaveBeenCalledTimes(1)
    h.stop()
    vi.advanceTimersByTime(10_000)
    expect(onTrigger, 'stop 后防抖/尾随定时器都不许再触发').toHaveBeenCalledTimes(1)
    expect(fw.watchers[0]?.closed, 'stop 必须关闭监听').toBe(true)
  })
})

describe('WAL 监听的半环集成（真 fs.watch，NTFS）', () => {
  it('真实目录里写一个新文件 ⇒ onTrigger 有界到达（这就是「WAL 写入 → 立刻拍一拍」的物理链路）', async () => {
    vi.useRealTimers()
    const dir = tempDir('real')
    const onTrigger = vi.fn()
    const h = startSyncWatch({ onTrigger })
    handles.push(h)
    h.refresh(dir)
    // 让 OS 的监听真正就位（watch() 返回后事件表要一小段建立时间）
    await new Promise((resolve) => setTimeout(resolve, 150))
    writeFileSync(join(dir, 'MSG0.db-wal'), 'frame')
    const hit = await waitFor(() => onTrigger.mock.calls.length >= 1, 3000)
    expect(hit, '真 fs.watch 下写文件 3s 内必须触发一次').toBe(true)
    expect(onTrigger).toHaveBeenCalledTimes(1)
  })
})

describe('实时同步循环的接线', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubEnv('SUPERTIME_SYNC_OFF', '0')
    vi.stubEnv('SUPERTIME_SYNC_WATCH', '1')
    // 这里只量调度；启动清扫与对账由各自的磁盘用例覆盖。空 raw 目录没有库要解。
    vi.spyOn(snapshotSidecars, 'cleanStaleSnapshotLeftovers').mockResolvedValue(undefined)
    vi.spyOn(snapshotReconcile, 'reconcileSnapshotWal').mockResolvedValue({ checked: 0, checkpointed: 0, quarantined: 0 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('同步循环接上监听器：在途事件只补一拍，拍当前 raw 根，stop 后不再拍', async () => {
    const root = tempDir('loop')
    const first = join(root, 'first')
    const second = join(root, 'second')
    mkdirSync(first)
    mkdirSync(second)
    let raw = first
    const rawProvider = vi.fn(() => raw)
    const fw = makeFakeWatch()
    const realStart = startSyncWatch
    vi.spyOn(syncWatchModule, 'startSyncWatch').mockImplementation((opts) => realStart({
      ...opts,
      onAttached(dir) {
        if (dir !== first) return
        // 注入两次已经过防抖的到达：首拍仍在执行，不能重入，也不能把事件丢掉。
        opts.onTrigger()
        opts.onTrigger()
      },
    }, { watchDir: fw.watchDir }))
    const stop = startRealtimeSync(rawProvider, () => join(root, 'decrypted'))
    handles.push({ stop })
    await vi.advanceTimersByTimeAsync(0)
    expect(fw.watchers.map((w) => w.dir)).toEqual([first])
    expect(rawProvider, '首拍未结束时不许并发跑').toHaveBeenCalledTimes(1)

    raw = second
    await vi.advanceTimersByTimeAsync(SYNC_TRAILING_DELAY_MS)
    expect(rawProvider, '在途事件必须合并补一拍，不等兜底轮询').toHaveBeenCalledTimes(2)
    expect(fw.watchers.map((w) => w.dir)).toEqual([first, second])
    expect(fw.watchers[0]?.closed).toBe(true)

    fw.watchers[1]!.fire('change', 'MSG0.db-wal')
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS)
    expect(rawProvider, '重挂后的 WAL 事件也必须拍 tick').toHaveBeenCalledTimes(3)
    fw.watchers[1]!.fire('change', 'MSG0.db-wal')
    stop()
    expect(fw.watchers[1]?.closed).toBe(true)
    await vi.advanceTimersByTimeAsync(SYNC_INTERVAL_MS + SYNC_FALLBACK_FAST_MS)
    expect(rawProvider, 'stop 必须关掉监听和兜底轮询').toHaveBeenCalledTimes(3)
  })

  it('监听挂不上时先快轮询，重挂成功后回慢档', async () => {
    const root = tempDir('fallback')
    const raw = join(root, 'raw')
    mkdirSync(raw)
    const rawProvider = vi.fn(() => raw)
    const fw = makeFakeWatch()
    const realStart = startSyncWatch
    let canWatch = false
    vi.spyOn(syncWatchModule, 'startSyncWatch').mockImplementation((opts) => realStart(opts, {
      watchDir: (dir, onChange) => canWatch ? fw.watchDir(dir, onChange) : null,
    }))
    const stop = startRealtimeSync(rawProvider, () => join(root, 'decrypted'))
    handles.push({ stop })
    await vi.advanceTimersByTimeAsync(SYNC_FALLBACK_FAST_MS - 1)
    expect(rawProvider).toHaveBeenCalledTimes(1)
    expect(fw.watchers).toHaveLength(0)
    canWatch = true
    await vi.advanceTimersByTimeAsync(1)
    expect(rawProvider, '没挂上时必须在快档轮询并重试监听').toHaveBeenCalledTimes(2)
    expect(fw.watchers.map((w) => w.dir)).toEqual([raw])

    // 重挂前已经排好的快拍允许跑一次；随后不再走快档，但仍须有慢档兜底。
    await vi.advanceTimersByTimeAsync(SYNC_FALLBACK_FAST_MS)
    const settledTicks = rawProvider.mock.calls.length
    await vi.advanceTimersByTimeAsync(SYNC_FALLBACK_FAST_MS)
    expect(rawProvider).toHaveBeenCalledTimes(settledTicks)
    await vi.advanceTimersByTimeAsync(SYNC_INTERVAL_MS - SYNC_FALLBACK_FAST_MS)
    expect(rawProvider, '有监听也不能删兜底').toHaveBeenCalledTimes(settledTicks + 1)
  })
})
