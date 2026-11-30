/**
 * 布局 Worker 调度（原 `graph-layout.ts` 第 866–995 行）。
 *
 * 指纹（`graphDataKey`）同时是 Worker 回包的校验键：对不上就是过期结果，直接丢。
 * Worker 不可用时静默退回主线程 —— 布局是增强，不是必需能力。
 *
 * @module graph-layout-worker
 */
import Graph from 'graphology'
import forceAtlas2, { type ForceAtlas2Settings } from 'graphology-layout-forceatlas2'
import { GRAPH_FORCE_KEYS, type BuiltGraph } from './graph-model.ts'
import { BARNES_HUT_MIN_NODES, densityScale, type GridPos } from './graph-layout-params.ts'
import { packIslands } from './graph-layout-packing.ts'

export interface LayoutTask {
  /** 指纹原样带回：主线程靠它认领回包、丢掉过期结果。 */
  key: string
  nodes: Array<{ id: string; x: number; y: number }>
  edges: Array<{ source: string; target: string; weight: number }>
  iterations: number
  params: Record<string, number>
}

export interface LayoutPoint { id: string; x: number; y: number }

/** Worker 回包：要么带坐标，要么带失败原因（把单次失败局限在这一条请求上，不必杀掉 Worker）。 */
export interface LayoutTaskResult { key: string; points?: LayoutPoint[]; error?: string }

/**
 * 真正跑 FA2（同步、阻塞当前线程）。主线程小图与 Worker 大图都调这一个函数 ——
 * 参数、去重规则、布尔开关只有一份，两条路径不可能给出两种手感。
 * 供 graph-layout-worker.ts 复用，调用方不需要直接用它。
 */
export function assignLayout(task: LayoutTask): LayoutPoint[] {
  const out: LayoutPoint[] = []
  if (task.nodes.length === 0) return out
  const graph = new Graph()
  for (const n of task.nodes) graph.addNode(n.id, { x: n.x, y: n.y })
  for (const e of task.edges) {
    if (e.source === e.target) continue
    if (!graph.hasNode(e.source) || !graph.hasNode(e.target)) continue
    // 互惠关系在 FA2 里就是同一根弹簧：两端各存一条会把权重翻倍，只保留一条
    const forward = `${e.source}|${e.target}`
    if (graph.hasEdge(forward) || graph.hasEdge(`${e.target}|${e.source}`)) continue
    graph.addEdgeWithKey(forward, e.source, e.target, { weight: e.weight })
  }
  // 布尔开关只能在这里补（fa2Settings 的签名是数字表）；用 Object.assign 而不是对象字面量，
  // 是因为数字索引签名与 ForceAtlas2Settings 的布尔字段在字面量里互不兼容。
  const settings: ForceAtlas2Settings = {}
  Object.assign(settings, task.params, {
    // 强引力：离群点被拉回，不会飞成一条线
    strongGravityMode: true,
    // 大图用四叉树近似斥力，把每轮的 O(n²) 压成 O(n log n)
    barnesHutOptimize: task.nodes.length > BARNES_HUT_MIN_NODES,
    // 间距靠缩放比来表达，不用 adjustSizes —— 那要求把每个节点的半径也搬进任务里，
    // 而半径只是外观参数，不该参与布局。
    adjustSizes: false,
  })
  forceAtlas2.assign(graph, { iterations: task.iterations, settings })
  graph.forEachNode((id, attrs) => { out.push({ id, x: attrs.x, y: attrs.y }) })
  return out
}

/* ── Worker 调度 ──────────────────────────────────────────────────────
 * 大图必须离开主线程：FA2 是「迭代 × n log n」，500 节点 90 轮会把主线程钉住几百毫秒，
 * 拖动与缩放全部掉帧。通讯只传坐标与边表（见 LayoutTask）。
 */

/** 结果的来源：命中缓存 / Worker 算的 / 主线程算的（供调用方打点，不影响它怎么用坐标）。 */
export interface LayoutResult {
  positions: Map<string, GridPos>
  engine: 'cache' | 'worker' | 'main'
  elapsedMs: number
}

export interface LayoutOutcome {
  result: LayoutResult
  /** 是否真的收敛过：被 dispose 取消的那次给的是初值，绝不能登记成缓存。 */
  converged: boolean
}

/** 在飞的 Worker 请求：按指纹登记，回包时用它认领；对不上就是过期结果，直接丢。 */
const workerWaiters = new Map<string, { resolve: (points: LayoutPoint[]) => void; reject: (error: unknown) => void }>()
/** 同一指纹的并发调用共享同一次计算（拖滑块会连发好几个相同指纹的请求）。 */
export const pendingLayouts = new Map<string, Promise<LayoutOutcome>>()
/** dispose 的失败信号：这不是「Worker 挂了」，卸载路径上不该再退回主线程重算。 */
export const ABORTED = Symbol('graph-layout-aborted')
let layoutWorker: Worker | null = null

function spawnWorker(): Worker | null {
  // node / SSR（以及 Worker 自己）里没有 Worker 构造器 —— 直接走主线程
  if (typeof Worker === 'undefined') return null
  // 非 http(s) 源（本应用的真实情况：main.js 用 loadFile 加载，页面是 file:// 源）里
  // Chrome 拒绝构造 Worker，并在控制台留下一条错误。既然结果必然是回退，就**不要发起尝试** ——
  // 否则每次打开面板都会多一条无意义的控制台报错，排查真问题时会被它干扰。
  // 走开发服务器（http://localhost）时这条判断放行，Worker 路径照常生效。
  if (typeof location === 'undefined' || !/^https?:$/.test(location.protocol)) return null
  try {
    return new Worker(new URL('./graph-layout-worker.ts', import.meta.url), { type: 'module' })
  } catch {
    // 起不来就静默回退主线程，布局照样有（打包路径、受限协议、Worker 被禁用等）
    return null
  }
}

/** Worker 出任何错：让在飞的请求立刻收到失败（调用方随即回退主线程），并丢掉实例下次重建。 */
function failWorker(error: unknown): void {
  for (const [, waiter] of workerWaiters) waiter.reject(error)
  workerWaiters.clear()
  layoutWorker?.terminate()
  layoutWorker = null
}

export function ensureWorker(): Worker | null {
  if (layoutWorker) return layoutWorker
  const worker = spawnWorker()
  if (!worker) return null
  worker.onmessage = (event: MessageEvent<LayoutTaskResult>) => {
    const message = event.data
    const waiter = message ? workerWaiters.get(message.key) : undefined
    // 认不出指纹 = 上一张图 / 上一组力度留下的回包（改参数连发时很常见）→ 丢弃
    if (!waiter) return
    workerWaiters.delete(message.key)
    if (message.error !== undefined) waiter.reject(new Error(message.error))
    else waiter.resolve(message.points ?? [])
  }
  worker.onerror = () => { failWorker(new Error('graph layout worker failed')) }
  worker.onmessageerror = () => { failWorker(new Error('graph layout worker message error')) }
  layoutWorker = worker
  return worker
}

export function runInWorker(task: LayoutTask): Promise<LayoutPoint[]> {
  const worker = ensureWorker()
  if (!worker) return Promise.reject(new Error('graph layout worker unavailable'))
  return new Promise<LayoutPoint[]>((resolve, reject) => {
    workerWaiters.set(task.key, { resolve, reject })
    try {
      worker.postMessage(task)
    } catch (error) {
      // 结构化克隆失败之类：撤回登记，交给调用方回退
      workerWaiters.delete(task.key)
      reject(error)
    }
  })
}

/**
 * 卸载时回收 Worker。在飞的布局以「取消」收场：既不退回主线程重算（那正是 Worker 要避免的
 * 阻塞），也不会把 Promise 永远悬着 —— 调用方拿到的是一份初值坐标。
 */
export function disposeLayoutWorker(): void {
  layoutWorker?.terminate()
  layoutWorker = null
  for (const [, waiter] of workerWaiters) waiter.reject(ABORTED)
  workerWaiters.clear()
}
