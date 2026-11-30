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
import type { DatabaseSync } from './db-open.ts';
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
export declare const AGG_CACHE_TTL_MS = 30000;
/**
 * 分组值归一化：把 SQL 里的原始分组值变成对象键。
 *
 * **必须**与列表读取用的是同一份实现（`ask-history.ts` 的 `cleanText`），所以由调用方
 * 注入而不是在本模块再抄一遍：聚合键与行读取对「什么算同一个状态」的口径一旦漂移，
 * 页签数字就会和列表自相矛盾 —— 而这正是本模块要保住的契约。
 */
export type GroupKeyNormalizer = (raw: unknown) => string;
/** 两族计数（返回值形状即面板页签的硬契约）。 */
export interface AskHistoryCounts {
    statusCounts: Record<string, number>;
    sourceCounts: Record<string, number>;
}
/** {@link askHistoryCounts} 的入参。 */
export interface AskHistoryCountsInput {
    /** 已打开的隐私库连接（生命周期由调用方管，本函数不关）。 */
    db: DatabaseSync;
    /** 库文件路径：只用来取数据签名（文件一变就不能再复用计数）。 */
    dbFile: string;
    /** 已拼好的 WHERE 子句（含前导空格；空串表示不过滤）。 */
    where: string;
    /** WHERE 的绑定参数。 */
    params: ReadonlyArray<string | number>;
    /** 分组值归一化，见 {@link GroupKeyNormalizer}。 */
    normalizeKey: GroupKeyNormalizer;
}
/**
 * 命中集合的两族计数（**未分页**，与改前同口径）。
 *
 * 缓存**只**包住聚合，绝不包分页或条目：`items` 必须每次实读，否则刚写入的那条不会
 * 立刻出现在历史列表里（那正是用户点开历史时最先看到的东西）。
 * @param input - 连接、WHERE、参数与归一化函数。
 * @returns `statusCounts` / `sourceCounts`，形状与改前逐字段相同。
 */
export declare function askHistoryCounts(input: AskHistoryCountsInput): AskHistoryCounts;
