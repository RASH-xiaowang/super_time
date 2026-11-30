// @vitest-environment jsdom
/**
 * FR-5 的行为判据：**窗口位移只做差量观察**（2026-11-30）。
 *
 * ## 改前的白烧
 *
 * `moments-media-hook.ts` 里那条 effect 依赖 `[groups, renderKey]`，而 `renderKey` 是虚拟窗口
 * 首末下标的拼接 ⇒ **每移动一行就换值**。它做的事是「`ob.disconnect()` + 对滚动容器里
 * 全部 `[data-sns-key]` 整批 `observe()`」：
 *  · 滚过一屏 6–8 次窗口变化 ⇒ **约 700–900 次 `observe()`**；
 *  · IO 对每个**新**观察元素都会立刻补一次初始相交回调，回调里又逐格 `isInViewport`
 *    （每格 2 次 `getBoundingClientRect`）⇒ 每滚一行都在整屏量矩形；
 *  · `disconnect()` 连 portal 到 `document.body` 的详情浮层格子一起丢掉。
 *
 * ## 判据为什么必须数调用
 *
 * 「差量」不是一种写法而是一种**行为**：同一个元素不许被重复 observe、离开 DOM 的必须
 * unobserve、整批重挂的那个 `disconnect()` 必须不再发生。读源码文本只能证明「代码里有
 * 某个字符串」，证明不了第二、第三次窗口位移到底调了几次 —— 所以这里用假 IO 记流水账，
 * 直接数。
 *
 * @module moments-media-observe-diff
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  apiGetSnsImageDataUrl: vi.fn(),
  apiGetSnsVideoCoverDataUrl: vi.fn(),
  apiGetArticleCovers: vi.fn(),
  snsMediaCacheGet: vi.fn(),
  snsMediaCacheGetMany: vi.fn(),
  snsMediaCacheSet: vi.fn(),
}))
vi.mock('../api.ts', () => mocks)

const { useMomentsMedia } = await import('./moments-media.ts')
const { setDataDirIdentity } = await import('../cache.ts')

type Media = ReturnType<typeof useMomentsMedia>

/**
 * 假 IntersectionObserver：只记流水账，不自己发回调。
 *
 * 为什么必须记「元素身份」而不只是次数：差量的核心正是**同一个元素不许被 observe 第二次**。
 */
class LedgerIO implements IntersectionObserver {
  static instances: LedgerIO[] = []
  readonly observeLog: Element[] = []
  readonly unobserveLog: Element[] = []
  disconnectCount = 0
  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly thresholds: readonly number[] = [0]
  constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    void cb
    this.root = options?.root ?? null
    this.rootMargin = options?.rootMargin ?? '0px'
    LedgerIO.instances.push(this)
  }
  observe(el: Element): void { this.observeLog.push(el) }
  unobserve(el: Element): void { this.unobserveLog.push(el) }
  disconnect(): void { this.disconnectCount += 1 }
  takeRecords(): IntersectionObserverEntry[] { return [] }
}

const EMPTY_MOMENTS: never[] = []
/**
 * `groups` 的身份必须**稳定**：真机上面板传的是 `useMemo(() => groupByDate(scoped), [scoped])`，
 * 窗口位移时 `scoped` 没变 ⇒ 这个数组一直是同一个。判据若每轮新建一个 `[1]`，effect 会因为
 * `groups` 换身份而额外重跑一次，数出来的 `observe` 次数就不归因于 `renderKey` 了。
 */
const GROUPS: unknown[] = [1]

let host: HTMLDivElement
let root: Root
let media: Media | null = null
let scroll: HTMLDivElement

/**
 * 一个尽量贴近真机的宿主：滚动容器 + 一段 `[data-sns-key]` 占位格。
 *
 * `renderKey` 与窗口区间都由用例控制 —— 正好对应真机上「虚拟窗口一动就换 renderKey、
 * DOM 里换成另一批格子」这条路径。格子用**绝对下标**当 key，这样滑动窗口时 React 会
 * 真的卸载掉离开区间的那几个（差量的 `unobserve` 才有东西可数）。
 */
function Harness(props: { renderKey: string; from: number; to: number }): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  media = useMomentsMedia({
    moments: EMPTY_MOMENTS, viewer: null,
    scrollRef: scrollRef as React.MutableRefObject<HTMLDivElement | null>,
    groups: GROUPS, renderKey: props.renderKey, detailKey: '', rows: [], windowEnd: -1,
  })
  const cells: React.JSX.Element[] = []
  for (let i = props.from; i <= props.to; i += 1) {
    cells.push(createElement('div', { key: i, 'data-sns-key': 'k' + String(i) }))
  }
  return createElement('div', {
    ref: (el: HTMLDivElement | null) => {
      scrollRef.current = el
      if (el) scroll = el
    },
  }, ...cells)
}

/** 一次「窗口位移」：renderKey 与格子区间一起换。 */
function shift(from: number, to: number): void {
  act(() => {
    root.render(createElement(Harness, { renderKey: String(from) + '-' + String(to), from, to }))
  })
}

beforeEach(() => {
  media = null
  LedgerIO.instances = []
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  setDataDirIdentity('observe-diff-fixture')
  for (const fn of Object.values(mocks)) fn.mockReset()
  mocks.snsMediaCacheGet.mockResolvedValue(null)
  mocks.snsMediaCacheGetMany.mockResolvedValue({})
  mocks.snsMediaCacheSet.mockResolvedValue(undefined)
  mocks.apiGetSnsImageDataUrl.mockResolvedValue({ url: 'data:x' })
  mocks.apiGetArticleCovers.mockResolvedValue({ items: [] })
  vi.stubGlobal('IntersectionObserver', LedgerIO)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
  vi.unstubAllGlobals()
})

/** 唯一那个观察器（未开 StrictMode，宿主只挂一次）。 */
function io(): LedgerIO {
  expect(LedgerIO.instances.length, '观察器实例数不对').toBe(1)
  return LedgerIO.instances[0] as LedgerIO
}

describe('FR-5：窗口位移只做差量观察', () => {
  it('第二次窗口位移只 observe 新增、unobserve 移除，disconnect 一次都不调', () => {
    shift(0, 11)
    const ob = io()
    // 首轮：12 个格子全部新增（这批是「首屏」）
    expect(ob.observeLog, '首屏格子没被观察 ⇒ 永远不解码').toHaveLength(12)
    expect(ob.disconnectCount, '首轮就 disconnect 整批重挂').toBe(0)
    expect(ob.unobserveLog).toHaveLength(0)

    // 窗口往下移一行：格子 0 离开 DOM、格子 12 进入，renderKey 跟着换
    shift(1, 12)
    // 关键判据 ①：整批重挂的那个 disconnect 不许再出现
    expect(ob.disconnectCount, '窗口位移又调了 disconnect() ⇒ 又回到「整屏重挂」').toBe(0)
    // 关键判据 ②：只 observe 了**新增的那 1 个**，不是全量 13 个
    expect(ob.observeLog, '第二次位移 observe 了 ' + String(ob.observeLog.length) + ' 次（应只有新增的 1 个）').toHaveLength(13)
    // 关键判据 ③：离开 DOM 的那个被 unobserve 了（而不是留在观察器里白占）
    expect(ob.unobserveLog, '离开 DOM 的格子没被 unobserve ⇒ 差量只加不减').toHaveLength(1)

    // 再来一次更远的位移：窗口跳到 20..25 ⇒ 上一段 1..12 全部离开（12 个），6 个新增
    shift(20, 25)
    expect(ob.disconnectCount).toBe(0)
    expect(ob.observeLog).toHaveLength(19)
    expect(ob.unobserveLog).toHaveLength(13)
    const cellsNow = Array.from(scroll.querySelectorAll('[data-sns-key]'))
    expect(cellsNow).toHaveLength(6)
    // 观察器此刻持有的元素正是这 6 个（差量算对了：13 个加进来、13 个移出去）
    const net = new Set(ob.observeLog)
    for (const el of ob.unobserveLog) net.delete(el)
    expect(net).toEqual(new Set(cellsNow))
  })

  it('同一批格子重复渲染（renderKey 不变）不重复 observe', () => {
    shift(0, 11)
    shift(0, 11)
    shift(0, 11)
    const ob = io()
    expect(ob.observeLog, 'renderKey 没变却又 observe 了一遍').toHaveLength(12)
    expect(ob.disconnectCount).toBe(0)
    expect(ob.unobserveLog).toHaveLength(0)
  })

  it('观察本身不会多打一次后端（合成 IO 不发回调时也成立）', () => {
    shift(0, 2)
    const ob = io()
    // 没有 spec 登记过这些键 ⇒ 回调里 enqueueIntersecting 会全部跳过；
    // 这里只确认没有因为「差量」而多出 RPC。
    expect(mocks.apiGetSnsImageDataUrl).not.toHaveBeenCalled()
    expect(ob.observeLog).toHaveLength(3)
  })

  it('卸载时仍整体 disconnect（那是观察器自己的生命周期，不是窗口位移）', () => {
    shift(0, 3)
    const ob = io()
    expect(ob.observeLog).toHaveLength(4)
    act(() => { root.unmount() })
    expect(ob.disconnectCount, '卸载时不 disconnect ⇒ 观察器泄漏').toBe(1)
    expect(ob.unobserveLog, '卸载走的是 disconnect，不必逐元素 unobserve').toHaveLength(0)
    // afterEach 会再 unmount 一次：换一个已挂载的空 root 免得重复卸载同一个容器
    const spare = document.createElement('div')
    document.body.append(spare)
    root = createRoot(spare)
  })
})

describe('FR-5 反例自证：旧形状（disconnect + 整批 observe）跑同一串位移', () => {
  it('同两行窗口位移下，旧形状 disconnect=2、observe=4；新口径要求 0 和 1', () => {
    // 旧实现等价体：每次窗口位移都先断再整批 observe。
    const old = new LedgerIO((() => undefined) as unknown as IntersectionObserverCallback)
    const shiftOld = (cells: Element[]): void => {
      old.disconnect()
      for (const el of cells) old.observe(el)
    }
    const cellA = document.createElement('div')
    const cellB = document.createElement('div')
    const cellC = document.createElement('div')
    shiftOld([cellA, cellB])
    shiftOld([cellB, cellC])
    expect(old.disconnectCount, '前提：旧形状确实每次都 disconnect').toBe(2)
    expect(old.observeLog, '前提：旧形状每次都是全量 observe').toHaveLength(4)
    // 而差量口径下的同一串位移是：disconnect 0 次、observe 3 次（第一次 2 个 + 第二次新增 1 个）
    const fresh = new LedgerIO((() => undefined) as unknown as IntersectionObserverCallback)
    let tracked: Element[] = []
    const shiftNew = (cells: Element[]): void => {
      for (const el of tracked) if (!cells.includes(el)) fresh.unobserve(el)
      for (const el of cells) if (!tracked.includes(el)) fresh.observe(el)
      tracked = cells
    }
    shiftNew([cellA, cellB])
    shiftNew([cellB, cellC])
    expect(fresh.disconnectCount).toBe(0)
    expect(fresh.observeLog).toHaveLength(3)
    // 这就证明上面那几条正判据（disconnect===0 / observe===新增数）不是恒真的。
    expect(old.disconnectCount).not.toBe(fresh.disconnectCount)
    expect(old.observeLog.length).not.toBe(fresh.observeLog.length)
  })
})
