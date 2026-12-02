/** Existing local scan lane. Keep scan dispatch out of the query/gateway dependency graph. */
import { availableParallelism } from 'node:os'
import { BoundedWorkerPool, bundledWorkerFile } from '../offthread-pool.ts'
import { executeScan } from './offthread-scan-jobs.ts'

let pool: BoundedWorkerPool | undefined
let closing: Promise<void> | undefined
let fallback = 0

export async function runScan<T>(name: string, args?: unknown): Promise<T> {
  if (closing) throw new Error('工作线程池正在关闭')
  if (!pool) {
    const file = bundledWorkerFile('offthread-worker.js')
    if (file) pool = new BoundedWorkerPool({
      file, size: Math.max(2, Math.min(4, availableParallelism() - 1)),
      maxQueued: 4, queueTimeoutMs: 20_000, runTimeoutMs: 150_000,
    })
  }
  if (pool) return pool.run<T>(name, args)
  fallback++
  return executeScan(name, args) as Promise<T>
}

export function scanWorkerStats() {
  return {
    ...(pool?.stats() ?? { active: 0, queued: 0, threads: 0, completed: 0, failed: 0, last: undefined }),
    fallback,
  }
}

export function closeScanWorkers(): Promise<void> {
  if (closing) return closing
  if (!pool) return Promise.resolve()
  closing = pool.close().finally(() => { pool = undefined; closing = undefined })
  return closing
}
