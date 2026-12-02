/**
 * SNS 媒体池的**无框架**部分：并发排空泵与在途请求合并。
 *
 * 为什么放在 `src/client` 这一层而不是面板文件里：
 * 这两个函数只做并发调度，不碰 React / DOM / 本机数据，所以**可以被 Node 里的基准直接测**。
 * 但"可以被测"不等于"后端可以 import 它" —— `layer-direction.spec.ts` 明令禁止
 * 后端/宿主指进 `src/client`。那份性能基准（`src/backend/wechat-data/tests/
 * sns-image-performance.spec.ts`）原先正是这么干的，2026-11-29 改成由**前端这一层**
 * 自己带一份等价的行为用例（`moments-media-scheduler.spec.ts`），基准只测后端那半边。
 *
 * 结论：实现留在这里（前端专用），跨层的那条边不建立。
 *
 * @module moments-media-scheduler
 */

/** SNS-only pool: keep a wake handle while work runs, never exceed the existing slot cap. */
export async function drainSnsWorkPool<T>(
  queue: T[], limit: number, cancelled: () => boolean, work: (item: T) => Promise<void>,
  registerWake?: (wake: (() => void) | undefined) => void,
): Promise<void> {
  const slots = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1
  return new Promise<void>((resolve, reject) => {
    let active = 0, settled = false
    const finish = (failed = false, error?: unknown): void => {
      if (settled) return
      settled = true
      registerWake?.(undefined)
      if (failed) reject(error); else resolve()
    }
    const pump = (): void => {
      if (settled) return
      while (active < slots && queue.length > 0 && !cancelled()) {
        const item = queue.shift() as T
        active++
        const run = async (): Promise<void> => { await work(item) }
        void run().then(() => { active--; pump() }, (error: unknown) => { active--; finish(true, error) })
      }
      if (active === 0) finish()
    }
    registerWake?.(pump)
    pump()
  })
}

/** Only coalesce live, exactly equivalent SNS requests. No result cache, no cancellation ownership. */
export function createSnsRequestJoiner<O, R>(request: (options: O) => Promise<R>, generation: () => unknown = () => undefined): (options: O) => Promise<R> {
  const inflight = new Map<string, Promise<R>>()
  return (options) => {
    // Request objects are constructed in one field order by buildSnsImageRequestOptions.
    // Include all quality/offline metadata, not just md5; scope is this mounted hook, never global.
    const key = JSON.stringify([generation(), options])
    const pending = inflight.get(key)
    if (pending) return pending
    const task = Promise.resolve().then(() => request(options)).finally(() => {
      if (inflight.get(key) === task) inflight.delete(key)
    })
    inflight.set(key, task)
    return task
  }
}
