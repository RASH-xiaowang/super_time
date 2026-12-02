import type { GraphCoverage } from '@deepseek-ai/dsh-wechat-data/types'
/**
 * 社交图谱的**标签与聚类小工具**：实体/边类型的中文名、语义色、备注编号聚类、
 * 亲密度权重与半径换算。
 *
 * 从 `graph-model.ts` 拆出（2026-11-29）。这些都是纯函数/常量，不碰 GraphSnapshot，
 * 所以单独一份既好测也不会把建图逻辑带进来。
 *
 * @module graph-model-labels
 */
import type { GEdge, GEdgeKind, GEdgeRelation, GNode, GraphKindCounts } from './graph-model-types.ts'
import type { GraphSettings } from './graph-settings.ts'

export function countByKind(nodes: readonly Pick<GNode, 'kind'>[]): GraphKindCounts {
  const out: Record<string, number> = {}
  for (const n of nodes) out[n.kind] = (out[n.kind] ?? 0) + 1
  return out
}

/** 实体类别 → 中文。详情与气泡里要说「模型推断的人名」，而不是裸的 `person`。 */
export const ENTITY_KIND_LABEL: Record<string, string> = {
  person: '人名', org: '机构', product: '产品', place: '地名', topic: '主题词',
}

/** 「我」节点 id(与 host 一致) */
export const SELF_ID = 'self'

/**
 * 社区色盘：低饱和的灰绿、灰蓝、陶土，用来给圈子铺底，不给头像套鲜艳描边。
 * 未分组（-1）仍是中性灰。
 */
export const COMMUNITY_COLORS = [
  '#3f8f72', '#5d7ea6', '#b08a62', '#6e8f6a', '#8a739c',
  '#4e8c96', '#a36d62', '#7d8a58', '#6a7f99', '#9a7468',
]

/** 社区色:未分组(-1)→ 中性灰 */
export function communityColor(community: number): string {
  if (community < 0) return '#9aa0a6'
  const c = COMMUNITY_COLORS[community % COMMUNITY_COLORS.length]
  return c ?? '#9aa0a6'
}

/** 关系类型 → 中文。未知类型不伪装成「共同群」，详情会展示后端原值。 */
export const EDGE_KIND_LABEL: Record<GEdgeKind, string> = {
  intimacy: '亲密度',
  social: '社交互动',
  common: '共同群 / 共同成员',
  wiki: '笔记链接',
  source: '内容来源',
  class: '同备注编号',
  initial: '首字相同',
  contain: '文件包含章节',
  mention: '笔记标题被提及',
  suggest: '模型推断实体',
  custom: '其他关系',
}

/** 关系类型的中文名；运行期收到未知字符串时回退「其他关系」。 */
export function edgeKindLabel(kind: GEdgeKind): string {
  return EDGE_KIND_LABEL[kind] ?? EDGE_KIND_LABEL.custom
}

/**
 * 关系的可读名称。
 * @param relation - 聚合关系。
 * @returns 后端标签优先，否则使用内置中文类型名。
 */
export function edgeRelationLabel(relation: Pick<GEdgeRelation, 'kind' | 'label' | 'rawKind'>): string {
  const own = relation.label?.trim()
  if (own) return own
  const rawLabel = relation.rawKind ? BACKEND_EDGE_TYPE_LABEL[relation.rawKind] : undefined
  if (rawLabel) return rawLabel
  if (relation.kind === 'custom' && relation.rawKind) return relation.rawKind
  return EDGE_KIND_LABEL[relation.kind] ?? EDGE_KIND_LABEL.custom
}

/**
 * 视觉边的主方向符号。
 * @param edge - 聚合边。
 * @returns `↔` 双向、`⇄` 双向但由两条有向关系组成、`→` 单向。
 */
export function edgeDirectionSymbol(edge: Pick<GEdge, 'bidirectional' | 'relations'>): '↔' | '⇄' | '→' {
  const relations = edge.relations ?? []
  const hasUndirected = relations.some(r => r.bidirectional)
  if (hasUndirected) return '↔'
  if (edge.bidirectional) return '⇄'
  return '→'
}

/**
 * 展开一条视觉边里的全部语义，供详情 tooltip / 无障碍文本使用。
 * @param edge - 聚合边。
 * @param labelOf - 节点 id → 可读名称。
 * @returns 每种关系一行，含方向、权重、合并记录数与证据摘要。
 */
export function edgeRelationLines(
  edge: Pick<GEdge, 'relations'>,
  labelOf: (id: string) => string,
): string[] {
  if (!edge.relations || edge.relations.length === 0) return []
  return edge.relations.map((r) => {
    const arrow = r.bidirectional ? '↔' : '→'
    const count = r.count > 1 ? ` · ${r.count} 条记录` : ''
    const evidence = r.evidence && r.evidence.length > 0
      ? ` · 证据：${r.evidence.join('、')}${(r.evidenceCount ?? r.evidence.length) > r.evidence.length ? ` 等 ${r.evidenceCount ?? r.evidence.length} 项` : ''}`
      : ''
    return `${edgeRelationLabel(r)} · ${labelOf(r.source)} ${arrow} ${labelOf(r.target)} · 权重 ${r.weight}${count}${evidence}`
  })
}

/** 好友基准权重(消息量为 0 时仍可辨识),非好友较低 */
export const NON_FRIEND_WEIGHT = 80
export const FRIEND_BASE_WEIGHT = 100

/**
 * 同备注编号边(class)的「锚点数」:一个班里保留几个枢纽,其余成员各挂一条。
 *
 * 为什么不做完全图:真机实测 `宜州一中404` 一个班 43 人,完全图是 C(43,2)=**903** 条边,
 * 而默认视图的连线预算只有 nodeLimit×5 = 1250 条 —— 一个班就能吃掉 72% 的额度,
 * 把「共同群」这类真实观测到的关系挤掉(9 个班全量成对统计共 **1233** 条)。
 * 改成「锚点串成链 + 其余轮转挂到锚上」后边数恒为 人数−1(全部 9 个班合计 77 条),
 * 但整班仍然连通:力导向会把同班的人拉到一起,社区检测也能拿到这一层结构。
 * 想看全班名单走详情面板的「同班级」区块(那里给的是名册,不是边)。
 */
export const CLASS_ANCHORS = 3

/** 首字键前导垃圾：空白（含全角/零宽）+ 常见标点。 */
const LEAD_JUNK_RE = /^[\s\u3000\u200b-\u200f\ufeff\-_—–~～·、,，.。:：;；/|\\()（）[\]【】{}｛｝#*+"'“”‘’!！?？@&+]+/

/** 全角 ASCII → 半角；全角空格 → 半角空格（同形异宽只算一种写法）。 */
function foldWidth(ch: string): string {
  const c = ch.codePointAt(0) ?? 0
  if (c === 0x3000) return ' '
  if (c >= 0xff01 && c <= 0xff5e) return String.fromCodePoint(c - 0xfee0)
  return ch
}

/**
 * 首字键（`initial` 边层的分组依据）：取标签的**第一个字符**，相同即视为同类。
 *
 * 归一化只做「不改变语义」的三件事，其余一律不动：
 *   ① 去首尾空白；
 *   ② 去**前导**空白+标点 —— 否则「-张三」与「张三」会被拆成两组（同一个「张」）；
 *   ③ 全角 ASCII 折半角 + ASCII 小写 —— 「Ａlice」「Alice」是同一个首字，
 *      而把 `A`/`a` 当成两组会把同一批人拆开（真机全量库里 `A` 62 人 / `a` 79 人，
 *      折叠后合成 79 人一组，这显然才是「首字相同」想要的结果）；
 *   ④ 首字符是 emoji / 图案时继续往后取第一个实义字符 —— 否则 45 个互不相干的
 *      emoji 名会被归成「🔥 组」这种没有任何意义的簇。
 *
 * 刻意**不做**的事（做了就不是「第一个字符完全相同」了）：不取拼音、不切词、
 * 不合并同音字、不比较第二个字符。
 *
 * 与 `remarkClassKey` 的关系：那个是「前缀+编号」的**精确**结构（宜州一中404），
 * 这个是**粗粒度**的首字（宜）—— 所以首字组会把「宜州一中404」和「宜州一中1410」
 * 合成一组，也会把「物联本202」与「物联本201」合成一组。这是规则的必然结果，
 * 不是缺陷；两级关系各自独立可关。
 * @param label - 节点标签（备注 || 昵称 || wxid）。
 * @returns 首字键；标签为空、或去掉前导标点后为空时返回 `''`（该节点不参与首字层）。
 */
export function firstCharKey(label: string): string {
  const t = (label ?? '').trim().replace(LEAD_JUNK_RE, '')
  if (!t) return ''
  for (const ch of t) {
    // 首字符就是 emoji/图案时跳过它（见上文 ④）
    if (/\p{Extended_Pictographic}/u.test(ch) || /\p{Emoji_Presentation}/u.test(ch)) continue
    return foldWidth(ch).toLowerCase()
  }
  return ''
}

const REMARK_STEM_SPLIT = /[_—–\-|｜/／]+/

/**
 * 备注里用分隔符写下的单位。`法院_梧州万秀_会计小郭` → `法院_梧州万秀`。
 * 最后一段通常是人名，不拿来分组；没有分隔符的班级编号仍走 `remark_group`。
 * @param label - 节点上显示的备注或昵称。
 * @returns 至少两字的单位名；不像单位备注时返回空串。
 */
export function remarkStemKey(label: string): string {
  const parts = (label ?? '').trim().split(REMARK_STEM_SPLIT).map((part) => part.trim()).filter((part) => part !== '')
  if (parts.length < 2) return ''
  const stem = parts.slice(0, -1).join('_')
  const letters = stem.replace(/[\s\-_—–~～·、,，.。:：;；/|()（）【】#*+"'“”‘’]/g, '')
  if ([...letters].length < 2) return ''
  return stem
}

/** 同一备注分组里要连线的人。超过 80 人时按 id 取前 80，保证每次连的是同一批。 */
export function remarkLinkGroups<T extends { id: string }>(
  nodes: readonly T[],
  keyOf: (node: T) => string | undefined,
  limit = 80,
): Array<{ key: string; ids: string[] }> {
  const byKey = new Map<string, T[]>()
  for (const node of nodes) {
    const key = keyOf(node)?.trim() ?? ''
    if (key === '') continue
    const list = byKey.get(key)
    if (list) list.push(node)
    else byKey.set(key, [node])
  }
  const groups: Array<{ key: string; ids: string[] }> = []
  for (const [key, list] of byKey) {
    if (list.length < 2) continue
    const ranked = [...list].sort((a, b) => a.id.localeCompare(b.id))
    const ids = ranked.slice(0, limit).map((node) => node.id)
    if (ids.length >= 2) groups.push({ key, ids })
  }
  groups.sort((a, b) => a.key.localeCompare(b.key))
  return groups
}

/** 不超过这个人数的同班、同单位，每两个人都连一条线。再大就只连成一张能走到的网。 */
export const REMARK_CLIQUE_LIMIT = 8

/** 单位名的上一级。`工商银行_南宁分行` 与 `工商银行_玉林分行` 都归到「工商银行」；「法院」这种两字泛称不合并。 */
export function remarkParentKey(label: string): string {
  const stem = remarkStemKey(label)
  if (stem === '') return ''
  const head = stem.split('_')[0] ?? ''
  if (head === '' || head === stem || [...head].length < 4) return ''
  return head
}

export interface RemarkIslandCounts {
  group: Map<string, number>
  stem: Map<string, number>
  parent: Map<string, number>
}

/** 统计备注分组人数。父级只统计没有更具体分组的人，避免分行被并回总行。 */
export function remarkIslandCounts(nodes: readonly Pick<GNode, 'kind' | 'label' | 'remarkGroup'>[]): RemarkIslandCounts {
  const group = new Map<string, number>()
  const stem = new Map<string, number>()
  const looseParent = new Map<string, number>()
  for (const node of nodes) {
    if (node.kind !== 'person' && node.kind !== 'group') continue
    const grouped = node.remarkGroup?.trim() ?? ''
    if (grouped) group.set(grouped, (group.get(grouped) ?? 0) + 1)
    const stemmed = remarkStemKey(node.label)
    if (stemmed) stem.set(stemmed, (stem.get(stemmed) ?? 0) + 1)
  }
  for (const node of nodes) {
    if (node.kind !== 'person' && node.kind !== 'group') continue
    const grouped = node.remarkGroup?.trim() ?? ''
    if (grouped && (group.get(grouped) ?? 0) >= 2) continue
    const stemmed = remarkStemKey(node.label)
    if (stemmed && (stem.get(stemmed) ?? 0) >= 2) continue
    const parent = remarkParentKey(node.label)
    if (parent) looseParent.set(parent, (looseParent.get(parent) ?? 0) + 1)
  }
  return { group, stem, parent: looseParent }
}

/**
 * 这个人该进哪座备注岛。
 * 班级编号优先于单位，单位优先于上一级；单独一个人不占一座岛。
 */
export function remarkIslandKey(
  node: Pick<GNode, 'kind' | 'label' | 'remarkGroup'>,
  counts: RemarkIslandCounts,
): string {
  if (node.kind !== 'person' && node.kind !== 'group') return ''
  const grouped = node.remarkGroup?.trim() ?? ''
  if (grouped && (counts.group.get(grouped) ?? 0) >= 2) return grouped
  const stemmed = remarkStemKey(node.label)
  if (stemmed && (counts.stem.get(stemmed) ?? 0) >= 2) return stemmed
  const parent = remarkParentKey(node.label)
  if (parent && (counts.parent.get(parent) ?? 0) >= 2) return parent
  return ''
}

/**
 * 把同一备注分组连起来。
 * 小组两两相连；大组只建连通网，避免一个 40 人的班画出几百条线。
 */
export function linkRemarkClusters(
  nodes: ReadonlyArray<{ id: string; label: string; remark_group?: string }>,
  addPair: (a: string, b: string, note: string) => void,
  addTree: (ids: string[], note: string) => void,
): void {
  const link = (keyOf: (node: { id: string; label: string; remark_group?: string }) => string | undefined): void => {
    for (const group of remarkLinkGroups(nodes, keyOf)) {
      if (group.ids.length <= REMARK_CLIQUE_LIMIT) {
        for (let i = 0; i < group.ids.length; i++) {
          for (let j = i + 1; j < group.ids.length; j++) {
            const left = group.ids[i]
            const right = group.ids[j]
            if (left !== undefined && right !== undefined) addPair(left, right, group.key)
          }
        }
      } else {
        addTree(group.ids, group.key)
      }
    }
  }
  link((node) => node.remark_group)
  link((node) => (node.remark_group ? undefined : remarkStemKey(node.label)))
  link((node) => (node.remark_group ? undefined : remarkParentKey(node.label)))
}

/** 消息量(亲密度代理)→ 权重:好友至少 100、非好友 80,叠加消息量(上限 1000) */
export function personWeight(isFriend: boolean, msgCount: number): number {
  const base = isFriend ? FRIEND_BASE_WEIGHT : NON_FRIEND_WEIGHT
  return base + Math.min(msgCount / 10, 1000)
}

/** 饱和度指数半径:低值增长快、高值趋平;区间 5–34,消息量差异肉眼可辨 */
export function radiusByIntimacy(weight: number): number {
  const MIN_R = 5
  const MAX_R = 34
  const t = 1 - Math.exp(-weight / 200)
  return MIN_R + t * (MAX_R - MIN_R)
}

/** 平方根饱和度半径:value/divisor 归一后线性映射(群节点用) */
export function radiusBySqrt(value: number, divisor: number, min: number, max: number): number {
  const t = Math.min(Math.sqrt(Math.max(value, 0)) / divisor, 1)
  return min + t * (max - min)
}

/** 只靠共同群凑出来的一圈，超过这个人数就不再当成一座岛。 */
export const COMMON_ISLAND_LIMIT = 8

/**
 * 社交图谱的分组就是岛屿的名单。
 * 备注分组优先；没有备注时，直接来往成组，一小圈共同群也可以成组。
 * 太大的共同群不单独成岛，那些人也不再收成「其他」。
 */
export function assignPersonIslands(nodes: GNode[], edges: GEdge[]): number {
  const counts = remarkIslandCounts(nodes)
  const keys = nodes.map((node) => remarkIslandKey(node, counts))
  const parent = nodes.map((_, index) => index)
  const find = (index: number): number => {
    let cursor = index
    while (parent[cursor] !== cursor) cursor = parent[cursor] as number
    parent[index] = cursor
    return cursor
  }
  const unite = (left: number, right: number): void => {
    const a = find(left)
    const b = find(right)
    if (a !== b) parent[a] = b
  }
  const indexOf = new Map(nodes.map((node, index) => [node.id, index]))
  const free = (index: number): boolean => {
    const node = nodes[index]
    return !!node && node.kind !== 'self' && node.id !== SELF_ID && keys[index] === ''
  }
  for (const edge of edges) {
    if (edge.kind !== 'social') continue
    const a = indexOf.get(edge.source)
    const b = indexOf.get(edge.target)
    if (a === undefined || b === undefined || a === b || !free(a) || !free(b)) continue
    unite(a, b)
  }
  const socialRoot = parent.map((_, index) => find(index))
  const socialSize = new Map<number, number>()
  for (let index = 0; index < nodes.length; index++) {
    if (!free(index)) continue
    const root = socialRoot[index] ?? index
    socialSize.set(root, (socialSize.get(root) ?? 0) + 1)
  }
  for (const edge of edges) {
    if (edge.kind !== 'common') continue
    const a = indexOf.get(edge.source)
    const b = indexOf.get(edge.target)
    if (a === undefined || b === undefined || a === b || !free(a) || !free(b)) continue
    if ((socialSize.get(socialRoot[a] ?? a) ?? 1) > 1 || (socialSize.get(socialRoot[b] ?? b) ?? 1) > 1) continue
    unite(a, b)
  }
  const members = new Map<number, number[]>()
  for (let index = 0; index < nodes.length; index++) {
    if (!free(index)) continue
    const root = find(index)
    const list = members.get(root)
    if (list) list.push(index)
    else members.set(root, [index])
  }
  for (const node of nodes) node.community = -1
  const named = [...new Set(keys.filter((key) => key !== ''))].sort((a, b) => a.localeCompare(b))
  const namedId = new Map(named.map((key, index) => [key, index]))
  keys.forEach((key, index) => {
    const node = nodes[index]
    const id = namedId.get(key)
    if (node && id !== undefined) node.community = id
  })
  let next = named.length
  for (const [root, list] of members) {
    const first = list[0] ?? root
    const fromSocial = (socialSize.get(socialRoot[first] ?? first) ?? 1) > 1
    if (list.length < 2 || (!fromSocial && list.length > COMMON_ISLAND_LIMIT)) continue
    const id = next++
    for (const index of list) {
      const node = nodes[index]
      if (node) node.community = id
    }
  }
  return next
}

/**
 * 笔记和文档仍用模块度分圈。人的分组不走这里，避免共同群把不同单位粘成一座岛。
 */
export function louvainCommunities(nodes: GNode[], edges: GEdge[]): number {
  const structural = edges.filter((edge) => edge.kind !== 'initial' && edge.kind !== 'intimacy')
  const n = nodes.length
  const idx = new Map<string, number>(nodes.map((g, i) => [g.id, i]))
  const adj = new Map<number, Map<number, number>>()
  for (let i = 0; i < n; i++) adj.set(i, new Map())
  let m2 = 0
  for (const e of structural) {
    const a = idx.get(e.source)
    const b = idx.get(e.target)
    if (a === undefined || b === undefined || a === b) continue
    const nodeA = nodes[a]
    const nodeB = nodes[b]
    if (!nodeA || !nodeB) continue
    if (nodeA.kind === 'self' || nodeB.kind === 'self' || nodeA.id === SELF_ID || nodeB.id === SELF_ID) continue
    const wa = adj.get(a)
    const wb = adj.get(b)
    if (!wa || !wb) continue
    wa.set(b, (wa.get(b) ?? 0) + e.weight)
    wb.set(a, (wb.get(a) ?? 0) + e.weight)
    m2 += e.weight * 2
  }
  const comm = new Map<number, number>()
  const nodeW = new Map<number, number>()
  const commW = new Map<number, number>()
  for (let i = 0; i < n; i++) {
    comm.set(i, i)
    let w = 0
    for (const ew of adj.get(i)?.values() ?? []) w += ew
    nodeW.set(i, w)
    commW.set(i, w)
  }
  // 模块度增益:迁入目标社区的 ΔQ 符号比较(常量分母不影响选优)
  const dq = (i: number, target: number): number => {
    const from = comm.get(i) ?? -1
    if (from === target || m2 <= 0) return 0
    let kIn = 0
    for (const [j, ew] of adj.get(i) ?? new Map<number, number>()) {
      if (comm.get(j) === target) kIn += ew
    }
    return (kIn - ((nodeW.get(i) ?? 0) * (commW.get(target) ?? 0)) / m2) / m2
  }
  for (let pass = 0; pass < 30; pass++) {
    let moved = false
    for (let i = 0; i < n; i++) {
      let best = comm.get(i) ?? i
      let bestDq = 0
      for (const j of adj.get(i)?.keys() ?? []) {
        const cand = comm.get(j) ?? j
        if (cand === best) continue
        const d = dq(i, cand)
        if (d > bestDq) {
          bestDq = d
          best = cand
        }
      }
      const from = comm.get(i) ?? i
      if (best !== from) {
        comm.set(i, best)
        commW.set(from, (commW.get(from) ?? 0) - (nodeW.get(i) ?? 0))
        commW.set(best, (commW.get(best) ?? 0) + (nodeW.get(i) ?? 0))
        moved = true
      }
    }
    if (!moved) break
  }
  // 孤立节点标 -1。两个人的共同关系也算一个圈子，否则成对的人没有颜色、也不会被拉开。
  const memberCount = new Map<number, number>()
  for (let i = 0; i < n; i++) {
    const c = comm.get(i) ?? -1
    if ((nodeW.get(i) ?? 0) === 0) continue
    memberCount.set(c, (memberCount.get(c) ?? 0) + 1)
  }
  const remap = new Map<number, number>()
  let k = 0
  for (let i = 0; i < n; i++) {
    const g = nodes[i]
    if (!g) continue
    const c = comm.get(i) ?? -1
    if ((nodeW.get(i) ?? 0) === 0 || (memberCount.get(c) ?? 0) < 2) {
      g.community = -1
      continue
    }
    if (!remap.has(c)) remap.set(c, k++)
    g.community = remap.get(c) ?? -1
  }
  return k
}

/** 人按分组上岛；笔记和文档仍按模块度分圈。 */
export function detectCommunities(nodes: GNode[], edges: GEdge[]): number {
  if (nodes.length === 0) return 0
  if (nodes.some((node) => node.kind === 'person' || node.kind === 'group')) return assignPersonIslands(nodes, edges)
  return louvainCommunities(nodes, edges)
}

/**
 * 「总人数」口径：当前模式 + 过滤条件下**真正可能进图**的节点（不含群与「我」）。
 *
 * 必须与 `buildGraph` 的筛选完全一致（同一份实现），否则「节点上限默认 = 30%」
 * 会按「通讯录全量」算（3002）而不是「当前过滤下能显示的人」（如仅好友时 289），
 * 默认值恒大于可用节点数 ⇒ 等于没限制。默认画出有来往的核心圈，见 `coreNodeLimit`。
 */
export function rawCandidateNodes<T extends { kind: string; is_friend?: boolean }>(
  env: { nodes: ReadonlyArray<T> } | null | undefined,
  s: Pick<GraphSettings, 'mode' | 'friendsOnly'>,
): T[] {
  if (!env) return []
  return env.nodes.filter((n) => {
    if (s.mode === 'all') {
      // The mixed network is the only mode that can display real
      // person->group facts (owner, membership, invite, group activity).
      if (n.kind === 'self') return false
      if (n.kind === 'group') return true
      if (s.friendsOnly) return n.kind !== 'official' && n.is_friend === true
      return true
    }
    if (s.mode === 'people') {
      // 「仅显示好友」:排除群、公众号与未标记好友的联系人
      if (n.kind === 'group' || n.kind === 'self') return false
      if (s.friendsOnly) return n.kind !== 'official' && n.is_friend === true
      return true
    }
    return n.kind === 'group'
  })
}

/** 「总人数」= `rawCandidateNodes` 的长度（群模式则是群数）。 */
export function eligibleCandidateCount(
  env: { nodes: ReadonlyArray<{ kind: string; is_friend?: boolean }> } | null | undefined,
  s: Pick<GraphSettings, 'mode' | 'friendsOnly'>,
): number {
  return rawCandidateNodes(env, s).length
}

/**
 * 旧的「总人数 × 30%」。保留给仍要按比例估算的调用；社交图谱默认改走 {@link coreNodeLimit}。
 * @param totalPeople - 当前过滤下可进图的人数。
 * @returns 至少 1。
 */
export function defaultNodeLimit(totalPeople: number): number {
  return Math.max(1, Math.round(Math.max(0, totalPeople) * 0.3))
}

/** 头像预算内能看清的人数。核心圈超过这个数时，先画消息量最高的这部分。 */
export const CORE_NODE_CAP = 320

/**
 * 默认节点上限：有消息往来、或已经出现在观测边上的人全部画上。
 *
 * 没有来往的联系人留在图外，并由页面写明还藏着多少人。核心圈本身超过
 * {@link CORE_NODE_CAP} 时，只先画这么多，避免头像和力导向一起失控。
 * @param env - 图谱快照。节点需要 `id` / `msg_count`，边需要 `source` / `target`。
 * @param s - 当前模式与「仅好友」。
 * @returns 至少 1，不超过候选人数，也不超过 {@link CORE_NODE_CAP}。
 */
export function coreNodeLimit(
  env: {
    nodes: ReadonlyArray<{ id?: string; kind: string; is_friend?: boolean; msg_count?: number }>
    edges?: ReadonlyArray<{ source?: unknown; target?: unknown }>
  } | null | undefined,
  s: Pick<GraphSettings, 'mode' | 'friendsOnly'>,
): number {
  const candidates = rawCandidateNodes(env, s)
  if (candidates.length === 0) return 1
  const linked = new Set<string>()
  for (const edge of env?.edges ?? []) {
    if (typeof edge.source === 'string') linked.add(edge.source)
    if (typeof edge.target === 'string') linked.add(edge.target)
  }
  let core = 0
  for (const node of candidates) {
    const id = node.id ?? ''
    if ((node.msg_count ?? 0) > 0 || (id !== '' && linked.has(id))) core += 1
  }
  const size = core === 0 ? Math.min(candidates.length, 48) : core
  return Math.max(1, Math.min(candidates.length, size, CORE_NODE_CAP))
}

export interface RawGraphEdgeInput {
  source: string
  target: string
  weight: number
  /** 后端新增的带类型观测边字段；旧快照缺省时仍按无类型观测边处理。 */
  kind?: string
  type?: string
  relation?: string
  label?: string
  relation_label?: string
  bidirectional?: boolean
  directed?: boolean
  direction?: string
  strength?: number
  dist?: number
  evidence?: string | string[]
  evidences?: string[]
  evidence_details?: Array<{ source?: string; ref?: string; count?: number }>
  evidence_count?: number
  count?: number
}

export interface GraphBuildInput {
  nodes: Array<{
    id: string
    label: string
    kind: string
    enterpriseName?: string
    is_friend?: boolean
    msg_count?: number
    group_count?: number
    member_count?: number
    shared_count?: number
    membership_status?: 'known' | 'unknown'
    members_total?: number
    members_returned?: number
    members_truncated?: boolean
    group_codes?: string[]
    remark_group?: string
    shared_members?: Array<{ username: string; name: string; enterpriseName?: string; is_friend: boolean; msg_count: number }>
  }>
  edges: RawGraphEdgeInput[]
  group_names?: Record<string, string>
  coverage?: GraphCoverage
}

export interface RelationDraft {
  kind: GEdgeKind
  rawKind?: string
  label?: string
  source: string
  target: string
  bidirectional: boolean
  weight: number
  origin: GEdgeRelation['origin']
  evidence?: readonly string[]
  evidenceCount?: number
  strength?: number
  dist?: number
  recordCount?: number
}

export interface RelationRecord extends GEdgeRelation {
  strength?: number
  dist?: number
}

export interface PairBucket {
  first: string
  second: string
  relations: Map<string, RelationRecord>
}

export interface RelationAddResult {
  pairAdded: boolean
  relationAdded: boolean
  suppressedByAuthoritative: boolean
}

export const KNOWN_EDGE_KINDS = new Set<GEdgeKind>([
  'intimacy', 'social', 'common', 'wiki', 'source', 'class', 'initial', 'contain', 'mention', 'suggest', 'custom',
])

export const EDGE_KIND_ALIASES: Record<string, GEdgeKind> = {
  intimacy: 'intimacy',
  message: 'intimacy',
  chat: 'intimacy',
  direct_conversation: 'intimacy',
  common: 'common',
  common_group: 'common',
  group_conversation: 'common',
  group_membership: 'common',
  group_activity: 'common',
  shared_group: 'common',
  same_group: 'common',
  co_group: 'common',
  group: 'common',
  member: 'common',
  shared_member: 'common',
  common_member: 'common',
  group_owner: 'common',
  group_admin: 'common',
  friend: 'social',
  friend_request: 'social',
  invite: 'social',
  invitation: 'social',
  reply: 'social',
  quote_reply: 'social',
  mention_user: 'social',
  mention_member: 'social',
  at_user: 'social',
  call: 'social',
  moment_like: 'social',
  moment_comment: 'social',
  moment_reply: 'social',
  transfer: 'social',
  redpacket: 'social',
  wiki: 'wiki',
  link: 'wiki',
  source: 'source',
  provenance: 'source',
  class: 'class',
  school: 'class',
  batch: 'class',
  remark_class: 'class',
  initial: 'initial',
  first_char: 'initial',
  contain: 'contain',
  section: 'contain',
  mention: 'mention',
  suggest: 'suggest',
  entity: 'suggest',
}

/** 后端 GraphEdge.type → 中文关系名。未知扩展类型仍由 rawKind 原样保留。 */
export const BACKEND_EDGE_TYPE_LABEL: Record<string, string> = {
  friend: '好友',
  friend_request: '好友申请',
  direct_conversation: '单聊消息',
  group_conversation: '群聊消息',
  group_membership: '群成员',
  group_activity: '群内发言',
  group_owner: '群主',
  group_admin: '群管理员',
  common_group: '共同群',
  common_member: '共同成员',
  invite: '邀请入群',
  invitation: '邀请入群',
  reply: '回复',
  quote_reply: '引用回复',
  mention_user: '@提及',
  mention_member: '@群成员',
  at_user: '@提及',
  call: '通话',
  moment_like: '朋友圈点赞',
  moment_comment: '朋友圈评论',
  moment_reply: '朋友圈回复',
  transfer: '转账',
  redpacket: '红包',
}

export const DIRECTED_EDGE_KINDS = new Set<GEdgeKind>(['wiki', 'source'])
/**
 * 后端动作型关系：即使调用方漏传 direction，也不能按无向关系画成双向。
 * GraphEdge 正常总会带 direction；这里是旧缓存/跨版本数据的兼容兜底。
 */
export const DIRECTED_RAW_TYPES = new Set([
  'group_conversation', 'group_membership', 'group_activity', 'group_owner', 'group_admin', 'friend_request',
  'invite', 'invitation', 'reply', 'quote_reply', 'mention_user', 'mention_member', 'at_user',
  'call', 'moment_like', 'moment_comment', 'moment_reply', 'transfer', 'redpacket',
])
export const MAX_EDGE_EVIDENCE = 12
export const OBSERVED_EDGE_KINDS = new Set<GEdgeKind>(['intimacy', 'social', 'common', 'wiki', 'source', 'contain'])
/** 「共同群阈值」只约束共同群/共同成员计数，不误伤群成员、群聊消息等同为 common 视觉类型的事实边。 */
export const COMMON_THRESHOLD_TYPES = new Set([
  '', 'common', 'common_group', 'common_member', 'shared_group', 'same_group',
  'co_group', 'group', 'member', 'shared_member',
])
/**
 * 派生关系只是后端缺失时的兼容补位。若同一 pair 已有等价后端语义，
 * 不再新增一条看起来像“第二种关系”的合成关系；后端的 rawKind/证据继续作为唯一明细。
 */
export const DERIVED_BACKEND_EQUIVALENTS: Partial<Record<GEdgeKind, ReadonlySet<string>>> = {
  intimacy: new Set(['intimacy', 'direct_conversation', 'message', 'chat']),
  common: new Set([
    'common', 'common_group', 'common_member', 'shared_group', 'same_group', 'co_group',
    'group', 'member', 'shared_member',
  ]),
}
export const CLIENT_COMMON_PAIR_MEMBER_LIMIT = 80
export const CLIENT_COMMON_PAIR_WORK_BUDGET = 120_000
export const RELATION_KIND_RANK: Record<GEdgeKind, number> = {
  intimacy: 0,
  social: 1,
  common: 2,
  wiki: 3,
  contain: 4,
  source: 5,
  class: 6,
  mention: 7,
  suggest: 8,
  initial: 9,
  custom: 10,
}

/** 稳定的无序点对键：用 JSON 编码，避免 username 含 `|` 时两组端点拼成同一个键。 */
export function pairKey(a: string, b: string): string {
  return a < b ? JSON.stringify([a, b]) : JSON.stringify([b, a])
}

export function combinationsOfTwo(count: number): number {
  const safe = Math.max(0, Math.floor(count))
  return safe * (safe - 1) / 2
}

export function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function rawEdgeTypeKey(raw: RawGraphEdgeInput): string {
  return (raw.kind ?? raw.type ?? raw.relation ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
}

export function normalizeRawEdgeKind(raw: RawGraphEdgeInput): Pick<RelationRecord, 'kind' | 'rawKind' | 'label'> {
  const rawKind = (raw.kind ?? raw.type ?? raw.relation ?? '').trim()
  const key = rawEdgeTypeKey(raw)
  const mapped = !key
    ? 'common'
    : EDGE_KIND_ALIASES[key] ?? (KNOWN_EDGE_KINDS.has(key as GEdgeKind) ? key as GEdgeKind : 'custom')
  const label = (raw.label ?? raw.relation_label ?? '').trim()
  return {
    kind: mapped,
    // common_group / common_member 等后端类型会落到同一视觉分类，但仍是不同语义。
    // rawKind 必须参与关系去重键，否则同一点对的它们会被静默合并。
    ...(key && key !== mapped ? { rawKind: key } : {}),
    ...(label ? { label } : {}),
  }
}

export function normalizeDirection(raw: RawGraphEdgeInput, kind: GEdgeKind): {
  source: string
  target: string
  bidirectional: boolean
} {
  const hint = (raw.direction ?? '').trim().toLowerCase()
  const rawType = rawEdgeTypeKey(raw)
  const source = raw.source
  let target = raw.target
  let bidirectional = typeof raw.bidirectional === 'boolean'
    ? raw.bidirectional
    : raw.directed === true
      ? false
      : raw.directed === false
        ? true
        : !DIRECTED_EDGE_KINDS.has(kind) && !DIRECTED_RAW_TYPES.has(rawType)
  if (hint === 'both' || hint === 'undirected' || hint === 'bidirectional') bidirectional = true
  if (hint === 'reverse' || hint === 'in' || hint === 'incoming') {
    bidirectional = false
    target = source
    return { source: raw.target, target, bidirectional }
  }
  if (hint === 'forward' || hint === 'out' || hint === 'outgoing' || hint === 'directed') bidirectional = false
  return { source, target, bidirectional }
}

export function relationEvidence(raw: RawGraphEdgeInput): { values: string[]; count: number } {
  const details = (raw.evidence_details ?? [])
    .map((item) => {
      const source = (item.source ?? '').trim()
      if (!source) return ''
      const ref = (item.ref ?? '').trim()
      const count = finiteNumber(item.count, 0)
      return source + (ref ? ':' + ref : '') + (count > 1 ? '#' + String(count) : '')
    })
    .filter(Boolean)
  const candidates = [
    ...(typeof raw.evidence === 'string' ? [raw.evidence] : raw.evidence ?? []),
    ...(raw.evidences ?? []),
    ...details,
  ]
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of candidates) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    if (out.length < MAX_EDGE_EVIDENCE) out.push(text)
  }
  const detailCount = (raw.evidence_details ?? []).reduce(
    (sum, item) => sum + Math.max(1, Math.round(finiteNumber(item.count, 1))),
    0,
  )
  return { values: out, count: Math.max(out.length, detailCount) }
}

/** GraphSnapshot → 筛选后的图(people/groups 两模式;社区检测;亲密度拉力)。 */
