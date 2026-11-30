/**
 * 布局参数与迭代档位（原 `graph-layout.ts` 第 36–156 行）。
 *
 * 阈值与档位只写在这里 —— 否则「多少节点开始走 Worker」「多少节点用 Barnes-Hut」
 * 这类数字会在两处各存一份然后慢慢跑偏。
 *
 * @module graph-layout-params
 */
import { DEFAULT_GRAPH_SETTINGS, GRAPH_FORCE_FACTOR_MAX, GRAPH_FORCE_FACTOR_MIN, type GraphSettings } from './graph-model.ts'

/** 画布坐标。与旧 ECharts 画布共用同一份 localStorage 形状（{id: {x, y}}）。 */
export interface GridPos { x: number; y: number }

/**
 * ≥ 该节点数才走 Worker。
 *
 * 阈值是「什么时候值得付通讯成本」的分界，不是技术限制。2026-10-11 本机实测
 * （每节点连到后面 4 个的环形稠密图，冷算含首布局）：
 *
 * | 节点 | 冷算 | 每节点 |
 * |---|---|---|
 * | 50  | 8ms   | 0.169ms |
 * | 100 | 28ms  | 0.276ms |
 * | 200 | 45ms  | 0.226ms |
 * | 300 | 40ms  | 0.134ms |
 * | 400 | 55ms  | 0.139ms |
 * | 600 | 93ms  | 0.154ms |
 * | 800 | 100ms | 0.125ms |
 *
 * 两个读数纠正了原来的写法：
 *  · 「200 以下只占几毫秒」是错的 —— 200 实测 45ms。45ms 仍在用户感知不到的量级，
 *    所以阈值本身不用动，但理由必须按实测写；
 *  · **没有悬崖**：每节点成本随节点数不升反降（迭代分档在起作用），800 节点也只 100ms。
 *    所以「再大就要切增量」这一步不存在 —— 该切的时候早就切到这里了。
 *    增量本身另有一条路：`loadSavedPositions` 把历史坐标当初值（见 runLayout）。
 */
export const WORKER_NODE_THRESHOLD = 200

/** 四叉树近似斥力的启用门槛：节点太少时 O(n²) 直接算更快，树本身也有开销。 */
export const BARNES_HUT_MIN_NODES = 50

/** FA2 的基准刻度：所有滑块都在这个基准上做倍数（默认参数 = 基准，手感等同旧画布）。 */
const BASE_SCALING_RATIO = 100
const BASE_GRAVITY = 1
const BARNES_HUT_THETA = 0.5

/**
 * 迭代次数分档（沿用参考实现 llm_wiki graph-view 的档位）。
 * 节点越多单轮越贵，总耗时靠迭代数压住；单调不增，spec 锁的是这条与各档边界。
 */
export function layoutIterations(nodeCount: number): number {
  if (nodeCount > 2500) return 28
  if (nodeCount > 1200) return 40
  if (nodeCount > 600) return 65
  if (nodeCount > 250) return 90
  return 140
}

/**
 * 参数微调与结构变化的“热启动”迭代数。
 *
 * 这类布局从当前坐标出发，不需要像首次布局那样跑满收敛轮数；减少到约三分之一后，
 * 290 节点量级通常能在十几毫秒内算完，滑杆停止时不会先卡一下再瞬移。用户点击
 * 「重新布局」仍走完整 `layoutIterations`，两套语义互不混淆。
 * @param nodeCount - 参与力导向的节点数。
 * @returns 热启动迭代数。
 */
export function warmLayoutIterations(nodeCount: number): number {
  if (nodeCount > 2500) return 12
  if (nodeCount > 1200) return 16
  if (nodeCount > 600) return 20
  if (nodeCount > 250) return 28
  if (nodeCount > 120) return 36
  return 48
}

/** 滑块值 → 相对默认设置的倍数（NaN/缺失按默认处理，免得把 NaN 喂进 FA2 直接抛错）。 */
export function forceFactor(value: number, base: number): number {
  if (!Number.isFinite(value) || !(base > 0)) return 1
  return Math.min(GRAPH_FORCE_FACTOR_MAX, Math.max(GRAPH_FORCE_FACTOR_MIN, value / base))
}

/** 节点越多越要铺开（与旧 ECharts 版的 density 同口径：120 节点为 1 倍）。 */
export function densityScale(nodeCount: number): number {
  return 1 + Math.log2(Math.max(1, nodeCount / 120))
}

/**
 * 力度滑块 → FA2 的数值档位。返回值只含数字，布尔开关由 assignLayout 补齐
 * （装不下布尔值，而签名必须是数字表）。
 *
 * 键**具名**而不是 `Record<string, number>`：后者在 `noUncheckedIndexedAccess` 下让每个消费方
 * 都把一定存在的键读成 `number | undefined`，于是数值比较只能靠兜底糊 —— 而这里兜什么都是假的，
 * 五个键在下面的字面量里逐个算出来，少一个就是编译不过。
 *
 * FA2 的物理量（见 graphology-layout-forceatlas2/iterate.js）：
 *   斥力 ∝ scalingRatio；强引力模式下引力 = mass × gravity；边长 ≈ √(scalingRatio × m₁m₂ / 边权影响)。
 * 所以：斥力/间距/圈子分离/连线长度四档都乘进缩放比（越大越开），
 * 而「吸引力」反向除 —— 拉得越紧，连线越短、边长越短。
 */
// 用 type 而不是 interface：只有对象字面量类型能隐式满足 `Record<string, number>` 的索引签名，
// 换成 interface 会在下面喂给布局器的那一处报 TS2322（而那个接收方签名不该被放宽）。
export type Fa2Params = {
  scalingRatio: number
  gravity: number
  edgeWeightInfluence: number
  slowDown: number
  barnesHutTheta: number
}

export function fa2Settings(settings: GraphSettings, nodeCount: number): Fa2Params {
  const d = DEFAULT_GRAPH_SETTINGS
  const repulsionK = forceFactor(settings.forceRepulsion, d.forceRepulsion)
  const gapK = forceFactor(settings.nodeGap, d.nodeGap)
  const communityK = forceFactor(settings.communitySeparation, d.communitySeparation)
  const lengthK = forceFactor(settings.forceEdgeLength, d.forceEdgeLength)
  const attractionK = forceFactor(settings.forceAttraction, d.forceAttraction)
  const centripetalK = forceFactor(settings.forceCentripetal, d.forceCentripetal)
  return {
    scalingRatio:
      (BASE_SCALING_RATIO * densityScale(nodeCount) * repulsionK * gapK * communityK * lengthK) / attractionK,
    gravity: BASE_GRAVITY * centripetalK,
    // 边权影响的指数：本模块自己归一化边权（1~4），这里只用吸引力滑块调「强边拉多紧」
    edgeWeightInfluence: attractionK,
    // 节点越多越需要压住步长，否则大图来回震荡、迭代完还在抖
    slowDown: 1 + Math.log(Math.max(2, nodeCount)),
    barnesHutTheta: BARNES_HUT_THETA,
  }
}

/** FNV-1a 32 位哈希：只做摘要，不做安全边界 —— 碰撞的代价是「复用了上一次的坐标」。 */
