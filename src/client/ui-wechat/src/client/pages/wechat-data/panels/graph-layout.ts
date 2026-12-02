import { type BuiltGraph, type GEdge, type GNode, type GraphSettings } from './graph-model.ts'
import { nodeRadius } from './graph-canvas.ts'
import { WORKER_NODE_THRESHOLD, fa2Settings, layoutIterations, type GridPos } from './graph-layout-params.ts'
import { graphDataKey } from './graph-layout-persist.ts'
import { initialPositions, layoutWeight, seatIslands, splitOuterNodes } from './graph-layout-packing.ts'
import { assignLayout, type LayoutPoint, type LayoutTask } from './graph-layout-kernel.ts'
import { createLayoutWorker, LayoutWorkerTimeout } from './graph-layout-worker.ts'

export interface LayoutResult {
  positions: Map<string, GridPos>
  engine: 'cache' | 'worker' | 'main' | 'seed' | 'cancelled'
  elapsedMs: number
}

interface LayoutInput {
  graph: BuiltGraph
  settings: GraphSettings
  /** Prevent warm layouts in different libraries with the same node IDs from sharing coordinates. */
  scope?: string
  saved?: Map<string, GridPos>
  /** Manual relayout ignores both saved positions and the completed cache. */
  fresh?: boolean
  /** Warm starts may use fewer iterations; the override is part of the cache key. */
  iterations?: number
}

type ComputedLayout = Pick<LayoutResult, 'positions'> & { engine: 'worker' | 'main' | 'seed' }

function buildTask(
  nodes: readonly GNode[],
  edges: readonly GEdge[],
  settings: GraphSettings,
  init: ReadonlyMap<string, GridPos>,
  iterations: number,
): LayoutTask {
  return {
    nodes: nodes.map(({ id }) => ({ id, x: init.get(id)?.x ?? 0, y: init.get(id)?.y ?? 0 })),
    edges: edges.filter(({ source, target }) => init.has(source) && init.has(target))
      .map(({ source, target, weight }) => ({ source, target, weight: layoutWeight(weight) })),
    iterations,
    params: fa2Settings(settings, nodes.length),
  }
}

/** 每个调用方拿独立副本：画布会直接改这些坐标（拖拽），不能把缓存改坏。 */
function copyOf(positions: ReadonlyMap<string, GridPos>): Map<string, GridPos> {
  return new Map(Array.from(positions, ([id, { x, y }]) => [id, { x, y }]))
}

function toPositions(points: readonly LayoutPoint[]): Map<string, GridPos> {
  return new Map(points.map(({ id, x, y }) => [id, { x, y }]))
}

/** 滑杆的一帧轻量预览：只做少量迭代，不替换最终布局也不写缓存。 */
export function previewLayout(input: {
  graph: BuiltGraph
  settings: GraphSettings
  positions: ReadonlyMap<string, GridPos>
}): Map<string, GridPos> {
  const { nodes, edges } = input.graph
  const { core } = splitOuterNodes(nodes, edges)
  if (core.length < 2) return new Map()
  const init = initialPositions(core, input.positions)
  const iterations = core.length > 1200 ? 1 : core.length > 350 ? 2 : 4
  return toPositions(assignLayout(buildTask(core, edges, input.settings, init, iterations)))
}

async function computeLayout(
  input: LayoutInput,
  worker: ReturnType<typeof createLayoutWorker>,
  signal: AbortSignal,
): Promise<ComputedLayout | null> {
  const { nodes, edges } = input.graph
  const { core } = splitOuterNodes(nodes, edges)
  const incident = new Set<string>()
  for (const { source, target } of edges) {
    incident.add(source)
    incident.add(target)
  }
  const linked = core.filter(({ id }) => incident.has(id))
  const init = initialPositions(linked, input.saved)
  const task = buildTask(linked, edges, input.settings, init, input.iterations ?? layoutIterations(linked.length))
  const withIsolated = (positions: Map<string, GridPos>): Map<string, GridPos> => {
    // 社交图谱才按金字塔或圆圈落位；知识图谱保持力导向。
    if (nodes.some(({ kind }) => kind === 'person' || kind === 'self')) {
      seatIslands(nodes, positions, n => nodeRadius(n, input.settings, nodes.length), input.settings.nodeGap, input.settings.islandShape)
    }
    return positions
  }
  if (linked.length >= WORKER_NODE_THRESHOLD) {
    try {
      const points = await worker.run(task, signal)
      if (signal.aborted) return null
      return { positions: withIsolated(toPositions(points)), engine: 'worker' }
    } catch (error) {
      if (signal.aborted) return null // Superseded or hidden: never run stale FA2 on the main thread.
      // Don't retry a computation that already hit its deadline on the UI thread.
      if (error instanceof LayoutWorkerTimeout) return { positions: withIsolated(init), engine: 'seed' }
    }
  }
  let positions: Map<string, GridPos>
  try {
    positions = toPositions(assignLayout(task))
  } catch {
    // Invalid solver output must not hide the graph or poison the last good layout cache.
    return { positions: withIsolated(init), engine: 'seed' }
  }
  return { positions: withIsolated(positions), engine: 'main' }
}

interface PendingLayout {
  key: string
  warm: boolean
  controller: AbortController
  promise: Promise<ComputedLayout | null>
}

/** Owns one layout session and at most one Worker. Distinct requests replace, never queue. */
export function createLayoutRunner() {
  const worker = createLayoutWorker()
  let pending: PendingLayout | undefined
  let cached: { key: string; positions: Map<string, GridPos> } | undefined

  function cancel(): void {
    const job = pending
    pending = undefined
    job?.controller.abort()
  }

  async function run(input: LayoutInput): Promise<LayoutResult> {
    const startedAt = performance.now()
    const key = JSON.stringify([input.scope, graphDataKey(input.graph, input.settings), input.iterations])
    const saved = !input.fresh && input.saved?.size ? input.saved : undefined
    let job = pending
    // Repeated manual relayouts share one computation, but must not attach to a warm start.
    if (!job || job.key !== key || job.warm !== Boolean(saved)) {
      cancel()
      if (!input.fresh && cached?.key === key) {
        return { positions: copyOf(cached.positions), engine: 'cache', elapsedMs: performance.now() - startedAt }
      }
      const controller = new AbortController()
      job = {
        key, warm: Boolean(saved), controller,
        promise: computeLayout({ ...input, saved }, worker, controller.signal),
      }
      pending = job
    }
    try {
      const result = await job.promise
      if (!result || job.controller.signal.aborted) {
        return { positions: new Map(), engine: 'cancelled', elapsedMs: performance.now() - startedAt }
      }
      if (pending === job && result.engine !== 'seed') cached = { key, positions: result.positions }
      return { ...result, positions: copyOf(result.positions), elapsedMs: performance.now() - startedAt }
    } finally {
      if (pending === job) pending = undefined
    }
  }

  return { run, cancel, dispose: () => { cancel(); worker.dispose() } }
}

const defaultLayout = createLayoutRunner()
export const runLayout = defaultLayout.run
export const disposeLayoutWorker = defaultLayout.dispose

export type { Fa2Params, GridPos } from './graph-layout-params.ts'
export { fa2Settings, layoutIterations, warmLayoutIterations } from './graph-layout-params.ts'
export { graphDataKey, loadSavedPositions, savePositions, socialLookStale } from './graph-layout-persist.ts'
export {
  gatherIslands,
  hasPeerRelation,
  isolatedStripPositions,
  outerRingPositions,
  packIslands,
  seatIslands,
  splitOuterNodes,
  spreadCommunities,
} from './graph-layout-packing.ts'
export type { LayoutPoint, LayoutTask, LayoutTaskResult } from './graph-layout-kernel.ts'
export { assignLayout } from './graph-layout-kernel.ts'
