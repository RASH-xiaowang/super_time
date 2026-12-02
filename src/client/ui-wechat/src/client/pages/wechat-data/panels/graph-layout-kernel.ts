import { UndirectedGraph } from 'graphology'
import forceAtlas2, { type ForceAtlas2Settings } from 'graphology-layout-forceatlas2'

export interface LayoutPoint { id: string; x: number; y: number }
interface LayoutEdge { source: string; target: string; weight: number }

export interface LayoutTask {
  nodes: LayoutPoint[]
  edges: LayoutEdge[]
  iterations: number
  params: Record<string, number>
}

export interface LayoutRequest { id: number; task: LayoutTask }
export type LayoutTaskResult = { id: number; points: LayoutPoint[] } | { id: number; error: string }

/** 四叉树近似斥力的启用门槛：节点太少时 O(n²) 直接算更快。 */
const BARNES_HUT_MIN_NODES = 50
const compareId = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0

/** 主线程和 Worker 共用的纯计算：固定节点与边的顺序，不依赖上游数组顺序或随机数。 */
export function assignLayout(task: LayoutTask): LayoutPoint[] {
  if (task.nodes.length === 0) return []
  if (!Number.isSafeInteger(task.iterations) || task.iterations < 1) throw new Error('Invalid layout iterations')
  const graph = new UndirectedGraph<{ x: number; y: number }, { weight: number }>()
  for (const { id, x, y } of [...task.nodes].sort((a, b) => compareId(a.id, b.id))) graph.addNode(id, { x, y })
  const edges = task.edges.map(e => e.source < e.target ? e : { ...e, source: e.target, target: e.source })
  edges.sort((a, b) => compareId(a.source, b.source) || compareId(a.target, b.target) || b.weight - a.weight)
  for (const { source, target, weight } of edges) {
    if (source === target || !graph.hasNode(source) || !graph.hasNode(target) || graph.hasEdge(source, target)) continue
    // 互惠关系只是一根弹簧；有不同权重时保留较强的一条，不依赖输入顺序。
    graph.addEdgeWithKey(String(graph.size), source, target, { weight })
  }
  const settings: ForceAtlas2Settings = {
    ...task.params,
    strongGravityMode: true,
    barnesHutOptimize: task.nodes.length > BARNES_HUT_MIN_NODES,
    adjustSizes: false,
  }
  forceAtlas2.assign(graph, { iterations: task.iterations, settings })
  const points: LayoutPoint[] = []
  graph.forEachNode((id, { x, y }) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Non-finite layout position')
    points.push({ id, x, y })
  })
  return points
}
