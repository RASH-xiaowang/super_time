/**
 * 图谱力导向布局（ForceAtlas2）+ 布局 Worker 调度。
 *
 * 调用方只需要 `runLayout` 一个入口，其余决定都在模块内部：指纹没变就直接复用坐标、
 * 小图在主线程同步收敛、大图丢进 Worker 并带 key 校验回包。阈值与档位只写在这里 ——
 * 否则「多少节点开始走 Worker」这类数字会在两处各存一份然后慢慢跑偏。
 *
 * 三条贯穿全文件的原因（各自在代码处展开）：
 *   ① 坐标必须可复现：同一张图 + 同一组力度 → 同一份坐标。初值不用 Math.random，
 *      而是由节点 id 哈希而来（详见 initialPosition）。
 *   ② 指纹（graphDataKey）是这份纯函数的入参摘要：变了才重算；它同时是 Worker
 *      回包的校验键（详见 workerWaiters）。
 *   ③ 力度参数只有 fa2Settings 一处：主线程与 Worker 都从这里取，两条路径不可能给出
 *      两种手感（详见 assignLayout）。
 *
 * ## 2026-11-29：拆成 5 份（M21 单文件 ≤1000 行）
 *
 *   · `graph-layout-params`   阈值、迭代档位、FA2 参数换算
 *   · `graph-layout-persist`  作用域化的 localStorage 持久化
 *   · `graph-layout-packing`  初值哈希、单独展示区、外圈、岛座位
 *   · `graph-layout-worker`   Worker 调度与主线程回退
 *   · 本文件                    `previewLayout` / `runLayout` 两个入口
 *
 * @module graph-layout
 */
import { GRAPH_FORCE_KEYS, type BuiltGraph, type GEdge, type GNode, type GraphSettings } from './graph-model.ts'
import { nodeRadius } from './graph-canvas.ts'
import {
  WORKER_NODE_THRESHOLD,
  fa2Settings,
  layoutIterations,
  warmLayoutIterations,
  type GridPos,
} from './graph-layout-params.ts'
import { graphDataKey, hashParts } from './graph-layout-persist.ts'
import {
  initialPositions,
  layoutWeight,
  seatIslands,
  splitOuterNodes,
} from './graph-layout-packing.ts'
import {
  ABORTED,
  assignLayout,
  ensureWorker,
  pendingLayouts,
  runInWorker,
  type LayoutOutcome,
  type LayoutPoint,
  type LayoutResult,
  type LayoutTask,
} from './graph-layout-worker.ts'

/** 结果的来源：命中缓存 / Worker 算的 / 主线程算的（供调用方打点，不影响它怎么用坐标）。 */
function edgesAmong(
  edges: readonly GEdge[],
  nodes: readonly { id: string }[],
): Array<{ source: string; target: string; weight: number }> {
  const ids = new Set(nodes.map(node => node.id))
  const out: Array<{ source: string; target: string; weight: number }> = []
  for (const edge of edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target)) continue
    out.push({ source: edge.source, target: edge.target, weight: layoutWeight(edge.weight) })
  }
  return out
}
function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

/** 每个调用方拿独立副本：画布会直接改这些坐标（拖拽），不能把缓存改坏。 */
function copyOf(positions: Map<string, GridPos>): Map<string, GridPos> {
  const out = new Map<string, GridPos>()
  for (const [id, pos] of positions) out.set(id, { x: pos.x, y: pos.y })
  return out
}

function toPositions(points: readonly LayoutPoint[]): Map<string, GridPos> {
  const out = new Map<string, GridPos>()
  for (const point of points) out.set(point.id, { x: point.x, y: point.y })
  return out
}

/**
 * 拖动力度滑杆时的一帧轻量预览。
 *
 * 它不替换最终布局，也不写缓存；只是在当前坐标上推进少量 FA2 迭代，让用户按住滑杆时
 * 就能看到图在连续响应。停止拖动后仍由 `runLayout` 做一次完整的热启动收敛。
 * @param input.graph - 当前图。
 * @param input.settings - 当前参数。
 * @param input.positions - 当前屏幕坐标。
 * @returns 只含参与力导向节点的新坐标；固定节点的位置由调用方保留。
 */
export function previewLayout(input: {
  graph: BuiltGraph
  settings: GraphSettings
  positions: ReadonlyMap<string, GridPos>
}): Map<string, GridPos> {
  const all = input.graph.nodes
  if (all.length < 2) return new Map()
  const linked = splitOuterNodes(all, input.graph.edges).core
  if (linked.length < 2) return new Map()
  const init = initialPositions(linked, new Map(input.positions))
  const iterations = linked.length > 1200 ? 1 : linked.length > 350 ? 2 : 4
  const task: LayoutTask = {
    key: 'preview',
    nodes: linked.map((n) => {
      const pos = init.get(n.id)
      return { id: n.id, x: pos?.x ?? 0, y: pos?.y ?? 0 }
    }),
    edges: edgesAmong(input.graph.edges, linked),
    iterations,
    params: fa2Settings(input.settings, linked.length),
  }
  return toPositions(assignLayout(task))
}

async function computeLayout(
  input: { graph: BuiltGraph; settings: GraphSettings; saved?: Map<string, GridPos>; iterations?: number },
  key: string,
): Promise<LayoutOutcome> {
  const startedAt = nowMs()
  const all = input.graph.nodes
  if (all.length === 0) {
    // 空图没有可收敛的东西；仍然登记缓存，免得空态里反复走进来
    return { result: { positions: new Map(), engine: 'main', elapsedMs: nowMs() - startedAt }, converged: true }
  }
  const { core } = splitOuterNodes(all, input.graph.edges)
  const linked = core.filter(n => input.graph.edges.some(edge => edge.source === n.id || edge.target === n.id))
  const init = initialPositions(linked, input.saved)
  const task: LayoutTask = {
    key,
    nodes: linked.map((n) => {
      const pos = init.get(n.id)
      return { id: n.id, x: pos?.x ?? 0, y: pos?.y ?? 0 }
    }),
    edges: edgesAmong(input.graph.edges, linked),
    iterations: input.iterations ?? layoutIterations(linked.length),
    params: fa2Settings(input.settings, linked.length),
  }
  const radiusOf = (n: GNode): number => nodeRadius(n, input.settings, all.length)
  /** 社交图谱才按金字塔或圆圈落位；知识图谱保持力导向。 */
  const withIsolated = (core: ReadonlyMap<string, GridPos>): Map<string, GridPos> => {
    const out = new Map<string, GridPos>(core)
    if (all.some((node) => node.kind === 'person' || node.kind === 'self')) {
      seatIslands(all, out, radiusOf, input.settings.nodeGap, input.settings.islandShape)
    }
    return out
  }
  if (linked.length >= WORKER_NODE_THRESHOLD) {
    try {
      const points = await runInWorker(task)
      return {
        result: { positions: withIsolated(toPositions(points)), engine: 'worker', elapsedMs: nowMs() - startedAt },
        converged: true,
      }
    } catch (error) {
      if (error === ABORTED) {
        // 取消也要带上单独展示区：否则这些节点没有坐标，画布既画不出也点不中
        return {
          result: { positions: withIsolated(init), engine: 'main', elapsedMs: nowMs() - startedAt },
          converged: false,
        }
      }
      // Worker 起不来 / 脚本加载失败（打包路径、受限协议）→ 主线程兜底：慢，总好过没有布局
    }
  }
  return {
    result: { positions: withIsolated(linked.length > 0 ? toPositions(assignLayout(task)) : new Map()), engine: 'main', elapsedMs: nowMs() - startedAt },
    converged: true,
  }
}

/**
 * 计算（或复用）一张图的布局坐标。
 * @param input.graph - 已构建的图；只有 id / 坐标 / 边表进 Worker，节点详情留在主线程。
 * @param input.settings - 图谱设置；只有六个力度参数参与布局，其余参数只影响外观。
 * @param input.saved - 历史坐标：有就用它当收敛初值，没有就用确定性初值。
 * @param input.fresh - 忽略 `saved` 与缓存、从确定性初值重算（面板的「重新布局」）。
 *   为什么需要它：本布局是确定性的，而 `saved` 就是上一次的结果 —— 不做这一步的话
 *   「重新布局」只会把当前坐标当热启动再收敛一次，收敛到同一个极小值，**画面上什么都不会变**，
 *   成了一个按下去没反应的按钮。忽略 `saved` 才得到「另一套排布」；而因为它确定性，
 *   同一个图连按两次结果一致（不是随机抖动）。
 * @returns 坐标 + 来源（cache / worker / main）+ 耗时。
 *
 * 缓存只留最后一张图（单条）。既省内存，也保证「换走再换回来」必然重算 —— 那条重算路径
 * 正是确定性初值的观测点（spec 用它断言两次坐标逐位相等）。
 */
export async function runLayout(input: {
  graph: BuiltGraph
  settings: GraphSettings
  saved?: Map<string, GridPos>
  fresh?: boolean
  /**
   * 覆盖自动迭代档位。自动参数微调走 `warmLayoutIterations`，手动重排不传（跑满档）。
   * 迭代数进入缓存键，避免同一张图在两种迭代档位之间错误复用坐标。
   */
  iterations?: number
}): Promise<LayoutResult> {
  const startedAt = nowMs()
  const key = `${graphDataKey(input.graph, input.settings)}:i${String(input.iterations ?? 'auto')}`
  if (!input.fresh && cachedPositions && cachedKey === key) {
    return { positions: copyOf(cachedPositions), engine: 'cache', elapsedMs: nowMs() - startedAt }
  }
  /**
   * fresh 只绕过**已完成缓存**，不能绕过同指纹的在飞计算。
   *
   * Worker 等待表以指纹为键；若两个「重新布局」同时为同一指纹各注册一次，后者会覆盖
   * 前者的 resolve/reject，前一 Promise 永远不会结束，连带留住调用方组件与整张图。
   * 共享同一次在飞计算既符合语义（两者要的本来就是同一份新结果），也保证等待表一对一。
   */
  const shared = pendingLayouts.get(key)
  if (shared) {
    const outcome = await shared
    return {
      ...outcome.result,
      positions: copyOf(outcome.result.positions),
      elapsedMs: nowMs() - startedAt,
    }
  }
  const pending = computeLayout(input.fresh === true ? { ...input, saved: undefined } : input, key)
  pendingLayouts.set(key, pending)
  try {
    const outcome = await pending
    if (outcome.converged) {
      cachedKey = key
      cachedPositions = outcome.result.positions
    }
    return { ...outcome.result, positions: copyOf(outcome.result.positions) }
  } finally {
    // 只删自己登记的 Promise；即便未来有别的路径替换同键表项，也不能误删新任务。
    if (pendingLayouts.get(key) === pending) pendingLayouts.delete(key)
  }
}

let cachedKey = ''
let cachedPositions: Map<string, GridPos> | null = null

/* 2026-11-29 拆分：这些公开名字随实现搬进了子模块，但仍从本文件导出 ——
   既有 import 点（graph-canvas-host.tsx / graph-layout.spec.ts / …）一行都不用改。
   注意：`export { x } from '…'` 不会把 x 带进本文件作用域，所以下面先用 import 引入、
   再用 `export { … }` 转发（上面那份 import 表就是为此存在）。 */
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
export type { LayoutPoint, LayoutResult, LayoutTask, LayoutTaskResult } from './graph-layout-worker.ts'
export { assignLayout, disposeLayoutWorker } from './graph-layout-worker.ts'
