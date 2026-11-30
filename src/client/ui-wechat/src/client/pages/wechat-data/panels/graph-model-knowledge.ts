/**
 * **知识图谱**：笔记节点 + `[[链接]]` 边 + 未解析目标的 stub 节点。
 *
 * 从 `graph-model.ts`（1774 行）拆出（2026-11-29，M21 单文件上限 1000）。
 *
 * ⚠️ 节点一律来自笔记库本身（`wechat_notes.db`）。曾经有过一个 `mode='fused'`
 * 把来源会话（人/群）也叠进这张图，那会把通讯录数据混进知识图谱，已按产品要求移除
 * —— 别再加回来。
 *
 * @module graph-model-knowledge
 */
import type { KnowledgeSnapshot } from '../types.ts'
import { edgeHeadroom } from './graph-budget.ts'
import type { GraphSettings } from './graph-settings.ts'
import type { BuiltGraph, GEdge, GNode } from './graph-model-types.ts'
import { radiusByLinks } from './graph-model-build.ts'
import {
  ENTITY_KIND_LABEL,
  countByKind,
  detectCommunities,
  firstCharKey,
  radiusBySqrt,
} from './graph-model-labels.ts'

export function buildKnowledgeNetwork(
  knowledge: KnowledgeSnapshot | null,
  s: GraphSettings,
): BuiltGraph {
  if (!knowledge) return { nodes: [], edges: [], communityCount: 0, kindCounts: {} }

  const noteNodes: GNode[] = knowledge.notes.map(n => {
    const links = n.outLinks + n.backLinks
    return {
      id: 'note:' + n.id,
      label: n.title,
      kind: 'note' as const,
      // weight 沿用好友侧的语义(消息量→亲密度)，这里换成「连接度」。
      weight: 100 + Math.min(links * 20, 900),
      radius: radiusByLinks(links),
      community: -1,
      backLinks: n.backLinks,
      outLinks: n.outLinks,
      ...(n.sourceUsername ? { sourceUsername: n.sourceUsername } : {}),
      ...(n.excerpt ? { excerpt: n.excerpt } : {}),
      x: 0, y: 0, vx: 0, vy: 0, fx: null as number | null, fy: null as number | null,
    }
  })

  // stub 不参与 nodeLimit 截断：它是「缺口提示」，数量本就很少，截掉就失去意义。
  const stubNodes: GNode[] = knowledge.stubs.map(st => ({
    id: 'kb:' + st.key,
    label: st.label,
    kind: 'stub' as const,
    stub: true,
    weight: 40 + Math.min(st.refCount * 20, 200),
    radius: 12,
    community: -1,
    backLinks: st.refCount,
    excerpt: `被 ${st.refCount} 处引用，尚无同名笔记`,
    x: 0, y: 0, vx: 0, vy: 0, fx: null as number | null, fy: null as number | null,
  }))

  // ── 文档实体层 ─────────────────────────────────────────────
  // `?? []` 不是防御性冗余，而是**必须**：首帧读的是 localStorage 里的渲染缓存
  // （`kbCacheKey('kb-graph', kbId)`），而那份缓存可能是这次改动之前写下的、
  // 根本没有 docFiles 的旧形状。类型上它是必填的，运行期却会缺 —— 不兜就是整张图崩。
  const fileNodes: GNode[] = (knowledge.docFiles ?? []).map(f => ({
    id: 'file:' + f.id,
    label: f.label,
    kind: 'file' as const,
    // 半径按分块数走：分块多=这份资料长=信息量大，与笔记侧「按链接数」同一手感。
    weight: 100 + Math.min(f.chunkCount * 20, 900),
    radius: radiusByLinks(f.chunkCount),
    community: -1,
    outLinks: f.chunkCount,
    fileMeta: { ext: f.ext, chunkCount: f.chunkCount, charCount: f.charCount, parseState: f.parseState },
    x: 0, y: 0, vx: 0, vy: 0, fx: null as number | null, fy: null as number | null,
  }))
  const sectionNodes: GNode[] = (knowledge.docSections ?? []).map(st => ({
    id: 'doc:' + st.key,
    label: st.label,
    kind: 'section' as const,
    weight: 40 + Math.min(st.occurrences * 20, 200),
    radius: 12,
    community: -1,
    backLinks: st.occurrences,
    sectionFileIds: st.files.map(f => f.id),
    excerpt: st.files.length > 1
      ? `${st.files.length} 份文件里都有这一节 · 共出现 ${st.occurrences} 次`
      : `出现 ${st.occurrences} 次`,
    x: 0, y: 0, vx: 0, vy: 0, fx: null as number | null, fy: null as number | null,
  }))

  /**
   * 推断层的实体节点（`ent:<key>`）。与上面的章节节点**不同源**：
   * 章节是「文档里确实有这么一节」（观测），实体是「模型说这份文件里提到了它」（推断）。
   * 所以它排在文档族最后、额度最少，且连到它的边一律虚线。
   */
  const entityNodes: GNode[] = (knowledge.docEntities ?? []).map(en => ({
    id: 'ent:' + en.key,
    label: en.label,
    kind: 'entity' as const,
    weight: 30 + Math.min(en.occurrences * 15, 150),
    radius: 10,
    community: -1,
    backLinks: en.occurrences,
    sectionFileIds: en.files.map(f => f.id),
    // 两个分支都必须以「模型推断」开头：详情里少说一次，跨文件实体就被读成
    // 「这几份文件里都写着它」—— 而这一层唯一比观测层弱的地方正是这句话。
    excerpt: (en.files.length > 1
      ? `模型推断 · ${en.files.length} 份文件里都抽到了它`
      : `模型推断的${ENTITY_KIND_LABEL[en.kind] ?? '实体'}`)
      + ` · 由 ${en.model || '未知模型'} 抽出`,
    x: 0, y: 0, vx: 0, vy: 0, fx: null as number | null, fy: null as number | null,
  }))

  const edges: GEdge[] = knowledge.edges.map(e => ({
    source: e.source,
    target: e.target,
    weight: e.weight,
    // [[链接]] 是有向语义关系，距离给固定基准，长度缩放交给仿真侧统一处理。
    dist: 150 / Math.sqrt(Math.max(e.weight, 1)),
    // 笔记↔笔记与笔记↔待补都走画布现有的 wiki 取色分支（改前 stub 边也叫 wiki，
    // 这里刻意不动，免得顺手动掉一处渲染口径）；文档层三类边是新分支。
    kind: e.kind === 'contain' ? 'contain' as const
      : e.kind === 'mention' ? 'mention' as const
        : e.kind === 'suggest' ? 'suggest' as const
          : 'wiki' as const,
    // mention 是笔记 ↔ 文件，suggest 是文件 ↔ 实体；两者都能从任一端互查，
    // 与 wiki 的单向引用不同，因此两端都画箭头。
    ...(e.kind === 'mention' || e.kind === 'suggest' ? { bidirectional: true } : {}),
  }))

  // 刻意**没有**「把来源会话拉进来」这一步（曾经有，见函数头注释）：
  // 人/群是通讯录数据，不属于知识库内容。
  const limit = Math.max(1, s.nodeLimit)
  const keptNotes = noteNodes.length > limit ? noteNodes.slice(0, limit) : noteNodes
  // 文档族只有笔记族一半的额度，且**排在笔记之后**：这一层是后加的，
  // 不能因为它把笔记节点挤出图。截断按权重降序，留下的总是这个库里最有内容的部分。
  const docLimit = Math.max(20, Math.floor(limit / 2))
  const byWeight = (list: GNode[]): GNode[] =>
    [...list].sort((a, b) => b.weight - a.weight).slice(0, docLimit)
  const keptFiles = fileNodes.length > docLimit ? byWeight(fileNodes) : fileNodes
  const keptSections = sectionNodes.length > docLimit ? byWeight(sectionNodes) : sectionNodes
  // 实体是**推断**，额度只给文档族的另一半：宁可图上少几个点，也不要让模型的一次
  // 幻觉把观测到的章节/文件挤出去。
  const entLimit = Math.max(10, Math.floor(docLimit / 2))
  const keptEntities = entityNodes.length > entLimit ? byWeight(entityNodes).slice(0, entLimit) : entityNodes
  const allNodes: GNode[] = [...keptNotes, ...stubNodes, ...keptFiles, ...keptSections, ...keptEntities]
  const ids = new Set(allNodes.map(n => n.id))

  // mention / suggest 两条边都是**推断层**：它们只能吃观测层用剩下的额度，
  // 绝不能把真实的 [[链接]] 挤掉。这条纪律与社交侧同源（见 graph-budget.ts 的 edgeHeadroom），
  // 后果也实测过 —— 推断边填满额度时，被裁掉的是真实观测到的关系。
  const observed = edges.filter(e => e.kind !== 'mention' && e.kind !== 'suggest')
  const headroom = edgeHeadroom(allNodes.length, observed.length)
  const inferred = edges.filter(e => e.kind === 'mention' || e.kind === 'suggest')
  const keptEdges = [...observed, ...inferred.slice(0, headroom)]
    .filter(e => ids.has(e.source) && ids.has(e.target))

  // 社区检测只喂笔记节点：stub 是缺口而非圈子成员，而文档节点是**资料**不是**圈子**，
  // 把「一份 PDF」分进某个圈子同样会产生误导 —— 让它保持中性灰。
  const communityCount = detectCommunities(keptNotes, keptEdges)
  return { nodes: allNodes, edges: keptEdges, communityCount, kindCounts: countByKind(allNodes) }
}

