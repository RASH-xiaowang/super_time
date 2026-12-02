/**
 * 消息行的**稳定身份表达式**（SQL 片段）。
 *
 * ## 为什么单独成模块（2026-11-30 W3/BQ-1）
 *
 * `graph.ts` 已贴着单文件 1000 行的硬上限（`m21-file-size-ratchet.spec.ts`），
 * 而这个表达式有**自己的等价性判据**（「同一个消息在多个分片里必须算出同一个 identity」），
 * 与 `graph.ts` 的其余逻辑没有耦合 —— 按本仓既有做法（`file-sig.ts` / `search-pacing.ts`）
 * 另起模块，而不是往里塞。
 *
 * ## 表达式规则
 *
 * `server_id` 是首选身份。它对极少数「本机自建」的行缺失或为 0，所以回退到
 * 一组稳定的标量字段。`rowid` **刻意排除**：同一条消息被复制到另一个分片时 rowid 会不同。
 * 调用方传的是「该表所有出现处共有的列」，所以 schema 差异不会把同一条消息拆成两个身份。
 *
 * ## 2026-11-30 的等价性优化
 *
 * 原先把 `NULLIF(TRIM(CAST(server_id AS TEXT)), '')` **算了两遍**
 * （`IS NOT NULL` 与 `<> '0'` 各一次）。对 554,447 行 × 每行两次 TRIM+CAST，
 * 实测这段表达式让整轮扫描从 **385ms 涨到 608ms（+223ms）**。
 *
 * 现在先判 `server_id IS NOT NULL`（整数判空最便宜，能短路上后面两步），
 * 再判文本是否 `'0'` / `''`，`CAST` 只做一次。
 *
 * - **等价性对拍**：100 张表 / **140,204 行，identity 值差异 0**。
 * - `TRIM` 是多余的：`server_id` 是 SQLite 整数列，`CAST(x AS TEXT)` 不会产出前后空白；
 *   非 SQLite 形态的库走 `!cols.has('server_id')` 那条分支。
 *
 * @module query/message-identity-sql
 */

/** 回退身份用的稳定标量列（顺序即表达式里的拼接顺序，改动会改变身份值）。 */
export const MESSAGE_IDENTITY_FALLBACK_COLUMNS = [
  'local_id',
  'server_seq',
  'sort_seq',
  'create_time',
  'local_type',
  'is_sender',
  'real_sender_id',
] as const

/**
 * 构造 `identity_key` 的 SQL 表达式。
 * @param cols - 该表**所有分片出现处共有**的列集合。
 * @returns 可直接放进 `SELECT … AS identity_key` 的表达式。
 */
export function messageIdentitySql(cols: ReadonlySet<string>): string {
  const fallback = MESSAGE_IDENTITY_FALLBACK_COLUMNS.map((name) => {
    const label = `'${name}='`
    return cols.has(name)
      ? `${label} || CASE WHEN ${name} IS NULL THEN 'N' ELSE 'V:' || CAST(${name} AS TEXT) END`
      : `${label} || 'M'`
  }).join(" || '|' || ")
  if (!cols.has('server_id')) return `'l:' || ${fallback}`
  // 见模块头「等价性优化」：server_id 只算一次，TRIM 去掉。
  return `CASE WHEN server_id IS NOT NULL AND CAST(server_id AS TEXT) <> '0' AND CAST(server_id AS TEXT) <> '' `
    + `THEN 's:' || CAST(server_id AS TEXT) ELSE 'l:' || ${fallback} END`
}
