/**
 * 朋友圈媒体的待办队列：入队、预取、延迟重试与重活串行车道
 * （原 `moments-media.ts` 的第 448–604、695–735 行）。
 *
 * 这里的每个函数都只操作**调用方传进来的** ref / Set / Map，自己不持有状态 ——
 * 于是队列语义可以脱离 React 直接测（见 `moments-media.spec.ts` 的入队用例）。
 *
 * @module moments-media-queue
 */
import type { MomentRow } from './moments-rows.ts'
import { imgKey } from './moments-support.tsx'
import { MEDIA_RETRY_DELAY_MS, MOMENTS_MEDIA_QUEUE_MAX, MOMENTS_PREFETCH_AHEAD } from './moments-media-limits.ts'
import type { MediaKeySpec } from './moments-media-types.ts'
import { momentGridImages, momentImageSpec, nonEmpty } from './moments-media-spec.ts'

/**
 * 观察集合的**差量**同步：只 `observe` 新增元素、只 `unobserve` 移除元素（FR-5）。
 *
 * 现象（2026-11-30 修）：虚拟化之后 `renderKey`（窗口首末下标）**每移动一行就换值**，
 * 那个 effect 里「先 `disconnect()` 再对全部格子 `observe()`」于是把整屏重挂了一遍 ——
 * 滚过一屏 6–8 次窗口变化 ⇒ 700–900 次 `observe()`。而 IO 对**每个新观察元素**都会立刻补
 * 一次初始相交回调，回调里又逐格 `isInViewport`（每格 2 次 `getBoundingClientRect`）⇒
 * 每滚一行都在整屏量矩形。`disconnect()` 还会把 portal 出去的详情浮层格子一起丢掉
 * （它们不在滚动容器里，只能靠 `sweepSnsKeys` 补回来，而下一次窗口位移又会丢一次）。
 *
 * 差量同步没有这个问题：观察器一直活着，已经观察过的格子不会被重新观察，
 * 因此也不会被 IO 重新“发现”一次。
 *
 * @param ob - 观察器。
 * @param tracked - 本挂载实例**当前已观察**的元素集合（就地更新）。
 * @param cells - 这一轮 DOM 里应该被观察的元素。
 * @returns 实际新增/移除的条数（便于判据与打点）。
 */
export function syncObservedSnsKeys(
  ob: IntersectionObserver,
  tracked: Set<Element>,
  cells: Iterable<Element>,
): { added: number; removed: number } {
  const next = new Set(cells)
  let removed = 0
  // 先移除：已卸载的格子留在观察器里没有意义（它们永远不会再相交），而且是纯内存占用。
  for (const el of Array.from(tracked)) {
    if (next.has(el)) continue
    tracked.delete(el)
    ob.unobserve(el)
    removed += 1
  }
  let added = 0
  for (const el of next) {
    if (tracked.has(el)) continue
    tracked.add(el)
    ob.observe(el)
    added += 1
  }
  return { added, removed }
}

/**
 * 补观察所有还没被观察过的 `[data-sns-key]` 格子（已在 `tracked` 里的跳过，不重复观察）。
 *
 * 现象（2026-10-08 修）：往下滚动时**新出现的朋友圈图片一直不出来**（旧的一屏正常）。
 * 原因：建 IO 的那个 effect 从未 `.observe()` 任何元素 —— 只有挂载那一刻已在 DOM 里的占位格
 * 会被观察，滚动进来（列表变长 / 虚拟化重建）的格子永远不入队、也就永远不解码。
 *
 * ⚠️ 查询范围是 `document` 而不是滚动容器（2026-10-09 改）：**详情浮层与灯箱都 portal 到
 * `document.body`**（见 `moments-portals.tsx` 的两处 `createPortal`），只扫容器就永远扫不到
 * 浮层里的评论图格子，于是没人触发取图、恒显示 [图]。交集判定仍然交给 IO（它的 `root` 仍是
 * 滚动容器），所以扩大查询范围不会把屏外的格子拉去取图；而 `data-sns-key` 只有朋友圈在用
 * （全仓仅 `moments-card.tsx` / `moments-portals.tsx`），不会误伤别的面板。
 *
 * 2026-11-30（FR-5）：内部改成 {@link syncObservedSnsKeys} 的差量，第二参从「已取过的键」
 * 换成「已观察的元素」。后者才是观察器真正需要的去重依据 —— 一个键可能对应多个格子
 * （列表里的缩略格 + 浮层里的大图格），按键去重会漏掉后出现的那个。
 *
 * 调用点还要带 `detailKey` 依赖：浮层里的格子只在**打开浮层那一刻**才进 DOM，而列表本身
 * （`moments`）并没有变 ⇒ 只依赖 `moments` 的那次补观察扫不到它们。
 *
 * 独立成函数而不是内联在 hook 里：hook 紧贴 `function-size-ratchet` 的 250 行线，
 * 而这段的说明比代码本身长得多。
 * @param ob - 观察器。
 * @param tracked - 当前已观察的元素集合（就地更新）。
 * @returns 实际新增/移除的条数。
 */
export function sweepSnsKeys(
  ob: IntersectionObserver,
  tracked: Set<Element>,
): { added: number; removed: number } {
  const cells = Array.from(document.querySelectorAll<HTMLElement>('[data-sns-key]'))
    .filter((el) => (el.dataset.snsKey ?? '') !== '')
  return syncObservedSnsKeys(ob, tracked, cells)
}

/**
 * 这个格子此刻是否**真的在视口里**（而不是只在 IO 的预取边距内）。
 *
 * 为什么要区分：IO 的 `rootMargin` 是**预取**边距（提前解码，滚到时已经好了），
 * 但后端重活车道只有「1 个在跑 + 4 个排队」（见 {@link MEDIA_BATCH}），
 * 所以**队列顺序就是用户等待顺序**。若把预取区的格子与视口内的格子一视同仁地 FIFO 排队，
 * 用户正看着的那几张会排在「下一屏还没滚到的」后面 —— 表现为「滚到哪儿哪儿都在转圈」。
 *
 * 判据用 `getBoundingClientRect()` 与滚动容器的矩形相交，而不是 `entry.intersectionRatio`：
 * IO 的 ratio 是相对**加了 rootMargin 的扩展矩形**算的，在预取区里也是 1，区分不出来。
 * @param el - 媒体占位格。
 * @param root - 滚动容器（`null` 时退回视口）。
 * @returns 与容器矩形相交则为 true。
 */
export function isInViewport(el: HTMLElement, root: HTMLElement | null): boolean {
  const r = el.getBoundingClientRect()
  const box = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight }
  return r.bottom > box.top && r.top < box.bottom
}

/**
 * 把一批刚相交的媒体格子按「视口内 / 预取区」分派进队列。
 *
 * 视口内的**插队到队首**，预取区的追加到队尾。理由见 {@link isInViewport}。
 *
 * 同一批 entries 里先收集再入队：IO 一次回调可能带多个格子，逐个 `unshift` 会把
 * 顺序**倒过来**（后 unshift 的排更前），而 DOM 顺序才是用户从上往下看的顺序。
 *
 * 独立成函数而不是内联在 hook 里：hook 紧贴 `function-size-ratchet` 的 250 行线。
 * @param entries - IO 回调给的相交项。
 * @param specOf - 按 key 查媒体请求描述。
 * @param active - 已在队列、请求中或等待重试的键（本函数会就地累加）。
 * @param fetched - 已登记的键（本函数会就地累加）。
 * @param queue - 待办队列（本函数会就地插入）。
 * @param root - 滚动容器。
 * @returns 是否真的入队了（调用方据此决定要不要触发 drain）。
 */
/** Keep the queue's display key distinct from the image encryption-key alias. */
export function queueMediaSpec(key: string, spec: MediaKeySpec): { key: string } & MediaKeySpec {
  const { key: alias, ...rest } = spec
  const seed = nonEmpty(spec.seed) ?? nonEmpty(alias)
  return { ...rest, ...(seed ? { seed } : {}), key }
}
export function gridSource(item: { key: string } & MediaKeySpec): MediaKeySpec {
  const { key: _queueKey, ...source } = item
  return source
}

export function enqueueIntersecting(
  entries: readonly IntersectionObserverEntry[],
  specOf: Map<string, MediaKeySpec>,
  fetched: Set<string>,
  active: Set<string>,
  queue: React.MutableRefObject<Array<{ key: string } & MediaKeySpec>>,
  root: HTMLElement | null,
  canRestore?: (key: string) => boolean,
): boolean {
  const urgent: Array<{ key: string } & MediaKeySpec> = []
  const lazy: Array<{ key: string } & MediaKeySpec> = []
  for (const e of entries) {
    if (!e.isIntersecting) continue
    const el = e.target as HTMLElement
    const key = el.dataset.snsKey || ''
    if (!key || active.has(key) || (canRestore ? !canRestore(key) : fetched.has(key))) continue
    const spec = specOf.get(key)
    if (!spec) continue
    active.add(key)
    fetched.add(key)
    ;(isInViewport(el, root) ? urgent : lazy).push(queueMediaSpec(key, spec))
  }
  if (urgent.length === 0 && lazy.length === 0) return false
  // `unshift(...urgent)` 保持 urgent 内部顺序（DOM 顺序 = 用户从上往下看的顺序）。
  if (urgent.length > 0) queue.current.unshift(...urgent)
  if (lazy.length > 0) queue.current.push(...lazy)
  // 队列与 spec 表保持同一上界。被挤掉的是最远的预取项：撤回去重标记，
  // 下次滚到它时还会重新入队，而不是永久记为「已取过」。
  if (queue.current.length > MOMENTS_MEDIA_QUEUE_MAX) {
    for (const dropped of queue.current.splice(MOMENTS_MEDIA_QUEUE_MAX)) {
      active.delete(dropped.key)
      fetched.delete(dropped.key)
    }
  }
  return true
}

/**
 * 把虚拟窗口**下方**若干条动态的图片放进预取队列。
 *
 * 不插到队首：用户正在看的格子仍由 {@link enqueueIntersecting} 插队。
 * 已经在队列、请求中或缓存里的键跳过，避免和观察器各打一遍后端。
 * @param rows - 摊平后的时间线行。
 * @param windowEnd - 当前虚拟窗口最后一行的下标；还没有窗口时传 -1，从列表开头预取。
 * @returns 是否新入队。
 */
export function enqueueMomentsAhead(
  rows: readonly MomentRow[],
  windowEnd: number,
  specOf: Map<string, MediaKeySpec>,
  fetched: Set<string>,
  active: Set<string>,
  queue: React.MutableRefObject<Array<{ key: string } & MediaKeySpec>>,
  canRestore?: (key: string) => boolean,
): boolean {
  const start = windowEnd < 0 ? 0 : windowEnd + 1
  const lazy: Array<{ key: string } & MediaKeySpec> = []
  let posts = 0
  for (let i = start; i < rows.length && posts < MOMENTS_PREFETCH_AHEAD; i += 1) {
    const row = rows[i]
    if (!row || row.kind !== 'moment') continue
    posts += 1
    for (const im of momentGridImages(row.m)) {
      const key = imgKey(im)
      const spec = momentImageSpec(im)
      if (!key || !spec || active.has(key)) continue
      if (canRestore ? !canRestore(key) : fetched.has(key)) continue
      specOf.set(key, spec)
      active.add(key)
      fetched.add(key)
      lazy.push(queueMediaSpec(key, spec))
    }
  }
  if (lazy.length === 0) return false
  queue.current.push(...lazy)
  if (queue.current.length > MOMENTS_MEDIA_QUEUE_MAX) {
    for (const dropped of queue.current.splice(MOMENTS_MEDIA_QUEUE_MAX)) {
      active.delete(dropped.key)
      fetched.delete(dropped.key)
    }
  }
  return true
}

/**
 * 取图失败后**延迟**放回队列，而不是立即 `push`。
 *
 * ## 为什么必须延迟（2026-10-16 真机实测）
 *
 * 立即放回是忙等：`drainMedia` 的 `while` 循环会马上把这一条连同下一批一起再发，
 * 而后端重活车道只有「1 个在跑 + 4 个排队」（`src/backend/http-queue.js` 的
 * `HEAVY_QUEUE_MAX = 4`；`getSnsImageDataUrl` 在 `remote-policy.js` 的 `HEAVY_CALL_LEDGER` 里）。
 * 于是失败 → 立即重发 → 再失败，形成 `REMOTE_BUSY` 风暴：日志被
 * `重任务排队已满（已有 1 个在跑、4 个在排队）` 刷屏，严重时渲染进程崩溃
 * （`[render-process-gone] {"reason":"crashed"}`）。
 *
 * `MEDIA_RETRY_DELAY_MS` 这个常量此前**定义了却从未使用**（注释写着"间隔 1.5s，不忙等"，
 * 实现却是立即放回）—— 这里把它接上：等 1.5s 让后端队列排空，再放回并重新触发 drain。
 *
 * 独立成函数而不是内联在 hook 里：hook 紧贴 `function-size-ratchet` 的 250 行线。
 *
 * @param it - 失败的那条媒体请求。
 * @param queue - 待办队列（放回它）。
 * @param active - 正在排队、请求中或等待重试的键。
 * @param fetched - 已登记的媒体键。
 * @param unmounted - 组件是否已卸载（卸载后早退，避免后台自激）。
 * @param timers - 延迟 timer 集合。
 * @param drain - 重新触发排空的回调。
 */
export function requeueAfterDelay(
  it: { key: string } & MediaKeySpec,
  queue: React.MutableRefObject<Array<{ key: string } & MediaKeySpec>>,
  active: Set<string>,
  fetched: Set<string>,
  unmounted: React.MutableRefObject<boolean>,
  timers: React.MutableRefObject<Set<number>>,
  drain: () => void,
): void {
  const timer = window.setTimeout(() => {
    timers.current.delete(timer)
    if (unmounted.current) return
    if (queue.current.length >= MOMENTS_MEDIA_QUEUE_MAX) {
      // 单次定时器策略：淘汰队尾预取项后立即让重试项入队，不递归续期制造 timer 峰值。
      const dropped = queue.current.pop()
      if (dropped && dropped.key !== it.key) {
        active.delete(dropped.key)
        fetched.delete(dropped.key)
      }
    }
    // 重试优先于新到的预取项，避免刚回到队列又被尾部截断。
    queue.current.unshift(it)
    drain()
  }, MEDIA_RETRY_DELAY_MS)
  timers.current.add(timer)
}

/**
 * 重活 RPC 的串行车道（2026-10-19 修 REMOTE_BUSY）。
 *
 * 后端 `http-queue.js` 的重活车道只有 1 个运行位 + 4 个排队位；朋友圈一屏多张图同时
 * 请求时，缺 CDN 三件套的那些会落进重活车道，排队一满就 `REMOTE_BUSY`（真机日志
 * 「重任务排队已满（已有 1 个在跑、4 个在排队）」）。这里把可能走重活车道的请求串成
 * 一条链：一次只有 1 个在飞，其余在本地排队，不再把后端队列塞满。
 *
 * 注意：串行的是 RPC，不是渲染 —— 已经命中的 IndexedDB 原图不会进这条链。
 * @param cancelled - 执行前读取的取消标记。
 * @returns 串行执行器。
 */
export function createCancellableHeavyRpcLane(
  cancelled: () => boolean,
): <T>(task: () => Promise<T>) => Promise<T> {
  let chain: Promise<void> = Promise.resolve()
  return <T,>(task: () => Promise<T>): Promise<T> => {
    const invoke = (): Promise<T> => {
      if (cancelled()) return Promise.reject(new Error('朋友圈媒体请求已取消'))
      return task()
    }
    const run = chain.then(invoke, invoke)
    chain = run.then(() => undefined, () => undefined)
    return run
  }
}

/**
 * 这条媒体 RPC 会不会进后端**重活**车道（决定是否要串行）。
 *
 * 判据必须与后端一致（2026-11-19 修）：`call-priority.js#downgradeHeavyByArgs` 只按
 * **网络状态**分档（在线 ⇒ NORMAL 车道并发 2 / 队列 32，无网 ⇒ HEAVY 只有 1 个运行位），
 * 不看 CDN 三件套。旧判据在「在线但缺 url/token/seed」时也串行，比后端严格一档，
 * 一屏 30 张图被拉成 30 × 1.2s。现在只按无网串行；前端一批最多 4 个，不会 `REMOTE_BUSY`。
 * @param _item - 媒体请求（保留入参：后端若改成按类型分档，这里要跟着分）。
 * @param offline - 当前是否无网。
 * @returns true = 需要走串行车道。
 */
export function needsHeavyRpcLane(_item: MediaKeySpec, offline: boolean): boolean {
  return offline
}
