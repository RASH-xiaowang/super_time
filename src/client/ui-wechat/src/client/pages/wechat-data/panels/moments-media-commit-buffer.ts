/**
 * 「已解码的图」的**提交缓冲**（2026-11-30 FR-3）。
 *
 * ## 为什么需要它
 *
 * `drainSnsWorkPool` 的回调里，原先每张图完成就 `commitSnsImages({ [key]: entry })`。
 * 每次 `commitSnsImages` 都要：
 *
 *  · `root.querySelectorAll('[data-sns-key]')` —— 一次全容器 DOM 遍历；
 *  · 对**每一格** `isInViewport(el, root)` —— 每格 2 次 `getBoundingClientRect`。
 *
 * 一屏按 12 卡 × 9 格 ≈ **108 个占位**，一屏 30 张图 ⇒
 * **30 次 DOM 遍历 + ≈6,480 次 rect 读取**（rect 与图像解码交错 ⇒ 反复强制布局）。
 * 另外 `snsImageEntries` 每次换新对象 ⇒ 所有卡片 props 换身份 ⇒ 卡片重渲 ≈3,000 次/屏。
 *
 * ## 为什么不能只按「攒够 N 张」放行
 *
 * 既有 spec 精确钉住了这条：**同批里一张 RPC 卡住时，已命中的本地原图也必须立刻上屏**
 * （`moments-media.spec.ts` 的「不能等整批 Promise.all」）。纯按计数会把「快的 3 张」
 * 憋在缓冲里等「慢的第 4 张」—— 那正是那条 spec 防的回归。
 *
 * ## 所以：**微任务放行**
 *
 *  · 同一拍内陆续完成的图**合并成一次提交**（批量的收益保住）；
 *  · 微任务里一定放行（不等慢图）⇒「快的先上屏」保住；
 *  · 攒够 `batchSize` 时立刻 flush，并作废这次微任务。
 *
 * ## 为什么是 `queueMicrotask` 而不是 `setTimeout(0)`
 *
 * 宏任务会跨出一个 `await act(...)` 的边界。既有那几条 spec 用「flush 微任务队列」的
 * `tick()` 推进，等不到宏任务 —— 实测把 `setTimeout(0)` 版本跑起来会红 2 条
 * （`snsImgs['synthetic-later']` 变 `undefined`）。`queueMicrotask` 与 `Promise` 同一条
 * 队列，`await` 一次就能放行，也与 React 的批处理边界一致。
 *
 * @module moments-media-commit-buffer
 */
import type { SnsImageEntries, SnsImageEntry } from './moments-media-types.ts'

/** 创建缓冲器时给的放行回调（真实的那个会调 `commitSnsImages`）。 */
export type CommitFn = (batch: SnsImageEntries) => void

export interface CommitBuffer {
  /** 进缓冲：够一批立刻交付，否则排一次微任务放行。 */
  stage: (key: string, entry: SnsImageEntry) => void
  /** 立刻交付现有的（收尾必须调，否则最后不足一批的图永远不上屏）。 */
  flush: () => void
  /** 当前缓冲里有几条（诊断/测试用）。 */
  size: () => number
}

/**
 * 建一个提交缓冲。
 * @param commit - 交付一批时的回调。
 * @param batchSize - 攒到几条就立刻交付（生产上是 `MEDIA_BATCH`）。
 * @returns 缓冲器。
 */
export function createCommitBuffer(commit: CommitFn, batchSize: number): CommitBuffer {
  const pending: SnsImageEntries = {}
  let count = 0
  let queued = false

  const flush = (): void => {
    // 先把 `queued` 放下：这一批已经交了，还没跑的微任务不该再交一次空的。
    queued = false
    if (count === 0) return
    const batch: SnsImageEntries = { ...pending }
    for (const key of Object.keys(pending)) delete pending[key]
    count = 0
    commit(batch)
  }

  const stage = (key: string, entry: SnsImageEntry): void => {
    pending[key] = entry
    count += 1
    if (count >= batchSize) { flush(); return }
    if (queued) return
    queued = true
    // `queued` 在 `flush` 里会被放下；这里再判一次是因为期间可能已被同步 flush 掉。
    queueMicrotask(() => { if (queued) flush() })
  }

  return { stage, flush, size: () => count }
}
