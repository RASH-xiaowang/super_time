/**
 * 快照发布的**按目标串行锁**（进程内，不需要文件锁）。
 *
 * ## 为什么需要
 *
 * 同一份快照有两个写者：实时同步的 tick 与「修复/立即解密」RPC。两者都在同一进程里，
 * 都可能在同一时刻对同一个 target 调 `atomicReplace` —— 旧实现的语义是「最后写入者赢」：
 * 同步先解出来的旧一代快照，可能压在修复刚发布的新一代之上，界面短暂回退，下一拍才补回来。
 *
 * ## 边界
 *
 * 只串行化**发布**这一段（毫秒级 + 读取者占用时的重试），不串行化解密：
 *   · 同步 tick 里最多等 {@link PUBLISH_LOCK_WAIT_MS}；等不到就抛错走既有退避，
 *     不会无限期拖住整拍推送；
 *   · 修复是用户显式动作，等一会儿没问题。
 *
 * 微信源库完全不在这个锁的范围内 —— 它只保护我们自己的解密产物目录。
 *
 * @module query/snapshot-publish-lock
 */

import { resolve } from 'node:path'

function targetKey(target: string): string {
  const absolute = resolve(target)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** 等另一个写者发布的最长时间；超时按「本轮失败」返回，交给调用方的退避。 */
export const PUBLISH_LOCK_WAIT_MS = 3_000

type PublishQueue = Set<() => void>

/** 目标有持有者时保留队列（即使为空）；Set 的插入顺序就是等待者的 FIFO 顺序。 */
const queues = new Map<string, PublishQueue>()

// Readers run in other isolates now. Invalidate overlapping replies at the
// actual publication, not at the later UI event that coalesces a whole sync tick.
let publishEpoch = 0
let activePublications = 0
const quiescentWaiters = new Set<() => void>()
const publishingTargets = new Set<string>()
const scanFences = new Map<string, Set<Int32Array>>()

/** Let a long read of this exact file release its SQLite handle before replace retries. */
export function cancelScanOnPublish(target: string, flag: Int32Array): () => void {
  const key = targetKey(target)
  if (publishingTargets.has(key)) {
    Atomics.store(flag, 0, 1)
    return () => {}
  }
  let scans = scanFences.get(key)
  if (!scans) scanFences.set(key, scans = new Set())
  scans.add(flag)
  return () => {
    scans.delete(flag)
    if (scans.size === 0 && scanFences.get(key) === scans) scanFences.delete(key)
  }
}

export function capturePublishFence(): () => boolean {
  const epoch = publishEpoch
  const startedStable = activePublications === 0
  return () => startedStable && activePublications === 0 && publishEpoch === epoch
}

/** Wait briefly for a stable dispatch point. Never hold the publisher's lock. */
export function waitForPublishFence(waitMs = 300): Promise<boolean> {
  if (activePublications === 0) return Promise.resolve(true)
  return new Promise(resolve => {
    const settled = () => { clearTimeout(timer); resolve(true) }
    const timer = setTimeout(() => { quiescentWaiters.delete(settled); resolve(false) }, waitMs)
    quiescentWaiters.add(settled)
  })
}

/** Wrap only the actual snapshot/sidecar replacement, not preparation or lock wait. */
export async function withPublishFence<T>(target: string, publish: () => Promise<T>): Promise<T> {
  const key = targetKey(target)
  publishEpoch++
  activePublications++
  publishingTargets.add(key)
  for (const flag of scanFences.get(key) ?? []) Atomics.store(flag, 0, 1)
  try { return await publish() } finally {
    publishingTargets.delete(key)
    activePublications--
    if (activePublications === 0) {
      for (const settle of quiescentWaiters) settle()
      quiescentWaiters.clear()
    }
  }
}

function acquire(key: string, waitMs: number): Promise<PublishQueue> {
  const queue = queues.get(key)
  if (queue === undefined) {
    const empty: PublishQueue = new Set()
    queues.set(key, empty)
    return Promise.resolve(empty)
  }

  return new Promise((resolve, reject) => {
    const grant = (): void => {
      clearTimeout(timer)
      resolve(queue)
    }
    const timer = setTimeout(() => {
      // 超时只撤销自己的等待，不释放持有者的锁。
      queue.delete(grant)
      reject(new Error('快照发布等待超时（另一写者仍在发布）'))
    }, waitMs)
    queue.add(grant)
  })
}

/**
 * 在目标的发布锁内执行 `fn`。
 * @param key - 目标快照路径（同一路径的发布串行）。
 * @param fn - 真正的发布动作（`atomicReplace` 的主体）。
 * @param waitMs - 最长等待时间（默认 {@link PUBLISH_LOCK_WAIT_MS}；测试用它缩短等待）。
 * @returns `fn` 的返回值。
 * @throws 等待超过 `waitMs`（另一写者仍占着），或 `fn` 自身抛错。
 */
export async function withPublishLock<T>(key: string, fn: () => Promise<T>, waitMs = PUBLISH_LOCK_WAIT_MS): Promise<T> {
  const canonical = targetKey(key)
  const queue = await acquire(canonical, waitMs)
  try {
    return await fn()
  } finally {
    const next = queue.values().next()
    if (next.done) {
      queues.delete(canonical)
    } else {
      // 直接移交，保留目标的队列以防新来的发布插队。
      queue.delete(next.value)
      next.value()
    }
  }
}
