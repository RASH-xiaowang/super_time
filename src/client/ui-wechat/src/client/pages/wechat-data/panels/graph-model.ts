/**
 * 社交图谱数据模型(移植自 st_control wechat/graph/graphModel.ts 设计)
 * GraphSnapshot → 节点/边。特性:饱和度指数半径、加权标签传播社区检测、
 * 亲密度拉力(dist/strength 随消息量指数衰减)、以「我」为枢纽。
 *
 * 另含**知识图谱**（buildKnowledgeNetwork）：笔记节点 + `[[链接]]` 边 + 未解析目标的
 * stub 节点。**它的节点一律来自笔记库本身**（`wechat_notes.db`）：笔记 + 「被引用但
 * 还没写」的待补目标。曾经有过一个 `mode='fused'` 把来源会话（人/群）也叠进这张图，
 * 那会把通讯录数据混进知识图谱，已按产品要求移除 —— 别再加回来。
 *
 * 2026-11-29 拆成四份（M21 单文件上限 1000）：本文件只剩**出口**。
 * 类型 → `graph-model-types.ts`；标签/聚类 → `graph-model-labels.ts`；
 * 建图与查询 → `graph-model-build.ts`；知识图谱 → `graph-model-knowledge.ts`。
 * 下面逐个列举导出（**不用 `export *`**：子文件为跨模块复用多导出了内部名字，
 * 通配会把它们泄漏出去，改变本模块的导出面）。
 *
 * @module graph-model
 */
export {
  DEFAULT_GRAPH_SETTINGS,
  GRAPH_FORCE_CONTROLS,
  GRAPH_FORCE_FACTOR_MAX,
  GRAPH_FORCE_FACTOR_MIN,
  GRAPH_FORCE_KEYS,
  formatGraphForceMultiplier,
  graphForceMultiplier,
} from './graph-settings.ts'
export type {
  GraphForceControl,
  GraphForceKey,
  GraphSettings,
} from './graph-settings.ts'

export type {
  GNode,
  GEdgeKind,
  GEdgeRelation,
  GEdge,
  BuiltGraph,
  GraphKindCounts,
  GraphPairSourceCoverage,
  GraphClientDerivationCoverage,
  GraphBuildCoverage,
} from './graph-model-types.ts'

export {
  countByKind,
  ENTITY_KIND_LABEL,
  SELF_ID,
  COMMUNITY_COLORS,
  communityColor,
  EDGE_KIND_LABEL,
  edgeKindLabel,
  edgeRelationLabel,
  edgeDirectionSymbol,
  edgeRelationLines,
  firstCharKey,
  remarkStemKey,
  remarkLinkGroups,
  remarkParentKey,
  remarkIslandCounts,
  remarkIslandKey,
  linkRemarkClusters,
  detectCommunities,
  rawCandidateNodes,
  eligibleCandidateCount,
  defaultNodeLimit,
  CORE_NODE_CAP,
  coreNodeLimit,
} from './graph-model-labels.ts'

export {
  buildGraph,
  neighboursOf,
  localGraph,
  groupCommunities,
  connectedEdgesOf,
  sharedGroupNames,
} from './graph-model-build.ts'

export { buildKnowledgeNetwork } from './graph-model-knowledge.ts'
