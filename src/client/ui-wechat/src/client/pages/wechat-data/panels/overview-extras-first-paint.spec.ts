// @vitest-environment jsdom
/**
 * ST-6：总览 extras 的「固定 400ms」改成「首帧画完立刻发」。
 *
 * ## 为什么这条守卫值得单独立
 *
 * 核心两查询（`apiGetOverview` + `apiGetOverviewInsights`）回来之后，资金 / 存储
 * （`apiGetLedger` / `apiGetStorageStats`）原本**无条件**干等 `setTimeout(…, 400)`。
 * 那 400ms 不对应任何实测：机器快也等、机器慢也等，只是把两张卡的空窗一律拉长。
 * 改成两次 `requestAnimationFrame` 之后，行为差别只有一条判据能咬住 ——
 * **到底是等了两帧，还是等了一个固定时长**：源码里两种写法都能读成「让出一拍」。
 *
 * 所以这里不读源码文本，而是把 `requestAnimationFrame` / `cancelAnimationFrame`
 * 换成**可手动推进的队列**，直接观察回调在「第几帧」被触发。
 *
 * ## 第二条判据：撤销必须把**两个** id 都撤掉
 *
 * rAF 是两段：外层排内层。只撤外层的话，内层已经在队列里了，回调照样会跑
 * —— 卸载后仍然发一轮 extras，正是这次改动最容易引入的回归。
 * `scheduleAfterFirstPaint` 的返回值必须让「内层还没排上」「内层已排上」两种时机都停住。
 * @module overview-extras-first-paint.spec
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OVERVIEW_AUTO_REFRESH_MIN_MS,
  OVERVIEW_EXTRAS_DELAY_MS,
  closeExtrasGate,
  openExtrasGate,
  scheduleAfterFirstPaint,
  type ExtrasGate,
} from './overview-panel.tsx'

/** 一次 rAF 排队的记录：`id` 是这次请求的句柄，`run` 是它的回调。 */
interface Frame { id: number, run: FrameRequestCallback }

/** 可手动推进的 rAF 队列（浏览器给的是时钟，这里要的是「第几帧」可数）。 */
function installFrameQueue(): { frames: Frame[], canceled: number[], nextFrame: () => void, flushAll: () => void } {
  let seq = 0
  const frames: Frame[] = []
  const canceled: number[] = []
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    seq += 1
    frames.push({ id: seq, run: cb })
    return seq
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number): void => {
    canceled.push(id)
    // 真实浏览器里被撤销的回调**不会**再跑，所以要从队列里摘掉；
    // 只记 id 不摘的话，下面「撤销后队列应为空」那条断言就变成恒假。
    const at = frames.findIndex((f) => f.id === id)
    if (at >= 0) frames.splice(at, 1)
  })
  const nextFrame = (): void => {
    // 只推进队头：内层是在外层的回调里才排进来的，一次一帧正好对应真实时钟。
    const f = frames.shift()
    expect(f, '队列空了 —— 说明代码根本没排 rAF').toBeTruthy()
    f?.run(0)
  }
  const flushAll = (): void => {
    // 帧内可能再排帧，因此有界循环（两帧足够，留余量防死循环）。
    // 这里刻意**不**断言队列非空：反向用例（撤销之后）要的就是「跑完剩下的，不该有东西」。
    for (let i = 0; i < 8 && frames.length > 0; i += 1) {
      const f = frames.shift()
      f?.run(0)
    }
  }
  return { frames, canceled, nextFrame, flushAll }
}

/**
 * 只假掉 `setTimeout`（兜底定时器），**不碰** `requestAnimationFrame`。
 *
 * 为什么要点明 `toFake`：Vitest 默认那份清单在不同版本里对 rAF 的口径不一样，
 * 一旦它把 rAF 也接过去，上面那套「第几帧」的队列就被换掉了 —— 判据会静默退化成
 * 「看谁调用了 setTimeout」，而这一整条 spec 要验的恰好是「不再靠固定时长」。
 *
 * 不写显式类型标注：`useFakeTimers` 的参数类型是 `FakeMethod[]`（可变数组），
 * 而 `as const` / 窄联合数组会推成 readonly，赋值时报
 * 「readonly [...] 不能赋给 mutable FakeMethod[]」。让 TS 自己推即可。
 */
const FAKE_TIMERS = { toFake: ['setTimeout', 'clearTimeout'] } satisfies Parameters<typeof vi.useFakeTimers>[0]

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ST-6 首帧绘制后立刻发 extras（不再固定等）', () => {
  it('两次 rAF 之后才触发：一帧不够（那时还没绘制完）', () => {
    const q = installFrameQueue()
    const run = vi.fn()
    scheduleAfterFirstPaint(run)

    expect(run, '同步就跑了 ⇒ 连一帧都没让').not.toHaveBeenCalled()
    q.nextFrame()
    expect(run, '第一次 rAF 就跑 ⇒ 那时还在提交阶段，与 extras 抢的正是这一帧').not.toHaveBeenCalled()
    q.nextFrame()
    expect(run, '两次 rAF 之后仍未触发 ⇒ extras 永远发不出去').toHaveBeenCalledTimes(1)
    q.flushAll()
    expect(run, '同一拍被执行了两次').toHaveBeenCalledTimes(1)
  })

  it('正常路径不依赖兜底定时器（400ms 只是上限）', () => {
    const q = installFrameQueue()
    vi.useFakeTimers(FAKE_TIMERS)
    try {
      const run = vi.fn()
      scheduleAfterFirstPaint(run)
      q.flushAll()
      expect(run, '两帧到了却没发 ⇒ 还挂在固定定时器上').toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(OVERVIEW_EXTRAS_DELAY_MS * 2)
      expect(run, '兜底定时器把同一拍执行了两次').toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rAF 被节流时（窗口在后台）由兜底定时器放行 —— 否则 load() 会永久停在 await 上', () => {
    installFrameQueue()
    vi.useFakeTimers(FAKE_TIMERS)
    try {
      const run = vi.fn()
      scheduleAfterFirstPaint(run)
      // 一帧都不推进：模拟 Chromium 在后台窗口暂停 rAF。
      vi.advanceTimersByTime(OVERVIEW_EXTRAS_DELAY_MS - 1)
      expect(run, '兜底比公告的上限更早触发').not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(run, 'rAF 被节流时没有兜底 ⇒ load() 卡在 await 上，资金卡再也不补数').toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('撤销：外层 id 被撤，此后不再触发（卸载 / 重入）', () => {
    const q = installFrameQueue()
    const run = vi.fn()
    const cancel = scheduleAfterFirstPaint(run)
    expect(q.frames.length, '一个 rAF 都没排 ⇒ 这条用例的前提不成立').toBe(1)

    cancel()
    expect(q.canceled, '外层 rAF 没被撤销 ⇒ 卸载后仍会在下一帧继续排内层').toHaveLength(1)

    // 就算浏览器已经把那一次回调排队了，撤销之后也不许再跑 `run`。
    q.flushAll()
    expect(run, '撤销后 extras 仍然发了 ⇒ 卸载/重入那一拍没被取消').not.toHaveBeenCalled()
  })

  it('撤销发生在内层已排队之后：内层的 id 同样被撤，回调不再执行', () => {
    const q = installFrameQueue()
    const run = vi.fn()
    const cancel = scheduleAfterFirstPaint(run)
    q.nextFrame() // 外层跑过 ⇒ 内层已排上（此刻两个 id 都存在）
    expect(q.frames.length, '第二次 rAF 没排上 ⇒ 「两个 id 都要撤」这条判据退化成一条').toBe(1)
    const innerId = q.frames[0]?.id
    expect(innerId, '取不到内层 id ⇒ 下面那条断言咬不住').toBeTypeOf('number')

    cancel()
    expect(q.canceled, '内层 rAF 没被撤销 ⇒ 卸载后仍会发一轮 extras').toContain(innerId)
    q.flushAll()
    expect(run).not.toHaveBeenCalled()
  })
})

describe('ST-6 卸载 / 重入必须能取消（原 `extrasTimerRef` 的清理语义原样保留）', () => {
  it('closeExtrasGate 之后那次 await 会 resolve（否则 load() 永不返回、在途任务永远不清空）', async () => {
    const q = installFrameQueue()
    void q
    const gate: ExtrasGate = { cancel: null, resolve: null }
    let settled = false
    const wait = openExtrasGate(gate).then(() => { settled = true })

    expect(gate.cancel, 'openExtrasGate 没把撤销把手放回闸门 ⇒ 卸载时无从取消').toBeTypeOf('function')
    expect(settled).toBe(false)

    closeExtrasGate(gate)
    await wait
    expect(settled, '关掉闸门之后等待者没被唤醒 ⇒ 那次 load() 会永远停在 await 上').toBe(true)
    expect(gate.cancel, '关掉之后闸门里还留着撤销把手 ⇒ 下一次会去撤一个已完成的拍').toBeNull()
    expect(gate.resolve).toBeNull()
  })

  it('重入：新的一拍顶掉旧的一拍 —— 旧的那次 await 必须被唤醒（否则在途任务永远不清空）', async () => {
    const q = installFrameQueue()
    vi.useFakeTimers(FAKE_TIMERS)
    try {
      const gate: ExtrasGate = { cancel: null, resolve: null }
      let firstResumed = 0
      const first = openExtrasGate(gate).then(() => { firstResumed += 1 })
      expect(gate.cancel, 'openExtrasGate 没把撤销把手放回闸门').toBeTypeOf('function')

      // 重入：再排一拍。旧那一拍的 rAF 必须被撤，且它的等待者必须被唤醒。
      const second = openExtrasGate(gate)
      await first
      expect(firstResumed, '重入没有唤醒上一次的 await ⇒ 那次 load() 永远停在原地').toBe(1)
      expect(q.canceled, '重入没有撤掉旧拍的 rAF ⇒ 两个回调都会 fire').toHaveLength(1)

      closeExtrasGate(gate)
      await second
      // 全程一帧都没推进：两拍都是被「关掉」放行的，说明兜底/取消链路真的接上了。
      expect(q.frames.length, '还有 rAF 挂在队列上 ⇒ 上面撤的不是全部').toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ST-6 其它常量没被顺手改掉（自动刷新与兜底上限是两件事）', () => {
  it('自动刷新仍是「秒级」，且 extras 兜底远小于它', () => {
    // 不断言具体数字：那个值属于自动刷新那条线（8s / 30s 都出现过），
    // 本次改动只碰 extras 那一拍，不该把它钉在这里、也不该被它的调整带红。
    expect(OVERVIEW_AUTO_REFRESH_MIN_MS, '自动刷新下限被改成了毫秒级 ⇒ 会把后端打成连续重查询')
      .toBeGreaterThanOrEqual(1_000)
    expect(OVERVIEW_EXTRAS_DELAY_MS, '兜底上限必须是个正数，否则 setTimeout 会立刻触发').toBeGreaterThan(0)
    expect(OVERVIEW_EXTRAS_DELAY_MS, '兜底上限涨到与自动刷新同量级 ⇒ 它就不是「兜底」而是新的一拍延迟')
      .toBeLessThan(OVERVIEW_AUTO_REFRESH_MIN_MS)
  })
})
