/**
 * 坐标持久化（原 `graph-layout.ts` 第 156–340 行里的 localStorage 那一半）。
 *
 * 为什么必须分作用域：节点 id（`note:7` / `kb:项目组`）**不带库前缀**（刻意的，见设计稿 §4.4），
 * 于是两库之间 id 是撞的 —— 共用一张扁平表时，甲库调好的形状会被当成乙库的初值。
 *
 * @module graph-layout-persist
 */
import { DEFAULT_KB_ID, POSITION_SCOPES_MAX, SOCIAL_SCOPE, kbScope } from '../kb-scope-keys.ts'
import { GRAPH_FORCE_KEYS, type BuiltGraph, type GraphSettings } from './graph-model.ts'
import type { GridPos } from './graph-layout-params.ts'

/** FNV-1a 32 位哈希：只做摘要，不做安全边界 —— 碰撞的代价是「复用了上一次的坐标」。 */
export function hashParts(parts: readonly string[]): string {
  let hash = 2166136261
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      hash ^= part.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    // 逐段收尾：否则 ["ab","c"] 与 ["a","bc"] 会摘出同一个值
    hash ^= 0xff
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

/**
 * 布局输入指纹。为什么要它：
 *   ① 复用：面板重渲染、切走再切回来、只改外观参数，都不该重新收敛一遍；
 *   ② 校验：Worker 的结果回来时必须能证明它属于当前这张图（见 workerWaiters 的 key 比对）。
 * 只放「会改变坐标」的量 —— 节点 id 集合、边（端点 + 权重）集合、六个力度滑块；
 * 数组顺序不进指纹（上游换个排序不该触发全图重排），
 * 外观与策略参数（节点缩放 / 标签 / 模糊 / 锁定 / 模式 …）同样不进（改它们不该重排）。
 */
export function graphDataKey(graph: BuiltGraph, settings: GraphSettings): string {
  const nodeIds = graph.nodes.map(n => n.id).sort()
  const edges = graph.edges
    .map(e => `${e.source}|${e.target}|${Math.round(e.weight * 1000)}`)
    .sort()
  const forces = GRAPH_FORCE_KEYS.map(k => Number(settings[k]).toFixed(3)).join('|')
  // 长度同时进指纹：哈希只有 32 位，带上规模才是「几乎不可能撞」的组合
  return `n${nodeIds.length}:${hashParts(nodeIds)}:e${edges.length}:${hashParts(edges)}:f${forces}:s${settings.islandShape}`
}

/**
 * 坐标持久化的 localStorage 键与数据形状。
 *
 * v2（当前）：`Record<scope, Record<nodeId, {x,y}>>`，外加一个 `__lru` 字段记录最近写入顺序
 * —— **一个作用域一份布局**。作用域是 `'social'` 或 `'kb:<id>'`（拼法只在
 * `../kb-scope-keys.ts`，这里不手写）。
 *
 * 为什么必须分作用域：节点 id（`note:7` / `kb:项目组`）**不带库前缀**（刻意的，见设计稿 §4.4），
 * 于是两库之间 id 是撞的 —— 共用一张扁平表时，甲库调好的形状会被当成乙库的初值，
 * 切一次库互相污染一次，而画面上只表现为「形状有点像上一个库」。
 */
const POSITION_KEY = 'dsh-graph-layout-v2'

/**
 * v1 键（旧形状：扁平 `Record<nodeId, {x,y}>`，社交图谱与知识图谱共用一张表）。
 *
 * **只读**，且只在 v2 里没有该作用域时读（见 `loadSavedPositions`）。保留它的理由：
 * 那是用户上一次调好的形状，删掉等于让老用户的所有布局重来一遍；而回退是只读的，
 * 不占额外空间。不把它摊进每个作用域的理由见 `loadSavedPositions`。
 */
const POSITION_KEY_V1 = 'dsh-graph-layout-v1'

/** v2 文件里记录 LRU 顺序的保留字段（作用域名不可能取这个名字：要么 'social'，要么 'kb:<id>'）。 */
const LRU_FIELD = '__lru'

/** 作用域 → 坐标表。 */
type ScopeTables = Record<string, Record<string, GridPos>>

/**
 * 一张坐标表：丢掉认不出的条目。
 * 只认得下有限数 —— 坏掉的坐标会把整张图带进 NaN，宁可少一条。
 */
function sanitizeTable(raw: unknown): Record<string, GridPos> {
  const out: Record<string, GridPos> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const pos = value as Partial<GridPos> | null
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) out[id] = { x: pos.x as number, y: pos.y as number }
  }
  return out
}

/** 读一张扁平表（v1 的形状）。任何异常都当成「没有历史布局」。 */
function readFlat(key: string): Record<string, GridPos> {
  try {
    const raw = localStorage.getItem(key)
    return raw ? sanitizeTable(JSON.parse(raw)) : {}
  } catch {
    /* localStorage 不可用 / 值被写坏：布局只是增强，没有它照样能画 */
    return {}
  }
}

/** 读 v2 文件：坐标表 + LRU 顺序（`__lru` 里没列到的键按「最久未写」处理）。 */
function readV2(): { tables: ScopeTables; order: string[] } {
  const tables: ScopeTables = {}
  let order: string[] = []
  try {
    const raw = localStorage.getItem(POSITION_KEY)
    if (!raw) return { tables, order }
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { tables, order }
    const lru = parsed[LRU_FIELD]
    if (Array.isArray(lru)) order = lru.filter((s): s is string => typeof s === 'string')
    for (const [scope, value] of Object.entries(parsed)) {
      if (scope === LRU_FIELD) continue
      // 空表也算「有」：`{scope: {}}` 是「这个作用域没有布局」的合法表达。
      // 按「非空才算存在」处理的话，空表会在下次读取时**回退到 v1** —— 等于把别人的形状认回来。
      tables[scope] = sanitizeTable(value)
    }
  } catch {
    /* 读不到就当成「没有历史布局」 */
  }
  return { tables, order }
}

const SOCIAL_LOOK_KEY = 'dsh-graph-social-look'
const SOCIAL_LOOK = 'island-8'

/** 社交图谱换过一版布局。旧坐标还在时返回 true，调用方丢掉它，重新排一次。 */
export function socialLookStale(scope: string): boolean {
  if (scope !== SOCIAL_SCOPE) return false
  try {
    return localStorage.getItem(SOCIAL_LOOK_KEY) !== SOCIAL_LOOK
  } catch {
    return false
  }
}

/**
 * 读某个作用域上次落盘的布局。
 *
 * 顺序：v2 里命中该作用域 → 就是它；否则**只读回退**到 v1 的扁平表，且**仅限**
 * `'social'` 与默认库 —— v1 时代只存在过这两个作用域（知识库那时只有一个，社交图谱只有一张），
 * 别的库去读 v1 等于把别人的形状认成自己的。回退**不写入** v2：
 * 下一次落盘（`savePositions`）会自然把它升级成 v2 里的一条。
 *
 * 为什么不把 v1 一次性摊进每个作用域：v1 里混着社交与知识**两套**坐标（靠节点 id 不重叠
 * 才没打架），按库复制就是 6000 条 × N 个库，直接撞 localStorage 配额；而回退读只在首次生效，
 * 代价为零。
 * @param scope - 作用域名（`'social'` 或 `'kb:<id>'`）。
 * @returns 该作用域的坐标（没有就是空表）。
 */
export function loadSavedPositions(scope: string): Map<string, GridPos> {
  const { tables } = readV2()
  const hit = tables[scope]
  const fallback = scope === SOCIAL_SCOPE || scope === kbScope(DEFAULT_KB_ID)
  const table = hit ?? (fallback ? readFlat(POSITION_KEY_V1) : {})
  const out = new Map<string, GridPos>()
  for (const [id, pos] of Object.entries(table)) out.set(id, { x: pos.x, y: pos.y })
  return out
}

/**
 * 落盘某个作用域的布局：`v2[scope] = pos`，并把该作用域移到 LRU 首位。
 *
 * 上限 `POSITION_SCOPES_MAX`：总占用是「单图上限 × 作用域数」，而渲染进程的 localStorage 里
 * 还住着消息缓存 —— 真机实测过它会被占满、`setItem` 抛 `QuotaExceededError`。
 * 超出按「最久未写」淘汰：代价只是那个库下次进入重新布局（笔记在主库，不在 localStorage）。
 * 顺序写进文件里（`__lru`）而不是靠对象键序：本文件的读-改-写要跨会话保持「谁最新」，
 * 而键序是隐式的、且会被「先写哪个字段」这种无关改动带偏。
 *
 * 失败（配额满 / 隐私模式）不抛：这只影响「下次进入是否原地恢复」。
 * 但**不能连日志都不留**：静默吞掉的表现是「布局怎么调都恢复不了」——
 * 用户和排查者都拿不到任何线索（调用方 `GraphCanvas` 那边看起来一切正常）。
 * 因此这里保留降级语义，但把失败打出来，并且**只打第一次**避免刷屏。
 * @param scope - 作用域名。
 * @param pos - 该作用域的坐标（画布已取整、已按条数封顶）。
 */
let quotaWarned = false
export function savePositions(scope: string, pos: ReadonlyMap<string, GridPos>): void {
  const { tables, order } = readV2()
  tables[scope] = sanitizeTable(Object.fromEntries(pos))
  // 本次写的排首位；文件里记过顺序的按记录先后；旧文件没记过 LRU 的接在后面（当最久未写）。
  const known = order.filter(s => s !== scope && s in tables)
  const rest = Object.keys(tables).filter(s => s !== scope && !known.includes(s))
  const kept = [scope, ...known, ...rest].slice(0, Math.max(1, POSITION_SCOPES_MAX))
  // 重建整个文件：被淘汰的作用域在这里真正消失（读-改-写，而不是往旧 JSON 上打补丁）
  const next: Record<string, unknown> = { [LRU_FIELD]: kept }
  for (const s of kept) next[s] = tables[s]
  try {
    localStorage.setItem(POSITION_KEY, JSON.stringify(next))
    if (scope === SOCIAL_SCOPE) localStorage.setItem('dsh-graph-social-look', 'island-2')
  } catch (error) {
    if (!quotaWarned) {
      quotaWarned = true
      console.warn('[graph] 布局坐标无法写入 localStorage（下次进入不会原地恢复）:', error instanceof Error ? error.message : error)
    }
  }
}

/** 坐标初值的半径区间：与旧画布的坐标量级同档（几百像素），避免画布 fit 时精度被榨干。 */
