/** Separate, read-only entry. Each worker owns and closes its SQLite handles. */
import { parentPort } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'
import { executeRead, READ_LANES } from './offthread-reads.ts'
import { invalidateWechatMeta } from './query/meta.ts'
import { enforceReadOnlySqlite } from './sqlite-connection.ts'

enforceReadOnlySqlite()

interface Request { id: number; name: string; args?: { scopeKey?: string } }
let currentScope: string | undefined

parentPort?.on('message', (msg: Request) => {
  const start = performance.now()
  const id = msg?.id
  try {
    if (!Object.hasOwn(READ_LANES, msg?.name)) throw new Error('未知只读任务')
    if (msg.args?.scopeKey !== currentScope) {
      invalidateWechatMeta()
      currentScope = msg.args?.scopeKey
    }
    const value = executeRead(msg.name, msg.args)
    parentPort?.postMessage({ id, ok: true, value, computeMs: performance.now() - start })
  } catch (err) {
    parentPort?.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
})
