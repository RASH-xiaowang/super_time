import { parentPort } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'
import { executeWordCloudShard, type WordCloudShardJob } from './query/wordcloud-shard.ts'
import { enforceReadOnlySqlite } from './sqlite-connection.ts'

enforceReadOnlySqlite()

// Fixed internal protocol: no evaluation of jobs or remotely supplied module names.
parentPort?.on('message', (job: { id: number; name: string; args: WordCloudShardJob }) => {
  const start = performance.now()
  try {
    if (job.name !== 'wordcloudShard') throw new Error('未知计算任务')
    const value = executeWordCloudShard(job.args)
    parentPort?.postMessage({ id: job.id, ok: true, value, computeMs: performance.now() - start })
  } catch (err) {
    parentPort?.postMessage({ id: job.id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
})
