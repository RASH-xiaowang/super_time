// @vitest-environment node
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { assignLayout, type LayoutTask, type LayoutTaskResult } from './graph-layout-kernel.ts'

it('the dedicated entry actually replies from another thread and stays usable after a task error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'graph-layout-entry-'))
  let worker: Worker | undefined
  try {
    const entry = fileURLToPath(new URL('./graph-layout-worker-entry.ts', import.meta.url))
    const outfile = join(dir, 'worker.cjs')
    // Supply a minimal worker-global bridge, but run the real bundled entry and FA2 kernel.
    await build({
      entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'cjs',
      banner: { js: `
        const { parentPort } = require('node:worker_threads');
        globalThis.self = { postMessage: message => parentPort.postMessage(message) };
        parentPort.on('message', data => self.onmessage?.({ data }));
      ` },
    })
    worker = new Worker(outfile)
    const task: LayoutTask = {
      nodes: [{ id: 'a', x: -20, y: 20 }, { id: 'b', x: 20, y: -20 }],
      edges: [{ source: 'a', target: 'b', weight: 1 }], iterations: 5, params: {},
    }
    const request = async (id: number, payload: LayoutTask): Promise<LayoutTaskResult> => {
      const reply = once(worker!, 'message', { signal: AbortSignal.timeout(4_000) })
      worker!.postMessage({ id, task: payload })
      const [message] = await reply
      return message as LayoutTaskResult
    }
    await expect(request(1, { ...task, iterations: -1 })).resolves.toEqual({ id: 1, error: 'Invalid layout iterations' })
    await expect(request(2, task)).resolves.toEqual({ id: 2, points: assignLayout(task) })
  } finally {
    await worker?.terminate()
    await rm(dir, { recursive: true, force: true })
  }
}, 12_000)
