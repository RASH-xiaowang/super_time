/**
 * 社交图谱的**建图与图查询**：`buildGraph`（快照 → 节点/边）与
 * `neighboursOf` / `localGraph` / `groupCommunities` / `connectedEdgesOf` /
 * `sharedGroupNames`。
 *
 * 从 `graph-model.ts`（1774 行）拆出（2026-11-29，M21 单文件上限 1000）。
 * 判据 `graph-initial.wiring.spec.ts` 与 `graph-class.wiring.spec.ts` 读的就是这一份。
 *
 * @module graph-model-build
 */
import {
  BACKEND_EDGE_TYPE_LABEL,
  CLASS_ANCHORS,
  CLIENT_COMMON_PAIR_MEMBER_LIMIT,
  CLIENT_COMMON_PAIR_WORK_BUDGET,
  COMMON_ISLAND_LIMIT,
  COMMON_THRESHOLD_TYPES,
  COMMUNITY_COLORS,
  DERIVED_BACKEND_EQUIVALENTS,
  DIRECTED_EDGE_KINDS,
  DIRECTED_RAW_TYPES,
  EDGE_KIND_ALIASES,
  FRIEND_BASE_WEIGHT,
  KNOWN_EDGE_KINDS,
  MAX_EDGE_EVIDENCE,
  NON_FRIEND_WEIGHT,
  OBSERVED_EDGE_KINDS,
  RELATION_KIND_RANK,
  REMARK_CLIQUE_LIMIT,
  SELF_ID,
  assignPersonIslands,
  combinationsOfTwo,
  communityColor,
  countByKind,
  detectCommunities,
  edgeDirectionSymbol,
  edgeKindLabel,
  edgeRelationLabel,
  edgeRelationLines,
  finiteNumber,
  firstCharKey,
  linkRemarkClusters,
  louvainCommunities,
  normalizeDirection,
  normalizeRawEdgeKind,
  pairKey,
  personWeight,
  radiusByIntimacy,
  radiusBySqrt,
  rawCandidateNodes,
  rawEdgeTypeKey,
  relationEvidence,
  remarkIslandCounts,
  remarkIslandKey,
  remarkLinkGroups,
  remarkParentKey,
  remarkStemKey,
} from './graph-model-labels.ts'
import type {
  GraphBuildInput,
  PairBucket,
  RawGraphEdgeInput,
  RelationAddResult,
  RelationDraft,
  RelationRecord,
} from './graph-model-labels.ts'
import type { GraphSnapshot } from '@deepseek-ai/dsh-wechat-data/types'
import { edgeDensityCap, edgeHeadroom, OBSERVED_EDGE_CAP } from './graph-budget.ts'
import type { GraphSettings } from './graph-settings.ts'
import type {
  BuiltGraph,
  GEdge,
  GEdgeKind,
  GEdgeRelation,
  GNode,
  GraphBuildCoverage,
  GraphClientDerivationCoverage,
  GraphPairSourceCoverage,
} from './graph-model-types.ts'

export function buildGraph(env: GraphBuildInput | null, s: GraphSettings): BuiltGraph {
  if (!env) return { nodes: [], edges: [], communityCount: 0, kindCounts: {} }
  /**
   * 稳定 id 是边能落到正确节点的前提。后端正常不会重复，但缓存/合并快照可能重复；
   * 这里保留首条，避免 React key、布局表和边端点各自指向不同副本。
   */
  const selfNode = env.nodes.find(n => n.kind === 'self' && n.id === SELF_ID)
  const seenNodeIds = new Set<string>()
  const uniqueNodes: GraphBuildInput['nodes'] = []
  if (selfNode) {
    uniqueNodes.push(selfNode)
    seenNodeIds.add(selfNode.id)
  }
  for (const node of env.nodes) {
    if (!node.id || seenNodeIds.has(node.id)) continue
    seenNodeIds.add(node.id)
    uniqueNodes.push(node)
  }
  const normalizedEnv = { ...env, nodes: uniqueNodes }
  // 筛选口径与「默认节点上限 = 30%」共用 rawCandidateNodes（两处各写一份必然漂移）。
  const rawNodes = rawCandidateNodes(normalizedEnv, s)
  // 排序:好友优先(内部按共同群数),其后群友;再整体截前 nodeLimit(参考实现语义)
  const weightOf = (n: {
    msg_count?: number
    shared_count?: number
    group_count?: number
  }): number => Math.max(
    n.msg_count ?? 0,
    n.shared_count ?? 0,
    n.group_count ?? 0,
    1,
  )
  const rankNode = (a: (typeof rawNodes)[number], b: (typeof rawNodes)[number]): number => {
    const fa = s.mode === 'people' ? Number(a.is_friend === true) : 0
    const fb = s.mode === 'people' ? Number(b.is_friend === true) : 0
    if (fa !== fb) return fb - fa
    return weightOf(b) - weightOf(a) || a.id.localeCompare(b.id)
  }
  const rawById = new Map(rawNodes.map(node => [node.id, node]))
  const priorityIds = new Set<string>()
  // Backend edges are authoritative facts. Retain their endpoints before the
  // ordinary density ranking so a small node limit cannot silently erase a
  // group owner/member/reply edge.
  for (const raw of env.edges ?? []) {
    if (typeof raw.source !== 'string' || typeof raw.target !== 'string') continue
    if (rawById.has(raw.source)) priorityIds.add(raw.source)
    if (rawById.has(raw.target)) priorityIds.add(raw.target)
  }
  const priorityNodes = [...priorityIds]
    .map(id => rawById.get(id))
    .filter((node): node is (typeof rawNodes)[number] => node !== undefined)
    .sort(rankNode)
  const selected = new Map<string, (typeof rawNodes)[number]>()
  for (const node of [...priorityNodes, ...rawNodes.slice().sort(rankNode)]) {
    if (selected.size >= Math.max(0, s.nodeLimit)) break
    selected.set(node.id, node)
  }
  const top = [...selected.values()]
  const nodes: GNode[] = [
    ...(selfNode ? [{
      id: SELF_ID,
      label: selfNode.label || '我',
      kind: 'self' as const,
      weight: 0,
      radius: 16,
      community: -1,
      x: 0, y: 0, vx: 0, vy: 0, fx: null as number | null, fy: null as number | null,
    }] : []),
    ...top.map(n => ({
      id: n.id,
      label: n.label,
      kind: (n.kind === 'group' ? 'group' : 'person') as GNode['kind'],
      ...(n.enterpriseName ? { enterpriseName: n.enterpriseName } : {}),
      ...(n.kind === 'official' ? { isOfficial: true } : {}),
      weight: n.kind === 'group'
        ? Math.max(1, weightOf(n))
        : personWeight(n.is_friend === true, n.msg_count ?? 0),
      // 基础半径(不乘 nodeScale):节点大小作为外观参数,由画布侧统一应用
      radius: n.kind === 'group'
        ? radiusBySqrt(n.shared_count ?? 0, 8, 9, 18)
        : radiusByIntimacy(personWeight(n.is_friend === true, n.msg_count ?? 0)),
      community: -1,
      x: 0, y: 0, vx: 0, vy: 0, fx: null as number | null, fy: null as number | null,
      ...(n.msg_count !== undefined ? { intimacy: n.msg_count } : {}),
      ...(n.is_friend !== undefined ? { isFriend: n.is_friend } : {}),
      ...(n.shared_count !== undefined || n.member_count !== undefined ? { sharedCount: n.shared_count ?? n.member_count } : {}),
      ...(n.membership_status ? { membershipStatus: n.membership_status } : {}),
      ...(n.members_total !== undefined ? { membersTotal: n.members_total } : {}),
      ...(n.members_truncated !== undefined ? { membersTruncated: n.members_truncated } : {}),
      ...(n.group_codes && n.group_codes.length > 0 ? { groupCodes: n.group_codes } : {}),
      ...(n.remark_group ? { remarkGroup: n.remark_group } : {}),
    })),
  ]
  const visibleIds = new Set(nodes.map(n => n.id))
  const graphCoverage: GraphBuildCoverage = {
    candidateNodes: rawNodes.length,
    retainedNodes: top.length,
    droppedNodes: Math.max(0, rawNodes.length - top.length),
    droppedEdges: 0,
    droppedEdgeEndpoints: 0,
    derived: {
      pairMemberLimit: CLIENT_COMMON_PAIR_MEMBER_LIMIT,
      pairWorkBudget: CLIENT_COMMON_PAIR_WORK_BUDGET,
      pairWorkUsed: 0,
      pairWorkExhausted: false,
      commonGroup: {
        sources: 0,
        truncatedSources: 0,
        candidatePairs: 0,
        consideredPairs: 0,
        skippedPairs: 0,
      },
      commonMember: {
        sources: 0,
        truncatedSources: 0,
        candidatePairs: 0,
        consideredPairs: 0,
        skippedPairs: 0,
      },
      commonGeneratedPairs: 0,
      commonBelowThresholdPairs: 0,
      commonEmittedEdges: 0,
      commonMergedEdges: 0,
      commonSuppressedByAuthoritative: 0,
      commonDroppedByEdgeBudget: 0,
      intimacyGeneratedEdges: 0,
      intimacyEmittedEdges: 0,
      intimacyMergedEdges: 0,
      intimacySuppressedByAuthoritative: 0,
      intimacyDroppedByEdgeBudget: 0,
      truncated: false,
    },
  }
  const derivedCoverage = graphCoverage.derived!
  /**
   * 同一节点对只保留一条视觉边，但关系语义全部进入 `relations`。
   * 这同时解决旧实现的两个问题：
   *   · 后端带类型边被完全忽略；
   *   · `paired` 去重会让同群 + 同班 + 同首字的语义只剩最先插入的一种。
   */
  const pairBuckets = new Map<string, PairBucket>()
  const relationIdentity = (r: RelationDraft): string => JSON.stringify([
    r.kind,
    r.rawKind ?? '',
    r.label ?? '',
    r.source,
    r.target,
    r.bidirectional,
  ])

  const addRelation = (draft: RelationDraft): RelationAddResult => {
    if (!draft.source || !draft.target || draft.source === draft.target) {
      return { pairAdded: false, relationAdded: false, suppressedByAuthoritative: false }
    }
    if (!visibleIds.has(draft.source) || !visibleIds.has(draft.target)) {
      return { pairAdded: false, relationAdded: false, suppressedByAuthoritative: false }
    }
    const key = pairKey(draft.source, draft.target)
    let bucket = pairBuckets.get(key)
    const pairAdded = bucket === undefined
    if (!bucket) {
      bucket = {
        first: draft.source < draft.target ? draft.source : draft.target,
        second: draft.source < draft.target ? draft.target : draft.source,
        relations: new Map(),
      }
      pairBuckets.set(key, bucket)
    }

    if (draft.origin === 'derived') {
      const equivalents = DERIVED_BACKEND_EQUIVALENTS[draft.kind]
      if (equivalents) {
        for (const relation of bucket.relations.values()) {
          if (
            relation.origin === 'backend'
            && (relation.rawKind === undefined || equivalents.has(relation.rawKind))
          ) {
            return { pairAdded: false, relationAdded: false, suppressedByAuthoritative: true }
          }
        }
      }
    }

    // 无向关系反向重复上报要合并，但有向关系必须保留 A→B 与 B→A 两条语义。
    const identityDraft: RelationDraft = draft.bidirectional
      ? {
          ...draft,
          source: draft.source < draft.target ? draft.source : draft.target,
          target: draft.source < draft.target ? draft.target : draft.source,
        }
      : draft
    const ident = relationIdentity(identityDraft)
    const existing = bucket.relations.get(ident)
    const weight = Math.max(0, finiteNumber(draft.weight, 1))
    const recordCount = Math.max(1, Math.round(finiteNumber(draft.recordCount, 1)))
    const evidence = [...new Set(draft.evidence ?? [])].filter(Boolean).slice(0, MAX_EDGE_EVIDENCE)
    const evidenceCount = Math.max(
      evidence.length,
      draft.evidenceCount ?? 0,
    )
    if (!existing) {
      bucket.relations.set(ident, {
        kind: draft.kind,
        ...(draft.rawKind ? { rawKind: draft.rawKind } : {}),
        ...(draft.label ? { label: draft.label } : {}),
        source: draft.source,
        target: draft.target,
        bidirectional: draft.bidirectional,
        weight,
        count: recordCount,
        ...(evidence.length > 0 ? { evidence } : {}),
        ...(evidenceCount > 0 ? { evidenceCount } : {}),
        origin: draft.origin,
        ...(draft.strength !== undefined ? { strength: draft.strength } : {}),
        ...(draft.dist !== undefined ? { dist: draft.dist } : {}),
      })
      return { pairAdded, relationAdded: true, suppressedByAuthoritative: false }
    }

    // 同一关系重复上报：权重可累加；后端观测覆盖客户端推导时以观测为准，避免双计。
    if (existing.origin === 'backend' && draft.origin === 'backend') {
      existing.weight += weight
    } else if (existing.origin !== 'backend' && draft.origin === 'backend') {
      existing.origin = 'backend'
      existing.weight = Math.max(existing.weight, weight)
    } else if (existing.origin !== draft.origin) {
      existing.weight = Math.max(existing.weight, weight)
    }
    existing.count += recordCount
    existing.evidenceCount = Math.max(
      existing.evidenceCount ?? existing.evidence?.length ?? 0,
      (existing.evidenceCount ?? 0) + evidenceCount,
    )
    if (evidence.length > 0) {
      const merged = [...(existing.evidence ?? [])]
      const seen = new Set(merged)
      for (const item of evidence) {
        if (seen.has(item) || merged.length >= MAX_EDGE_EVIDENCE) continue
        seen.add(item)
        merged.push(item)
      }
      if (merged.length > 0) existing.evidence = merged
    }
    if (draft.strength !== undefined) {
      existing.strength = Math.max(existing.strength ?? 0, draft.strength)
    }
    if (draft.dist !== undefined && existing.dist === undefined) existing.dist = draft.dist
    return { pairAdded: false, relationAdded: false, suppressedByAuthoritative: false }
  }

  // ① 后端观测边优先消费。旧实现完全忽略 env.edges；这里不依赖 group_codes 再猜一遍。
  const authoritativeCommonPairs = new Set<string>()
  const authoritativeIntimacyPairs = new Set<string>()
  for (const raw of env.edges ?? []) {
    if (!raw || typeof raw.source !== 'string' || typeof raw.target !== 'string') continue
    if (!visibleIds.has(raw.source) || !visibleIds.has(raw.target)) {
      graphCoverage.droppedEdgeEndpoints += 1
      continue
    }
    const info = normalizeRawEdgeKind(raw)
    const weight = Math.max(0, finiteNumber(raw.weight, 1))
    const rawType = rawEdgeTypeKey(raw)
    if (info.kind === 'common' && COMMON_THRESHOLD_TYPES.has(rawType) && weight < s.minCommon) continue
    if (info.kind === 'common' && (rawType === '' || DERIVED_BACKEND_EQUIVALENTS.common?.has(rawType))) {
      authoritativeCommonPairs.add(pairKey(raw.source, raw.target))
    }
    if (info.kind === 'intimacy' && (rawType === '' || DERIVED_BACKEND_EQUIVALENTS.intimacy?.has(rawType))) {
      authoritativeIntimacyPairs.add(pairKey(raw.source, raw.target))
    }
    const dir = normalizeDirection(raw, info.kind)
    const evidence = relationEvidence(raw)
    const evidenceTotal = Math.max(
      evidence.count,
      typeof raw.evidence === 'string' ? 1 : raw.evidence?.length ?? 0,
      raw.evidences?.length ?? 0,
      finiteNumber(raw.evidence_count, 0),
    )
    addRelation({
      ...info,
      ...dir,
      weight,
      origin: 'backend',
      ...(evidence.values.length > 0 ? { evidence: evidence.values } : {}),
      ...(evidenceTotal > 0 ? { evidenceCount: evidenceTotal } : {}),
      ...(raw.strength !== undefined ? { strength: finiteNumber(raw.strength, 0) } : {}),
      ...(raw.dist !== undefined ? { dist: finiteNumber(raw.dist, 0) } : {}),
      recordCount: Math.max(1, Math.round(finiteNumber(raw.count, 1))),
    })
  }

  // ② 客户端兼容推导：people=共同群数交集；groups=共同成员数交集。
  const byGroup = new Map<string, string[]>()
  const byMember = new Map<string, string[]>()
  for (const n of top) {
    if (s.mode === 'people' || s.mode === 'all') {
      for (const c of n.group_codes ?? []) {
        let arr = byGroup.get(c)
        if (!arr) { arr = []; byGroup.set(c, arr) }
        arr.push(n.id)
      }
    }
    if (s.mode === 'groups' || s.mode === 'all') {
      for (const m of n.shared_members ?? []) {
        let arr = byMember.get(m.username)
        if (!arr) { arr = []; byMember.set(m.username, arr) }
        arr.push(n.id)
      }
    }
  }
  /*
   * 每群/每成员仍保留前 80 人，避免大群全配对造成 O(G²) 卡顿；但人员上限和
   * 全局 pair-work 预算都写入 coverage。后端已有同义权威关系时不再生成客户端
   * 副本，既避免重复边，也让“权威数据覆盖了多少推导”可审计。
   */
  interface CommonPairAccumulator { first: string; second: string; weight: number; evidence: Set<string>; guaranteed: boolean }
  const commonPairs = new Map<string, CommonPairAccumulator>()
  const addDerivedPairs = (
    rawList: readonly string[],
    evidence: string,
    sourceCoverage: GraphPairSourceCoverage,
  ): void => {
    const list = [...new Set(rawList)]
    if (list.length < 2) return
    sourceCoverage.sources += 1
    sourceCoverage.candidatePairs += combinationsOfTwo(list.length)
    const members = list.length > CLIENT_COMMON_PAIR_MEMBER_LIMIT
      ? list.slice(0, CLIENT_COMMON_PAIR_MEMBER_LIMIT)
      : list
    const guaranteed = members.length <= REMARK_CLIQUE_LIMIT
    let truncated = members.length < list.length
    pairLoop:
    for (let i = 0; i < members.length; i++) {
      const ai = members[i]
      if (!ai) continue
      for (let j = i + 1; j < members.length; j++) {
        const bj = members[j]
        if (!bj) continue
        if (derivedCoverage.pairWorkUsed >= CLIENT_COMMON_PAIR_WORK_BUDGET) {
          derivedCoverage.pairWorkExhausted = true
          truncated = true
          break pairLoop
        }
        derivedCoverage.pairWorkUsed += 1
        sourceCoverage.consideredPairs += 1
        const key = pairKey(ai, bj)
        if (authoritativeCommonPairs.has(key)) {
          derivedCoverage.commonSuppressedByAuthoritative += 1
          continue
        }
        const acc = commonPairs.get(key)
        if (acc) {
          acc.weight += 1
          acc.evidence.add(evidence)
          if (guaranteed) acc.guaranteed = true
        } else {
          commonPairs.set(key, {
            first: ai < bj ? ai : bj,
            second: ai < bj ? bj : ai,
            weight: 1,
            evidence: new Set([evidence]),
            guaranteed,
          })
        }
      }
    }
    if (truncated) sourceCoverage.truncatedSources += 1
  }
  for (const [groupId, list] of byGroup) {
    addDerivedPairs(list, env.group_names?.[groupId] || groupId, derivedCoverage.commonGroup)
  }
  if (s.mode === 'groups' || s.mode === 'all') {
    for (const [memberId, list] of byMember) addDerivedPairs(list, memberId, derivedCoverage.commonMember)
  }
  for (const sourceCoverage of [derivedCoverage.commonGroup, derivedCoverage.commonMember]) {
    sourceCoverage.skippedPairs = Math.max(0, sourceCoverage.candidatePairs - sourceCoverage.consideredPairs)
  }
  const derivedCommon = [...commonPairs.values()]
    .filter((pair) => pair.weight >= s.minCommon)
    .sort((a, b) => Number(b.guaranteed) - Number(a.guaranteed) || b.weight - a.weight || a.first.localeCompare(b.first) || a.second.localeCompare(b.second))
  derivedCoverage.commonGeneratedPairs = derivedCommon.length
  derivedCoverage.commonBelowThresholdPairs = Math.max(0, commonPairs.size - derivedCommon.length)
  derivedCoverage.truncated = derivedCoverage.pairWorkExhausted
    || derivedCoverage.commonGroup.truncatedSources > 0
    || derivedCoverage.commonMember.truncatedSources > 0

  const observedCap = Math.min(OBSERVED_EDGE_CAP, edgeDensityCap(nodes.length))
  const addObservedDerived = (draft: RelationDraft, keep = false): RelationAddResult & { droppedByEdgeBudget: boolean } => {
    const key = pairKey(draft.source, draft.target)
    const cap = observedCap + (keep ? 400 : 0)
    if (!pairBuckets.has(key) && pairBuckets.size >= cap) {
      graphCoverage.droppedEdges += 1
      return {
        pairAdded: false,
        relationAdded: false,
        suppressedByAuthoritative: false,
        droppedByEdgeBudget: true,
      }
    }
    return { ...addRelation(draft), droppedByEdgeBudget: false }
  }

  // ③ 「我」→ 每个节点的亲密度连线(消息量→距离/强度指数衰减,参照参考实现 intimacyPull)
  if (selfNode) {
    for (const n of top) {
      const isGroup = n.kind === 'group'
      const w = isGroup
        ? Math.max(1, weightOf(n))
        : personWeight(n.is_friend === true, n.msg_count ?? 0)
      const t = 1 - Math.exp(-w / (isGroup ? 60 : 600))
      derivedCoverage.intimacyGeneratedEdges += 1
      if (authoritativeIntimacyPairs.has(pairKey(SELF_ID, n.id))) {
        derivedCoverage.intimacySuppressedByAuthoritative += 1
        continue
      }
      const messages = Math.max(0, Math.round(n.msg_count ?? 0))
      const result = addObservedDerived({
        source: SELF_ID, target: n.id, weight: Math.max(messages, 1), dist: 340 - t * 260, strength: 0.02 + t * 0.16,
        kind: 'intimacy', bidirectional: true, origin: 'derived', evidenceCount: 1,
        evidence: [isGroup ? `这个群里的消息 ${messages} 条` : `和我的消息 ${messages} 条`],
      })
      if (result.suppressedByAuthoritative) {
        derivedCoverage.intimacySuppressedByAuthoritative += 1
      } else if (result.droppedByEdgeBudget) {
        derivedCoverage.intimacyDroppedByEdgeBudget += 1
      } else if (result.relationAdded) {
        derivedCoverage.intimacyEmittedEdges += 1
      } else {
        derivedCoverage.intimacyMergedEdges += 1
      }
    }
  }
  for (const p of derivedCommon) {
    const result = addObservedDerived({
      source: p.first,
      target: p.second,
      weight: p.weight,
      dist: (s.mode === 'people' ? 200 : 220) / Math.sqrt(Math.max(p.weight, 1)),
      kind: 'common',
      bidirectional: true,
      origin: 'derived',
      evidence: [...p.evidence],
      evidenceCount: p.evidence.size,
    }, p.guaranteed)
    if (result.suppressedByAuthoritative) {
      derivedCoverage.commonSuppressedByAuthoritative += 1
    } else if (result.droppedByEdgeBudget) {
      derivedCoverage.commonDroppedByEdgeBudget += 1
    } else if (result.relationAdded) {
      derivedCoverage.commonEmittedEdges += 1
    } else {
      derivedCoverage.commonMergedEdges += 1
    }
  }

  // ── 推断层（虚线）：同备注编号(class) 与 首字相同(initial) 共用同一套机制 ─────────
  // 两类都停在「锚点生成树 + 按余量截断」，而不是完全图。首字层实测：默认视图同首字组
  // 34 个、候选点对 1534 条，而**未被使用的余量只有 224 条**（见 graph-budget 的 edgeHeadroom）
  // —— 完全图根本画不下，硬画就会按分桶把「共同群」这类真实观测边挤掉。
  const degOf = new Map<string, number>()
  for (const bucket of pairBuckets.values()) {
    degOf.set(bucket.first, (degOf.get(bucket.first) ?? 0) + 1)
    degOf.set(bucket.second, (degOf.get(bucket.second) ?? 0) + 1)
  }
  /** 一对节点只占一个视觉槽位；不同推断关系的语义仍会合并进该槽位。 */
  const pairHasRelation = (key: string, kind: GEdgeKind): boolean => {
    const bucket = pairBuckets.get(key)
    if (!bucket) return false
    for (const relation of bucket.relations.values()) {
      if (relation.kind === kind) return true
    }
    return false
  }
  /** 已经有「首字边」的节点：只用于 `coverAll` 的兜底扫描。 */
  const initialCovered = new Set<string>()
  type InferredAddResult = 'added' | 'merged' | 'ignored'
  /**
   * 加一条推断关系（无向）。
   *
   * 返回 `added` 表示新增视觉点对，`merged` 表示该点对已有观测/其他关系但本次语义
   * 已成功并入，`ignored` 才是非法端点、自连、重复关系或额度已满。
   */
  const addInferred = (a: string, b: string, kind: 'class' | 'initial', note?: string): InferredAddResult => {
    if (!a || !b || a === b) return 'ignored'
    const key = pairKey(a, b)
    // 同备注的人必须连上。共同群点对会先把密度额度占满，班级边若守同一道上限就会整组消失。
    const cap = edgeDensityCap(nodes.length) + (kind === 'class' ? 800 : 0)
    if (!pairBuckets.has(key) && pairBuckets.size >= cap) return 'ignored'
    const result = addRelation({
      source: a,
      target: b,
      weight: 1,
      dist: 200,
      kind,
      bidirectional: true,
      origin: 'derived',
      ...(note ? { evidence: [note], evidenceCount: 1 } : {}),
    })
    if (!result.relationAdded && !pairHasRelation(key, kind)) return 'ignored'
    if (kind === 'initial') {
      initialCovered.add(a)
      initialCovered.add(b)
    }
    return result.pairAdded ? 'added' : 'merged'
  }
  /**
   * 按 key 分组（只保留 ≥2 个成员的组），组内按「已有点度数」降序 ——
   * 度数高的人更可能是真枢纽（真的认识组里其他人）。
   * 组间顺序 = `top` 的遍历顺序（保持确定性，便于断言）。
   */
  const keyedGroups = (keyOf: (n: (typeof top)[number]) => string | undefined): string[][] => {
    const byKey = new Map<string, string[]>()
    for (const n of top) {
      const k = keyOf(n)
      if (!k) continue
      let arr = byKey.get(k)
      if (!arr) { arr = []; byKey.set(k, arr) }
      arr.push(n.id)
    }
    return [...byKey.values()]
      .filter(ids => ids.length >= 2)
      .map(ids => [...ids].sort((a, b) => (degOf.get(b) ?? 0) - (degOf.get(a) ?? 0) || a.localeCompare(b)))
  }
  /**
   * 锚点生成树：`n` 个成员恰好 `n-1` 条（锚点之间串成链 + 其余各挂到锚点），整组连通。
   * @param coverAll - 首选锚点已被**更强**的边（共同群/同班级）占用时，是否继续在组内另找搭档。
   *   首字层需要它：真机默认视图实测，只要不加这一层，34 个首字组里只有 **22 个**能靠
   *   首字边自己连通 —— 剩下的组里有人「这层一条线都没有」（他与组内某人的关系已经被
   *   更优先的边占了，于是那一条被去重掉）。`class` 层不用它：那边 `n-1` 是硬约束。
   * @returns 实际新增的**视觉边**条数；合并到已有点对的语义不占额度。
   */
  const addAnchorTree = (ids: string[], kind: 'class' | 'initial', coverAll = false, note?: string): number => {
    // 锚点数 ≥1 且 ≤ n-1：保证「锚之间串起来 + 其余各挂一条」正好是 n-1 条
    const anchors = ids.slice(0, Math.min(CLASS_ANCHORS, Math.max(1, ids.length - 1)))
    const before = pairBuckets.size
    for (let i = 1; i < anchors.length; i++) addInferred(anchors[0] as string, anchors[i] as string, kind, note)
    const rest = ids.slice(anchors.length)
    rest.forEach((id, i) => {
      const preferred = anchors[i % anchors.length] as string
      if (addInferred(preferred, id, kind, note) !== 'ignored') return
      if (!coverAll) return
      // 首选锚点已连通 → 依次试其余锚点
      for (let k = 1; k < anchors.length; k++) {
        if (addInferred(anchors[(i + k) % anchors.length] as string, id, kind, note) !== 'ignored') return
      }
    })
    // coverAll 兜底扫描：**锚点链本身也可能整条被更强边占掉**（真机实测：不加这一步，
    // 34 个首字组里只有 22 个能靠首字边自己连通，剩下 12 组里有人「这层一条线都没有」）。
    // 逐个补齐，让组内每个成员至少有一条蓝虚线。
    if (coverAll) {
      for (const id of ids) {
        if (initialCovered.has(id)) continue
        for (const other of ids) {
          if (other !== id && addInferred(other, id, kind, note) !== 'ignored') break
        }
      }
    }
    return pairBuckets.size - before
  }

  if (s.mode === 'people' && s.remarkClass) {
    linkRemarkClusters(
      top,
      (a, b, note) => { addInferred(a, b, 'class', note) },
      (ids, note) => { addAnchorTree(ids, 'class', false, note) },
    )
  }

  // 首字连边(initial)：先问余量，再决定生成多少 —— 额度来自 graph-budget（与绘制层同源）。
  if (s.mode === 'people' && s.firstChar) {
    const groups = keyedGroups(n => firstCharKey(n.label))
    // 余量 = 密度上限 − 已经真正产出的视觉边（后端观测 + 推导观测 + 班级层）。
    const headroom = edgeHeadroom(nodes.length, pairBuckets.size)
    let left = headroom
    // ① 生成树保底：每个首字组的成员至少有一条蓝虚线，且组内连通
    for (const ids of groups) {
      if (left <= 0) break
      left -= addAnchorTree(ids, 'initial', true)
    }
    // ② 余量回填：按「两端度数之和」降序补密，尽可能贴近「两两相连」的意图
    if (left > 0) {
      const cand: Array<{ a: string; b: string; score: number }> = []
      for (const ids of groups) {
        for (let i = 0; i < ids.length; i++) {
          for (let j = i + 1; j < ids.length; j++) {
            const a = ids[i] as string
            const b = ids[j] as string
            const key = pairKey(a, b)
            if (pairBuckets.has(key)) continue
            cand.push({ a, b, score: (degOf.get(a) ?? 0) + (degOf.get(b) ?? 0) })
          }
        }
      }
      cand.sort((x, y) => y.score - x.score || x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
      for (const c of cand) {
        if (left <= 0) break
        if (addInferred(c.a, c.b, 'initial') === 'added') left--
      }
    }
  }

  const relationRank = (r: GEdgeRelation): number =>
    (r.origin === 'backend' ? 0 : 10) + RELATION_KIND_RANK[r.kind]
  const observedRelation = (r: GEdgeRelation): boolean =>
    r.origin === 'backend' || OBSERVED_EDGE_KINDS.has(r.kind)
  const edges: GEdge[] = [...pairBuckets.values()].map((bucket) => {
    const relations = [...bucket.relations.values()].sort((a, b) =>
      relationRank(a) - relationRank(b)
      || b.weight - a.weight
      || edgeRelationLabel(a).localeCompare(edgeRelationLabel(b))
      || a.source.localeCompare(b.source)
      || a.target.localeCompare(b.target))
    const primary = relations[0]
    if (!primary) {
      throw new Error('graph edge bucket without relation')
    }
    const directedPairs = new Set(
      relations.filter(r => !r.bidirectional).map(r => JSON.stringify([r.source, r.target])),
    )
    const hasBothDirections = relations.some(r =>
      !r.bidirectional && directedPairs.has(JSON.stringify([r.target, r.source])))
    const bidirectional = relations.some(r => r.bidirectional) || hasBothDirections
    const source = primary.source
    const target = primary.target
    const fallbackDist = primary.kind === 'intimacy'
      ? 340
      : (s.mode === 'people' ? 200 : 220) / Math.sqrt(Math.max(primary.weight, 1))
    return {
      source,
      target,
      weight: Math.max(0, primary.weight),
      dist: Math.max(1, primary.dist ?? fallbackDist),
      kind: primary.kind,
      ...(bidirectional ? { bidirectional: true } : {}),
      relations,
      relationCount: relations.length,
      ...(relations.some(r => r.origin === 'backend') ? { authoritative: true } : {}),
      ...(primary.strength !== undefined ? { strength: primary.strength } : {}),
    }
  })
  edges.sort((a, b) =>
    Number(b.authoritative === true) - Number(a.authoritative === true)
    || Number((b.relations ?? []).some(observedRelation)) - Number((a.relations ?? []).some(observedRelation))
    || RELATION_KIND_RANK[a.kind] - RELATION_KIND_RANK[b.kind]
    || b.weight - a.weight
    || a.source.localeCompare(b.source)
    || a.target.localeCompare(b.target))

  // 社区检测跑在「共同群/共同成员/同班级」等无向结构边上；首字层刻意不参与，
  // 避免一个粗粒度首字把观测到的圈子结构带偏。
  const communityCount = detectCommunities(nodes, edges.filter(e => e.kind !== 'initial'))
  derivedCoverage.truncated = derivedCoverage.truncated
    || derivedCoverage.intimacyDroppedByEdgeBudget > 0
    || derivedCoverage.commonDroppedByEdgeBudget > 0
  return { nodes, edges, communityCount, kindCounts: countByKind(nodes), coverage: { ...graphCoverage, ...(normalizedEnv.coverage ? { server: normalizedEnv.coverage } : {}) } }
}

/** 节点邻居集合(悬停高亮用)。 */
export function neighboursOf(graph: BuiltGraph, id: string): Set<string> {
  const out = new Set<string>()
  for (const e of graph.edges) {
    if (e.source === id) out.add(e.target)
    else if (e.target === id) out.add(e.source)
  }
  return out
}

/** 局部子图:围绕 focusId 的 depth 跳邻域(深度过滤)。 */
export function localGraph(graph: BuiltGraph, focusId: string, depth: number): BuiltGraph {
  if (depth <= 0) return graph
  const seen = new Map<string, number>([[focusId, 0]])
  const stack = [focusId]
  while (stack.length > 0) {
    const id = stack.pop()
    if (id === undefined) continue
    const d = seen.get(id) ?? 0
    if (d >= depth) continue
    for (const e of graph.edges) {
      const other = e.source === id ? e.target : e.target === id ? e.source : null
      if (other === null || seen.has(other)) continue
      seen.set(other, d + 1)
      stack.push(other)
    }
  }
  const nodes = graph.nodes.filter(n => seen.has(n.id))
  const ids = new Set(nodes.map(n => n.id))
  const edges = graph.edges.filter(e => ids.has(e.source) && ids.has(e.target))
  return { nodes, edges, communityCount: graph.communityCount, kindCounts: countByKind(nodes) }
}

/** 圈子概览:按成员数降序分组(self 不参与、community < 0 排除)。 */
export function groupCommunities(graph: BuiltGraph): Array<{ id: number; members: GNode[] }> {
  const map = new Map<number, GNode[]>()
  for (const n of graph.nodes) {
    if (n.kind === 'self' || n.community < 0) continue
    const arr = map.get(n.community) ?? []
    arr.push(n)
    map.set(n.community, arr)
  }
  return [...map.entries()]
    .map(([id, members]) => ({ id, members }))
    .sort((a, b) => b.members.length - a.members.length)
}

/**
 * 与指定节点相连的边（按权重降序，含对端节点解析）。
 *
 * 默认返回全部：详情面板过去只取前 12 条却把结果长度标成「相连关系 (12)」，
 * 大群/高连接节点看起来像少了关系。显示层用可滚动区承载，不再从数据层静默截断。
 */
export function connectedEdgesOf(
  graph: BuiltGraph,
  nodeId: string,
  limit = Number.POSITIVE_INFINITY,
): Array<{ edge: GEdge; other: GNode | undefined }> {
  const byId = new Map(graph.nodes.map(n => [n.id, n]))
  const out = graph.edges
    .filter(e => e.source === nodeId || e.target === nodeId)
    .map(e => ({
      edge: e,
      other: byId.get(e.source === nodeId ? e.target : e.source),
    }))
    .sort((a, b) =>
      b.edge.weight - a.edge.weight
      || (b.edge.relationCount ?? 1) - (a.edge.relationCount ?? 1))
  return Number.isFinite(limit) ? out.slice(0, Math.max(0, limit)) : out
}

/** 共同群名（详情展示，群名缺失时回退 code）；默认返回全部，避免详情只显示前 6 个却无提示。 */
export function sharedGroupNames(
  n: GNode,
  groupNames: Record<string, string> | undefined,
  limit = Number.POSITIVE_INFINITY,
): string[] {
  const out = (n.groupCodes ?? [])
    .map(c => groupNames?.[c] || c)
  return Number.isFinite(limit) ? out.slice(0, Math.max(0, limit)) : out
}

/* rankNodes / communityOf 曾服务于已删除的 canvas 版图渲染器 graph-canvas.tsx(零引用),
   存活的 EchartsGraphCanvas 直接使用节点自带字段,故一并移除。 */

/* ── 知识图谱（知识网络）────────────────────────────────────────────────
 *
 * 与社交图谱分开构建、由面板按 variant 二选一：社交侧节点口径是「联系人/群/我」，
 * 知识侧是「笔记/未解析目标」。两者 id 空间不同（note:<id> / kb:<key> vs username / self）。
 *
 * 这里**没有「融合」档**：早先可以按笔记的 sourceUsername 把来源会话（人/群）拉进同一张图，
 * 但那是通讯录数据、不属于知识库内容。该模式已整体删除，图与社交快照彻底解耦 ——
 * `buildKnowledgeNetwork` 连参数都不再接收社交快照，从签名上杜绝再次混入。
 */

/** 知识节点半径:链接越多越大(复用好友侧的饱和度手感)。
 *  区间刻意比好友侧大：nodeScale 默认 0.4，若基数太小会被画布的 8px 下限压平，
 *  链接数不同的笔记就长得一样大、看不出结构。 */
export function radiusByLinks(links: number): number {
  return radiusBySqrt(links, 6, 16, 46)
}
