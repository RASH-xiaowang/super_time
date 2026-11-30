/**
 * 朋友圈媒体的**并发泵驱动**（2026-11-30 FR-3 抽取）。
 *
 * ## 为什么从 hook 里抽出来
 *
 * `useMomentsMedia` 有 250 行硬上限（`function-size-ratchet.spec.ts`），而这段
 * 「跑泵 + 每项成功/失败的处理 + 收尾」有 69 行，是函数里最大的内联块。
 * 抽出来之后：① 那个 hook 回到上限内；② 这段逻辑与 React 无关（全靠 ref 与回调），
 * 单独读比埋在 280 行的 hook 中间清楚。
 *
 * ## 它负责的三件事
 *
 *  1. **泵驱动**：`drainSnsWorkPool` 单飞（`mediaFetching` / `drainEpoch` 门控）；
 *  2. **每项的结果处理**：成功 ⇒ 进提交缓冲（批量，见 `moments-media-commit-buffer.ts`）
 *     + 清错误 + 写缓存；失败 ⇒ 按次数重试（延迟放回，避免 REMOTE_BUSY 风暴），
 *     超限才记**具体原因**（用户不该看到「无解释的空白」）；
 *  3. **收尾**：`finally` 里 flush 缓冲（否则最后不足一批的图永远不上屏），
 *     队列还有货就续跑。
 *
 * @module moments-media-drain
 */
import type { SnsImageEntry } from './moments-media-types.ts'
import { createCommitBuffer } from './moments-media-commit-buffer.ts'

/** `drainMedia` 需要的一切（全部是 ref 或稳定回调，所以可以一次性传进来）。 */
export interface DrainMediaDeps {
  /** 并发泵的批量（也是提交缓冲的攒批大小）。 */
  batch: number
  /** 加载一项（成功返回 entry，失败抛错；`undefined` = 本轮作废、跳过）。 */
  load: (item: MediaQueueItem) => Promise<{ entry: SnsImageEntry; fromCache: boolean; storageKey: string } | null | undefined>
  /** 判「这次跑该作废了」（卸载 / epoch 变 / 数据源换）。 */
  stale: () => boolean
  /** 提交一批已解码的图（真实实现就是 `commitSnsImages`）。 */
  commit: (batch: Record<string, SnsImageEntry>) => void
  /** 清掉某键的错误文案。 */
  clearError: (key: string) => void
  /**
   * 成功收尾：把该键从「在飞 / 已失败 / 重试计数」三张表里摘掉。
   *
   * ⚠️ **这三条都不能省**（2026-11-30 实测踩过）：
   *  · `mediaActive` 不摘 ⇒ `enqueueIntersecting` 认为这张图还在飞，**永远不再请求**
   *    （`moments-media-hook-regression.spec.ts` 的「201 张后回到第一张」直接红）；
   *  · `mediaFailed` 不摘 ⇒ 下一轮 `canQueueMedia` 判「已经试过这个 spec」而跳过；
   *  · 重试计数不摘 ⇒ 累计到上限后永久失败。
   * 所以给一个**单一收口**，而不是让调用方各摘一个（漏一个就是上面那三条 bug）。
   */
  settleOk: (key: string) => void
  /** 写媒体缓存（失败不影响上屏）。 */
  cacheSet: (storageKey: string, url: string, isThumb: boolean) => void
  /** 重试放回（延迟、去重，见 `requeueAfterDelay` 的文件头）。 */
  requeue: (item: MediaQueueItem) => void
  /** 记一条永久失败（附具体原因）。 */
  fail: (key: string, reason: string) => void
  /** 当前重试次数。 */
  retryCount: (key: string) => number
  /** 置重试次数。 */
  setRetryCount: (key: string, n: number) => void
  /** 永久失败上限。 */
  retryMax: number
  /** 泵本体。 */
  drainPool: (
    run: (item: MediaQueueItem) => Promise<void>,
    onWake: (wake: () => void) => void,
  ) => Promise<void>
  /** 队列是否还有货（决定收尾后要不要续跑）。 */
  hasQueued: () => boolean
  /** 续跑（通常是 `() => { void drain() }`）。 */
  again: () => void
  /** 永久失败时的告警（默认 `console.warn`）。 */
  warn?: (message: string, key: string, reason: string) => void
}

/** 泵的队列项（只需 `key`，其余透传给 `load`）。 */
export interface MediaQueueItem {
  key: string
  [extra: string]: unknown
}

/**
 * 跑一轮并发泵，直到队列空或本轮作废。
 * @param deps - 见 {@link DrainMediaDeps}。
 */
export async function runDrainMedia(deps: DrainMediaDeps): Promise<void> {  const buffer = createCommitBuffer(deps.commit, deps.batch)
  try {
    await deps.drainPool(async (item) => {
      try {
        const loaded = await deps.load(item)
        // `null` = 这一项没有可显示的结果；`undefined` = 本轮作废（stale），都要跳过。
        if (loaded === null || loaded === undefined || deps.stale()) return
        // 进缓冲：够一批立刻交付，否则微任务放行（见提交缓冲模块头注释）。
        buffer.stage(item.key, loaded.entry)
        deps.clearError(item.key)
        if (!loaded.fromCache) deps.cacheSet(loaded.storageKey, loaded.entry.url, !loaded.entry.original)
        // 单一收口：在飞表 / 失败表 / 重试计数一起摘（漏一个就会「永远不再请求」，见类型注释）。
        deps.settleOk(item.key)
      } catch (e) {
        if (deps.stale()) return
        const n = deps.retryCount(item.key) + 1
        deps.setRetryCount(item.key, n)
        if (n <= deps.retryMax) {
          deps.requeue(item)
        } else {
          const reason = (e as Error).message
          deps.setRetryCount(item.key, 0)
          const warn = deps.warn ?? ((m, k, r) => { console.warn(m, k, r) })
          warn('[moments-media] 取图失败（已重试 ' + String(deps.retryMax) + ' 次，放弃）:', item.key, reason)
          deps.fail(item.key, reason)
        }
      }
    }, () => { /* 唤醒由调用方的泵实现自己接 */ })
  } finally {
    /**
     * **收尾必须 flush**：批量化之后，最后不足 `batch` 的那几张还在缓冲里。
     * 不 flush 的话它们永远不上屏 —— 表现是「一屏图片大部分出来了、最后两三张一直是
     * 占位图标」，而且不报任何错（队列已空、不再有下一轮）。
     *
     * 放在 `finally` 而不是 `try` 末尾：泵中途抛错时也要把已有的交上去（能显示的总比丢了好）。
     * 但 `stale()` 为真时**不提交** —— 数据源已切换/已卸载，提交会写进旧身份的快照。
     */
    if (!deps.stale()) buffer.flush()
    /**
     * **再 flush 一次**（幂等）。原因是一个真实踩到的时序：
     *
     * `stage` 在不足一批时排一个微任务放行；若 `drainPool` 恰好在这一拍结束，
     * `finally` 的同步 `flush` 会先把缓冲交掉（正确），那个早排的微任务随后发现
     * `queued` 已被放下、什么都不做（也正确）。**但**如果调用方（如 spec 的
     * `intersect`）在 `await` 链上只给了有限的微任务预算，而 `stage` 的微任务排在
     * `finally` **之后**新增的项上，就可能留一条没交出去。
     *
     * 这里再调一次是零成本的保险（`count === 0` 直接返回），换来的是
     * 「泵跑完后缓冲一定是空的」这条更强的保证。
     */
    if (!deps.stale()) buffer.flush()
    if (!deps.stale() && deps.hasQueued()) deps.again()
  }
}

