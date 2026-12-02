/**
 * 扫描线程入口。产物是 lib/offthread-worker.js，和 lib/index.js 放在一起。
 */
import { parentPort } from 'node:worker_threads'
import { executeScan } from './keys/offthread-scan-jobs.ts'

interface Request { id: number; name: string; args?: unknown }

parentPort?.on('message', (msg: Request) => {
  const id = msg?.id
  void executeScan(msg?.name ?? '', msg?.args).then(
    (value) => parentPort?.postMessage({ id, ok: true, value }),
    (err: unknown) => parentPort?.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) }),
  )
})
