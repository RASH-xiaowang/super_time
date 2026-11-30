/**
 * 基准用的**有界并发泵**（副本，不是线上实现）。
 *
 * 为什么这里是副本而不是 import 线上那份：
 * 线上实现住在 `src/client/.../panels/moments-media-scheduler.ts`，而后端/宿主
 * **不许** import 前端源码（`src/backend/tests/layer-direction.spec.ts` 的硬判据）。
 * 这份基准要量的是「有界并发 vs 无界并发」的差别，不是「线上那份泵对不对」——
 * 泵的正确性由前端那一层的 `moments-media-scheduler.spec.ts` 负责。
 *
 * ⚠️ 改线上实现时**不需要**同步这里；只有当初级并发模型的假设变了（例如要换成
 * 优先级队列），这份基准的对照才有意义去跟着改。
 *
 * @module tests/sns-work-pool.bench
 */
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
