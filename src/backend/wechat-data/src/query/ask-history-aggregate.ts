/**
 * 问答历史的**聚合计数**（按 status 一族 / 按 source 一族）。
 *
 * ── 为什么要有这个模块 ────────────────────────────────────────────
 * `listAskHistory` 一次翻页原先跑四条 SQL：分页、`COUNT(*)`、`GROUP BY status`、
 * `GROUP BY source`。20 万行合成数据实测：分页 0.11ms、`COUNT(*)` 0.83ms，
 * 而那两条聚合**各 ~50ms** —— 一次翻页 100ms 里 99.2ms 花在「同一份数据被扫两遍」。
 * 这里把两族合并成一条 `GROUP BY status, source`：一次扫描同时拿到两个维度，
 * 再在 JS 侧还原成原来的 `statusCounts` / `sourceCounts`。
 *
 * ── 为什么单独一个文件 ────────────────────────────────────────────
 * `ask-history.ts` 的职责是「问答记录怎么存、怎么删」；这里只回答「命中集合怎么计数」。
 * 拆开之后那边不必为了优化 SQL 再长一截（单文件 1000 行上限），聚合口径（分组值归一化、
 * 同名键覆盖、键序）也集中在一处，对拍用例只盯这一个文件。
 * 依赖方向是 `query/ask-history.ts → query/ask-history-aggregate.ts → query/meta.ts`，
 * 单向、不成环（`module-cycle-guard` 扫的是值 import）。
 *
 * ── 返回结构是硬契约 ──────────────────────────────────────────────
 * `statusCounts` / `sourceCounts` 的**形状、键、值、键序**必须与改前逐字段一致：
 * 它们直接是面板上页签的数字。任何「顺手把 null 归成 unknown」「顺手按条数排序」
 * 都会让页签和列表对不上，所以下面每一处还原规则都注明它对应改前的哪一行语义。
 *
 * @module query/ask-history-aggregate
 */
import type { DatabaseSync } from './db-open.ts'
import { cachedBySig, fileSigOf } from './meta.ts'

/**
 * 聚合缓存的保质期（30 秒）。
 *
 * 为什么需要缓存：翻页、切筛选、改每页条数都会重跑同一份聚合，而聚合是**全表扫描**。
 * 30 秒与 `meta.ts` 的 `INSIGHTS_TTL_MS` 同量级 —— 那一族同样是「一次要扫很多数据、
 * 用户在面板之间来回切就会重复算」的聚合，用同一个秒数便于守卫与后来者对照。
 *
 * 为什么 30 秒够：缓存**首先**受数据签名（{@link fileSigOf}：mtime + size + SQLite
 * 变更计数器 + WAL 尾巴）管着，库一被写就立刻重算；TTL 只是「签名没变时的最短重复
 * 间隔」，不是陈旧窗口的上界。
 */
export const AGG_CACHE_TTL_MS = 30_000

/**
 * 本进程最多登记多少个缓存键。
 *
 * 为什么需要上界：键里含 `where` 指纹，而其中 `q`（搜索词）与 `username` 都由使用
 * 行为驱动，键空间**没有天然上界**。`meta.ts` 给键族设上界的正规做法是往
 * `METADATA_KEY_FAMILY_LIMITS` 加一行，但那份台账属于元数据缓存（本工作包不改
 * `meta.ts`），所以这里用一条更笨但等价的规则：**登记满 256 个之后只算不缓存**
 * （返回值仍然正确）。256 条约 0.1MB 量级，正常筛选组合永远用不满；极端输入只是
 * 退化成改前「每次都重算」的行为，不涨内存、也不出错。
 */
const MAX_CACHE_KEYS = 256

/** 键前缀：与 `meta.ts` 其它键族一眼可分（`SUPERTIME_CACHE_TRACE=1` 时按前缀看命中）。 */
const CACHE_PREFIX = 'ask-history-agg:'

/** 已登记过的键（只增不删，因此天然被 {@link MAX_CACHE_KEYS} 封顶）。 */
const registeredKeys = new Set<string>()

/**
 * 分组值归一化：把 SQL 里的原始分组值变成对象键。
 *
 * **必须**与列表读取用的是同一份实现（`ask-history.ts` 的 `cleanText`），所以由调用方
 * 注入而不是在本模块再抄一遍：聚合键与行读取对「什么算同一个状态」的口径一旦漂移，
 * 页签数字就会和列表自相矛盾 —— 而这正是本模块要保住的契约。
 */
export type GroupKeyNormalizer = (raw: unknown) => string

/** 合并分组查询的一行。 */
interface MergedRow {
  status: unknown
  source: unknown
  n: number
}

/** 两族计数（返回值形状即面板页签的硬契约）。 */
export interface AskHistoryCounts {
  statusCounts: Record<string, number>
  sourceCounts: Record<string, number>
}

/**
 * SQLite `BINARY` collation 的等价比较：按 UTF-8 字节序，`NULL` 最小。
 *
 * 为什么需要它：改前两条单维度 `GROUP BY` 的行序都来自同一把尺子（SQLite 的分组
 * 排序/索引扫描都是按分组键升序），所以 `Object.keys(statusCounts)` 与
 * `Object.keys(sourceCounts)` 都是「按 BINARY 升序」。合并成一条之后行序是
 * `(status, source)` 的联合序 —— 它**仍然**满足 status 的升序，但**不再**满足
 * source 的升序（`ok` 那一组里的 source 会先被全部列出）。所以这里显式按同一把尺子
 * 重排，而不是赌一条 SQL 的遍历顺序。
 *
 * 与 SQLite 的差异只在「非 TEXT 分组值」（数字按数值比、BLOB 按字节比）：本表两列的
 * 声明都是 `TEXT NOT NULL`，写入时 TEXT affinity 会把数字转成文本，故不适用；
 * 即便真出现数字，键序变化也不影响任何取值（`toEqual` 与页签都只认键值）。
 */
function compareBinary(a: unknown, b: unknown): number {
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : -1
  if (b === null || b === undefined) return 1
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'))
}

/**
 * 按一个维度把合并结果汇总成「原始分组值 → 合计」。
 *
 * 先按**原始值**汇总，绝不先归一化再汇总：SQLite 里 `NULL` 与 `''` 是两个不同分组，
 * 先归一化会把它们**相加**，而改前是两条独立分组各记各的、只是最后落到同一个键上
 * 相互覆盖（见 {@link assignCounts}）。
 * @param rows - 合并分组查询的行。
 * @param pick - 取哪一个维度。
 * @returns 按 BINARY 升序排列的分组合计。
 */
function totalsBy(
  rows: ReadonlyArray<MergedRow>,
  pick: (row: MergedRow) => unknown,
): Array<[raw: unknown, total: number]> {
  const totals = new Map<unknown, number>()
  for (const row of rows) totals.set(pick(row), (totals.get(pick(row)) ?? 0) + row.n)
  return [...totals.entries()].sort((a, b) => compareBinary(a[0], b[0]))
}

/**
 * 把有序的分组合计落成计数对象。
 *
 * 覆盖语义照搬改前那一行 `counts[cleanText(r.x)] = c`：归一化后同名的原始值
 * （`NULL` 与 `''` 都归一成 `''`，`'ok'` 与 `' ok '` 都归一成 `'ok'`）由**排序在后的
 * 那个覆盖**，**不是相加**。相加会把不同分组的条数揉成一格，页签数字立刻比总数大。
 * @param totals - 已按 BINARY 升序排好的原始分组合计。
 * @param normalizeKey - 与列表读取同一份归一化。
 * @returns 与改前逐字段相等的计数对象（含键序）。
 */
function assignCounts(
  totals: ReadonlyArray<[raw: unknown, total: number]>,
  normalizeKey: GroupKeyNormalizer,
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [raw, total] of totals) out[normalizeKey(raw)] = total
  return out
}

/** 合并查询的裸执行：一次扫描同时出两个维度。 */
function queryMerged(
  db: DatabaseSync,
  where: string,
  params: ReadonlyArray<string | number>,
  normalizeKey: GroupKeyNormalizer,
): AskHistoryCounts {
  // 一条 GROUP BY 取代原来两条：两者都是全表扫描，扫一遍就能同时得到两个维度。
  const rows = db.prepare(
    `SELECT status, source, COUNT(*) AS n FROM ask_history${where} GROUP BY status, source`,
  ).all(...params) as Array<Record<string, unknown>>
  const merged: MergedRow[] = rows.map(row => ({
    status: row['status'],
    source: row['source'],
    n: Number(row['n'] ?? 0),
  }))
  return {
    statusCounts: assignCounts(totalsBy(merged, row => row.status), normalizeKey),
    sourceCounts: assignCounts(totalsBy(merged, row => row.source), normalizeKey),
  }
}

/** {@link askHistoryCounts} 的入参。 */
export interface AskHistoryCountsInput {
  /** 已打开的隐私库连接（生命周期由调用方管，本函数不关）。 */
  db: DatabaseSync
  /** 库文件路径：只用来取数据签名（文件一变就不能再复用计数）。 */
  dbFile: string
  /** 已拼好的 WHERE 子句（含前导空格；空串表示不过滤）。 */
  where: string
  /** WHERE 的绑定参数。 */
  params: ReadonlyArray<string | number>
  /** 分组值归一化，见 {@link GroupKeyNormalizer}。 */
  normalizeKey: GroupKeyNormalizer
}

/**
 * 命中集合的两族计数（**未分页**，与改前同口径）。
 *
 * 缓存**只**包住聚合，绝不包分页或条目：`items` 必须每次实读，否则刚写入的那条不会
 * 立刻出现在历史列表里（那正是用户点开历史时最先看到的东西）。
 * @param input - 连接、WHERE、参数与归一化函数。
 * @returns `statusCounts` / `sourceCounts`，形状与改前逐字段相同。
 */
export function askHistoryCounts(input: AskHistoryCountsInput): AskHistoryCounts {
  const load = (): AskHistoryCounts =>
    queryMerged(input.db, input.where, input.params, input.normalizeKey)
  // 指纹同时含 SQL 与绑定参数：只按 where SQL 缓存会让 `status = ?` 的两个不同取值共用
  // 一份计数（串味）；再加上库文件路径，两个账号 / 两个数据根之间也不会互相盖掉。
  const cacheKey = CACHE_PREFIX + JSON.stringify([input.dbFile, input.where, input.params])
  if (!registeredKeys.has(cacheKey)) {
    // 键空间无天然上界（搜索词、会话名都是自由文本）⇒ 登满之后只算不缓存，宁可变慢不涨内存。
    if (registeredKeys.size >= MAX_CACHE_KEYS) return load()
    registeredKeys.add(cacheKey)
  }
  return cachedBySig(cacheKey, fileSigOf(input.dbFile), load, AGG_CACHE_TTL_MS)
}
