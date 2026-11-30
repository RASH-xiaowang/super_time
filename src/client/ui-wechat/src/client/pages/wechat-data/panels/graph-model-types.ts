/**
 * 社交图谱的**类型面**：节点、边、关系、覆盖度。
 *
 * 从 `graph-model.ts`（2018 行）拆出（2026-11-29，M21 单文件上限 1000）。
 * 这里只放 `interface`/`type`，不 import 任何实现模块 —— 因此任何一层都可以引用它
 * 而不会把依赖带进来（`graph-model.ts` 用 `export type *` 原样转发）。
 *
 * @module graph-model-types
 */
import type { GraphCoverage } from '@deepseek-ai/dsh-wechat-data/types'

export interface GNode {
  id: string
  label: string
  kind: 'person' | 'group' | 'self' | 'note' | 'stub' | 'file' | 'section' | 'entity'
  /** 企业微信联系人的企业名称；不拼进 label，避免影响首字分组与社区聚类。 */
  enterpriseName?: string
  /** 公众号(gh_ 前缀)标记:详情/悬停显示「公众号」,「仅显示好友」时排除 */
  isOfficial?: boolean
  /** 消息量(亲密度代理);好友至少 100、非好友 80,叠加消息量 */
  weight: number
  radius: number
  /** 社区分组(-1=未分组中性灰;>=0 用 COMMUNITY_COLORS 取色) */
  community: number
  /** 亲密度拉力:消息量越高离「我」越近(people 模式) */
  intimacy?: number
  /** 好友/群友区分(悬停详情) */
  isFriend?: boolean
  /** 群成员数/共同成员数(群节点详情) */
  sharedCount?: number
  /** Group membership snapshot availability; unknown is not the same as zero. */
  membershipStatus?: 'known' | 'unknown'
  membersTotal?: number
  membersTruncated?: boolean
  /** 共同群 code 列表(详情展示共同群名) */
  groupCodes?: string[]
  /** 备注里的班级/批次键(宜州一中404);详情面板据此列出同班名册 */
  remarkGroup?: string
  /**
   * 知识库 stub:被 `[[目标]]` 引用、但没有对应笔记的节点。
   * 画布据此画虚线描边 + 半透明,提示「这里还缺一篇笔记」而不是当成错误。
   */
  stub?: boolean
  /** note 节点:被引用次数(反链),详情展示 */
  backLinks?: number
  /** note 节点:出链数 */
  outLinks?: number
  /** note 节点:来源会话 username(AI 问答沉淀)。仅用于「跳回来源聊天」的入口按钮，
   *  不作为图的节点 —— 人/群属通讯录数据，见 buildKnowledgeNetwork 的文件头约束。 */
  sourceUsername?: string
  /** note 节点:正文摘要(悬停详情) */
  excerpt?: string
  /** file 节点：扩展名 / 分块数 / 字数 / 解析状态（详情面板与悬停用）。 */
  fileMeta?: { ext: string; chunkCount: number; charCount: number; parseState: string }
  /** section 节点：出现过这一节的文件 id。跨文件同名才合并，所以这条列表
   *  就是「哪些资料讲的是同一块内容」，详情面板直接列出来。 */
  sectionFileIds?: number[]
  x: number
  y: number
  vx: number
  vy: number
  fx: number | null
  fy: number | null
}

export type GEdgeKind =
  | 'intimacy'
  | 'social'
  | 'common'
  | 'wiki'
  | 'source'
  | 'class'
  | 'initial'
  | 'contain'
  | 'mention'
  | 'suggest'
  | 'custom'

/**
 * 一条视觉边里承载的一种语义关系。
 *
 * 图上一个节点对只画一条线，避免物理仿真重复受力、详情 key 冲突和视觉双线；
 * 但同一对节点完全可能同时是「同群」「同班」「同首字」。这些语义不能像旧实现
 * 那样靠 `paired` 静默丢掉，因此聚合成关系明细。`source/target/bidirectional`
 * 是**这条关系自己的方向**，不是视觉边的主方向。
 */
export interface GEdgeRelation {
  kind: GEdgeKind
  /** 后端原始类型。未知类型归入 custom 时仍原样保留，避免信息损失。 */
  rawKind?: string
  /** 后端给出的可读关系名（如「同事」「同项目」）。 */
  label?: string
  source: string
  target: string
  bidirectional: boolean
  /** 聚合后的关系权重。同源重复记录按规则累加，推断重复不虚增。 */
  weight: number
  /** 合并了多少条原始关系记录。 */
  count: number
  /** 证据摘要（去重、有界），完整数量见 evidenceCount。 */
  evidence?: string[]
  evidenceCount?: number
  /** 关系来自后端观测边，还是客户端从节点字段推导。 */
  origin: 'backend' | 'derived'
  strength?: number
  dist?: number
}

export interface GEdge {
  source: string
  target: string
  weight: number
  dist: number
  /** 可选边强度(「我」的枢纽边随亲密度变化;普通边默认 1/min(度)) */
  strength?: number
  /** intimacy=我↔好友(消息量);social=好友/邀请/回复/提及/朋友圈/资金等直接互动;
   *  common=好友↔好友(共同群数);
   *  wiki=笔记↔笔记([[链接]]);source=笔记↔来源会话(**已停用**:随「节点只来自知识库」
   *  的约束一并删除,不再有任何产出方;保留枚举只是不动画布现有的取色分支);
   *  class=同备注编号(同班级/同批次,由用户自己的备注结构推得);
   *  initial=首字相同(网名/备注的第一个字符一样,见 firstCharKey);
   *  contain=文件↔章节(这一节确实在这份文件里,是**结构事实**,归观测层);
   *  mention=笔记↔文件(笔记标题作为连续子串出现在文件正文里,是**推断**,归推断层)。 */
  kind: GEdgeKind
  /** 双向连接:好友/群关系是互惠的,渲染时两端都显示箭头/参与邻居计算。 */
  bidirectional?: boolean
  /** 同一节点对聚合后的全部关系；第一项是决定线条样式的主关系。 */
  relations?: GEdgeRelation[]
  /** 关系种类数（不是线数）。 */
  relationCount?: number
  /** 至少含一条后端提供的观测边。 */
  authoritative?: boolean
}

export interface BuiltGraph {
  nodes: GNode[]
  edges: GEdge[]
  /** 社区数量(0=未分组全部) */
  communityCount: number
  /** 各类节点的个数（一次遍历数完，见 countByKind）—— 缺某种就是没出现过，不是 0。 */
  kindCounts: GraphKindCounts
  /** Visibility/truncation facts so a node limit is not mistaken for missing data. */
  coverage?: GraphBuildCoverage
}

/** 每种节点各多少个（缺某种就是 `undefined`，调用点自己按 0 处理）。 */
export type GraphKindCounts = Partial<Record<GNode['kind'], number>>

/**
 * One client-side pair source (common group or common member). Candidate counts
 * use every retained member; considered counts are the pair checks the bounded
 * fallback actually performed. This keeps a capped fallback auditable instead
 * of presenting a partial graph as complete.
 */
export interface GraphPairSourceCoverage {
  sources: number
  truncatedSources: number
  candidatePairs: number
  consideredPairs: number
  skippedPairs: number
}

/**
 * Machine-readable bounds for relations the client derives when an older or
 * incomplete backend snapshot has no authoritative edge for the pair.
 */
export interface GraphClientDerivationCoverage {
  pairMemberLimit: number
  pairWorkBudget: number
  pairWorkUsed: number
  pairWorkExhausted: boolean
  commonGroup: GraphPairSourceCoverage
  commonMember: GraphPairSourceCoverage
  commonGeneratedPairs: number
  commonBelowThresholdPairs: number
  commonEmittedEdges: number
  commonMergedEdges: number
  commonSuppressedByAuthoritative: number
  commonDroppedByEdgeBudget: number
  intimacyGeneratedEdges: number
  intimacyEmittedEdges: number
  intimacyMergedEdges: number
  intimacySuppressedByAuthoritative: number
  intimacyDroppedByEdgeBudget: number
  truncated: boolean
}

export interface GraphBuildCoverage {
  candidateNodes: number
  retainedNodes: number
  droppedNodes: number
  droppedEdges: number
  droppedEdgeEndpoints: number
  /** Client-side fallback derivation bounds and authoritative suppression. */
  derived?: GraphClientDerivationCoverage
  /** Backend limits (pair budget, reply/@ window) retained for the UI audit line. */
  server?: GraphCoverage
}

/**
 * 一次遍历数出各类节点的个数（审计 P3-14）。
 *
 * 统计条原先在**每次渲染**里跑 7 遍 `nodes.filter(...).length` —— 每遍都新建一个数组，
 * 而渲染由选中、面板开合、悬停这些与计数无关的动作触发。节点上限是几百到上千的量，
 * 于是"动一下鼠标就分配七份临时数组"。收成一次 `for` 之后口径也只有一份：
 * 「笔记数」这种数字在两处显示时必须同源，散着的 filter 串正是它们悄悄分叉的地方。
 */
