/** Keep snapshot ownership in the gateway; only registered read kernels go to workers. */
import { statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { BoundedWorkerPool, StaleWorkerJob, bundledWorkerFile } from './offthread-pool.ts'
import { closeScanWorkers, scanWorkerStats } from './keys/offthread-scan.ts'
import { cancelScanOnPublish, capturePublishFence, waitForPublishFence } from './query/snapshot-publish-lock.ts'
import { executeRead, READ_LANES, type ReadJobName } from './offthread-reads.ts'
import { dataGenerationSig, dataResetSig } from './query/meta.ts'
import type { WordCloudShardJob, WordCloudShardResult } from './query/wordcloud-shard.ts'

type Lane = 'interactive' | 'analysis' | 'compute'

const READ_ENTRY = 'offthread-read-worker.js'
const config = {
  interactive: { entry: READ_ENTRY, size: 1, maxQueued: 8, queueTimeoutMs: 8_000, runTimeoutMs: 30_000 },
  analysis: { entry: READ_ENTRY, size: 1, maxQueued: 4, queueTimeoutMs: 12_000, runTimeoutMs: 40_000 },
  compute: { entry: 'offthread-compute-worker.js', size: 2, maxQueued: 2, queueTimeoutMs: 6_000, runTimeoutMs: 18_000 },
} as const

const pools = new Map<Lane, BoundedWorkerPool>()
let closing: Promise<void> | undefined
const fallback: Record<Lane, number> = { interactive: 0, analysis: 0, compute: 0 }

function poolFor(lane: Lane): BoundedWorkerPool | undefined {
  if (closing) throw new Error('工作线程池正在关闭')
  if (process.env.VITEST || process.env.DSH_WECHAT_OFFTHREAD === '0') return undefined
  const hit = pools.get(lane)
  if (hit) return hit
  const { entry, ...limits } = config[lane]
  const file = bundledWorkerFile(entry)
  if (!file) return undefined
  const pool = new BoundedWorkerPool({ file, ...limits })
  pools.set(lane, pool)
  return pool
}

function stamp(file: string): string {
  try {
    const s = statSync(file, { bigint: true })
    return `${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${s.size}`
  } catch { return '' }
}

function resetKey(dir: string): string {
  // Only metadata, not contents or credentials. Detect even a switch away and
  // back to an account in the same data directory while a job is in flight.
  return JSON.stringify([dir, dataResetSig(), stamp(join(dir, '..', 'config.json')), stamp(join(dir, '..', 'all_keys.json'))])
}

export function captureReadScope(dir: string): { key: string; isSameAccount: () => boolean; isCurrent: () => boolean } {
  const key = resetKey(dir)
  const generation = dataGenerationSig()
  const stillPublished = capturePublishFence()
  const isSameAccount = () => resetKey(dir) === key
  return { key, isSameAccount, isCurrent: () => stillPublished() && dataGenerationSig() === generation && isSameAccount() }
}

/** Only allowlisted queries can use these two lanes. The only fallback occurs before admission. */
export async function runRead<T>(name: ReadJobName, args: { decrypted: string } & Record<string, unknown>): Promise<T> {
  if (!Object.hasOwn(READ_LANES, name)) throw new Error('未知只读任务')
  const lane = READ_LANES[name]
  const pool = poolFor(lane)
  if (!pool) {
    fallback[lane]++
    return executeRead(name, args) as T
  }
  const scope = captureReadScope(args.decrypted)
  const dispatch = (s: typeof scope) => pool.run<T>(name, { ...args, scopeKey: s.key }, s.isCurrent)
  try {
    return await dispatch(scope)
  } catch (error) {
    // Retry at most once after publication, never after a transport failure,
    // timeout, overload, or account change (the request may carry the old self ID).
    if (!(error instanceof StaleWorkerJob) || !scope.isSameAccount() || !await waitForPublishFence()
      || !scope.isSameAccount()) throw error
    return dispatch(captureReadScope(args.decrypted))
  }
}

/** Pilot: cold, substantial shards only; do not make Windows contention the default. */
export function wordCloudShardScheduler(): ((job: WordCloudShardJob) => Promise<WordCloudShardResult>) | undefined {
  if (availableParallelism() < 4 || process.env.DSH_WECHAT_WORDCLOUD_WORKERS !== '1') return undefined
  const pool = poolFor('compute')
  if (!pool) return undefined
  return async job => {
    const flag = job.cancelFlag ? new Int32Array(job.cancelFlag) : undefined
    const unregister = flag && cancelScanOnPublish(job.path, flag)
    try {
      return await pool.run<WordCloudShardResult>('wordcloudShard', job,
        () => !flag || Atomics.load(flag, 0) === 0)
    } catch (error) {
      if (error instanceof StaleWorkerJob) return { status: 'canceled' }
      throw error
    } finally {
      unregister?.()
    }
  }
}

/** Local diagnostics only, never a Remote method. Does not include args, paths or result content. */
export function offthreadWorkerStats() {
  const info = (lane: Lane) => ({
    ...(pools.get(lane)?.stats() ?? { active: 0, queued: 0, threads: 0, completed: 0, failed: 0, last: undefined }),
    fallback: fallback[lane],
  })
  return { interactive: info('interactive'), analysis: info('analysis'), compute: info('compute'), scan: scanWorkerStats() }
}

export function closeOffthreadWorkers(): Promise<void> {
  if (closing) return closing
  closing = Promise.all([...Array.from(pools.values(), pool => pool.close()), closeScanWorkers()])
    .then(() => {})
    .finally(() => { pools.clear(); closing = undefined })
  return closing
}
