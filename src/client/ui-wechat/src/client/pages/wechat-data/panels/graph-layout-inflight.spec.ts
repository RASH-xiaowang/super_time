// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLayoutRunner, fa2Settings } from './graph-layout.ts'
import { assignLayout, type LayoutRequest, type LayoutTaskResult } from './graph-layout-kernel.ts'
import { graphFixture } from './graph-layout-fixture.test-helper.ts'
import { LAYOUT_WORKER_TIMEOUT_MS } from './graph-layout-worker.ts'
import { DEFAULT_GRAPH_SETTINGS as settings } from './graph-model.ts'

vi.mock('./graph-layout-worker-entry.ts?worker&inline', () => ({ default: FakeWorker }))
// This mock is not used by the separate entry regression; here the test controls every reply.
class FakeWorker {
  static instances: FakeWorker[] = []
  static failConstruct = false
  static failPost = false
  onmessage: ((event: MessageEvent<LayoutTaskResult>) => void) | null = null
  onerror: (() => void) | null = null
  onmessageerror: (() => void) | null = null
  tasks: LayoutRequest[] = []
  terminate = vi.fn()

  constructor() {
    if (FakeWorker.failConstruct) throw new Error('constructor failed')
    FakeWorker.instances.push(this)
  }

  postMessage(request: LayoutRequest): void {
    if (FakeWorker.failPost) throw new Error('postMessage failed')
    this.tasks.push(request)
  }

  reply(request: LayoutRequest): void {
    this.onmessage?.({ data: { id: request.id, points: assignLayout(request.task) } } as MessageEvent<LayoutTaskResult>)
  }
}

let runner: ReturnType<typeof createLayoutRunner>
const big = graphFixture(201)
const input = { graph: big, settings, iterations: 4 }

beforeEach(() => {
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('location', { protocol: 'file:' })
  FakeWorker.instances = []
  FakeWorker.failConstruct = FakeWorker.failPost = false
  runner = createLayoutRunner()
})

afterEach(() => {
  runner.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function posted(index = 0): Promise<FakeWorker> {
  await vi.waitFor(() => expect(FakeWorker.instances[index]?.tasks.length ?? 0).toBeGreaterThan(0))
  return FakeWorker.instances[index]!
}

describe('graph layout scheduler', () => {
  it('leaves a small graph on the caller thread without creating a worker', async () => {
    const small = await runner.run({ ...input, graph: graphFixture(199) })
    expect(small.engine).toBe('main')
    expect(small.positions.size).toBe(199)
    expect(FakeWorker.instances).toHaveLength(0)
  })

  it('posts only one Worker job for concurrent fresh requests and gives each caller a copy', async () => {
    const first = runner.run({ ...input, fresh: true })
    const second = runner.run({ ...input, fresh: true })
    const worker = await posted()
    expect(worker.tasks).toHaveLength(1)
    const request = worker.tasks[0]!
    expect(Object.keys(request.task.nodes[0]!).sort()).toEqual(['id', 'x', 'y'])
    expect(Object.keys(request.task.edges[0]!).sort()).toEqual(['source', 'target', 'weight'])
    worker.reply(request)
    const [a, b] = await Promise.all([first, second])
    expect(a.engine).toBe('worker')
    expect(a.positions.size).toBe(big.nodes.length)
    expect(b.positions).toEqual(a.positions)
    expect(b.positions).not.toBe(a.positions)
    a.positions.get('n:0')!.x = 123456789
    const cached = await runner.run(input)
    expect(cached.engine).toBe('cache')
    expect(cached.positions.get('n:0')?.x).toBe(b.positions.get('n:0')?.x)
  })

  it('retains only the newest request; even forged delivery of a terminated worker’s reply cannot settle it', async () => {
    const old = runner.run(input)
    const worker = await posted()
    const staleReply = worker.onmessage!
    const newestSettings = { ...settings, nodeGap: settings.nodeGap + 1 }
    const superseded = Array.from({ length: 6 }, (_, i) => runner.run({ ...input, settings: { ...settings, nodeGap: settings.nodeGap + i + 2 } }))
    const newest = runner.run({ ...input, settings: newestSettings })
    expect(await old).toMatchObject({ engine: 'cancelled', positions: new Map() })
    expect((await Promise.all(superseded)).map(r => r.engine)).toEqual(Array(6).fill('cancelled'))
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(worker.onmessage).toBeNull()
    const current = FakeWorker.instances.at(-1)!
    const request = current.tasks[0]!
    // Invoke the old handler with the *current* id (old instances must not settle new jobs).
    staleReply(new MessageEvent<LayoutTaskResult>('message', { data: { id: request.id, points: [] } }))
    // A mismatched id on the active worker must also be ignored.
    current.onmessage?.(new MessageEvent<LayoutTaskResult>('message', { data: { id: worker.tasks[0]!.id, points: [] } }))
    expect(current.terminate).not.toHaveBeenCalled()
    current.reply(request)
    expect(await newest).toMatchObject({ engine: 'worker' })
    expect((await runner.run({ ...input, settings: newestSettings })).engine).toBe('cache')
    const oldAgain = runner.run(input)
    expect(current.tasks).toHaveLength(2)
    current.reply(current.tasks[1]!)
    expect((await oldAgain).engine).toBe('worker')
  })

  it('uses the real deadline for a silent worker, does not cache seeds, and recovers on next request', async () => {
    vi.useFakeTimers()
    const timed = runner.run(input)
    const worker = await posted()
    expect(vi.getTimerCount()).toBe(1)
    const request = worker.tasks[0]!
    await vi.advanceTimersByTimeAsync(LAYOUT_WORKER_TIMEOUT_MS)
    const seed = await timed
    expect(seed.engine).toBe('seed')
    expect(seed.positions.size).toBe(big.nodes.length)
    expect(seed.positions.get('n:0')).toEqual({ x: request.task.nodes[0]!.x, y: request.task.nodes[0]!.y })
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    const retry = runner.run(input)
    const next = await posted(1)
    next.reply(next.tasks[0]!)
    expect((await retry).engine).toBe('worker')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['onerror', 'onmessageerror', 'invalid points'] as const)('falls back on %s and terminates the failed worker', async reason => {
    vi.useFakeTimers()
    const pending = runner.run(input)
    const worker = await posted()
    const request = worker.tasks[0]!
    if (reason === 'invalid points') {
      const points = assignLayout(request.task)
      points[1] = { ...points[0]!, x: Number.NaN }
      worker.onmessage?.({ data: { id: request.id, points } } as MessageEvent<LayoutTaskResult>)
    } else worker[reason]?.()
    const result = await pending
    expect(result.engine).toBe('main')
    expect([...result.positions]).toEqual(assignLayout(request.task).map(({ id, x, y }) => [id, { x, y }]))
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['failConstruct', 'failPost'] as const)('cleans up a synchronous failure: %s', async failure => {
    vi.useFakeTimers()
    FakeWorker[failure] = true
    expect((await runner.run(input)).engine).toBe('main')
    expect(vi.getTimerCount()).toBe(0)
    if (failure === 'failPost') expect(FakeWorker.instances[0]?.terminate).toHaveBeenCalledOnce()
  })

  it('dispose cancels before the module loads and does not terminate another canvas worker', async () => {
    const offscreen = runner.run(input)
    runner.dispose()
    expect((await offscreen).engine).toBe('cancelled')
    const other = createLayoutRunner()
    try {
      const onscreen = other.run(input)
      const worker = await posted()
      expect(FakeWorker.instances).toHaveLength(1)
      runner.dispose()
      expect(worker.terminate).not.toHaveBeenCalled()
      worker.reply(worker.tasks[0]!)
      expect((await onscreen).engine).toBe('worker')
      expect(worker.onmessage).not.toBeNull()
      other.dispose()
      expect(worker.terminate).toHaveBeenCalledOnce()
    } finally { other.dispose() }
  })

  it('a manual reset does not share a pending warm start and scope changes do not share cache', async () => {
    const saved = new Map([['n:0', { x: 1, y: 2 }]])
    const warm = runner.run({ ...input, saved, scope: 'kb:one' })
    const first = await posted()
    expect(first.tasks[0]?.task.nodes[0]).toMatchObject({ x: 1, y: 2 })
    const fresh = runner.run({ ...input, fresh: true, saved, scope: 'kb:one' })
    expect((await warm).engine).toBe('cancelled')
    const second = await posted(1)
    expect(second.tasks[0]?.task.nodes[0]).not.toMatchObject({ x: 1, y: 2 })
    second.reply(second.tasks[0]!)
    expect((await fresh).engine).toBe('worker')
    const nextScope = runner.run({ ...input, saved, scope: 'kb:two' })
    expect(second.tasks).toHaveLength(2)
    second.reply(second.tasks[1]!)
    expect((await nextScope).engine).toBe('worker')
  })

  it('keeps the kernel deterministic across node and edge order, reciprocal edges, and delimiter-like IDs', () => {
    const nodes = ['a', 'b|c', 'a|b', 'c'].map((id, i) => ({ id, x: i * 10 - 20, y: i % 2 ? 30 : -30 }))
    const edges = [
      { source: 'a', target: 'b|c', weight: 2 }, { source: 'a|b', target: 'c', weight: 1 },
      { source: 'b|c', target: 'a|b', weight: 3 },
    ]
    const task = { nodes, edges, iterations: 8, params: fa2Settings(settings, nodes.length) }
    const original = assignLayout(task)
    expect(original).toHaveLength(4)
    expect(original).not.toEqual(assignLayout({ ...task, edges: edges.slice(1) }))
    const reshuffled = [...edges, { source: 'b|c', target: 'a', weight: 1 }, { source: 'a', target: 'a', weight: 2 }]
    expect(assignLayout({ ...task, nodes: [...nodes].reverse(), edges: reshuffled.reverse() })).toEqual(original)
  })
})
