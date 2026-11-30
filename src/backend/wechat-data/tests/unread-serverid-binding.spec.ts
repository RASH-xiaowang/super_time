/**
 * BQ-6：未读批量反查的**双路等价性**（2026-11-30 W3）。
 *
 * ## 背景
 *
 * `msgCreateTimesByServerIds` 原来一律用 `WHERE CAST(server_id AS TEXT) IN (…)`。
 * `EXPLAIN QUERY PLAN` 是 **`SCAN <表>`** —— 微信自带的 `<表>_SERVERID` 索引完全用不上。
 * 本机实测 80 项 15.41ms（含 9 分片开库），而单分片里 80 个 id 的裸查询
 * 2.43ms vs 0.07ms（**34.7×**）。
 *
 * ## 为什么需要两条路
 *
 * `server_id` 是 SQLite INTEGER（int64）。`SessionTable` 里存的是**十进制字符串**：
 *  - 能无损转 `bigint` 的 ⇒ 走整型绑定，命中索引；
 *  - 转不了 / 超 int64 的 ⇒ 退回原来的 CAST 文本路径。
 *
 * 两条路必须返回**完全相同**的 `(tbl, sid, ct)` 集合，否则「同样的输入、看代码路径不同
 * 就漏一条消息」——那是最难查的一类 bug。
 *
 * 这里不测 SQL 文本，而是**真的建库、真的跑两条路、逐行比对**：
 * `CAST(x AS TEXT) IN ('…')` 与 `x IN (<bigint>)` 对同一批 id 的结果集必须相等。
 * @vitest-environment node
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'

const scratch: string[] = []
afterEach(() => {
  for (const d of scratch) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 清理失败不掩盖结论 */ } }
  scratch.length = 0
})

/** int64 的边界（与 `messages-shards.ts` 里的判据同源）。 */
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/** 与实现同款：十进制字符串 → 可绑定的 bigint，或 null。 */
function safeBigInt(text: string): bigint | null {
  if (!/^-?\d+$/.test(text)) return null
  try {
    const v = BigInt(text)
    return v >= INT64_MIN && v <= INT64_MAX ? v : null
  } catch {
    return null
  }
}

function fixture(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'msg-shard-'))
  scratch.push(dir)
  const db = new DatabaseSync(join(dir, 'message_0.db'))
  db.exec('CREATE TABLE Msg_test (local_id INTEGER PRIMARY KEY, server_id INTEGER, create_time INTEGER)')
  const ins = db.prepare('INSERT INTO Msg_test (server_id, create_time) VALUES (?, ?)')
  // 关键样本：普通值、接近 int64 上限的大值（Number 会丢精度）、0、NULL、负数。
  const samples: Array<[number | bigint | null, number]> = [
    [1n, 1700000001],
    [3688459477803949n, 1700000002],       // > Number.MAX_SAFE_INTEGER
    [INT64_MAX, 1700000003],
    [INT64_MIN, 1700000004],
    [0n, 1700000005],
    [null, 1700000006],
  ]
  for (const [sid, ct] of samples) ins.run(sid, ct)
  return db
}

describe('BQ-6 整型绑定 vs CAST 文本：结果集必须完全相同', () => {
  it('同一批 id 两条路返回逐行相同（含 NULL / 0 / int64 边界）', () => {
    const db = fixture()
    try {
      const ids = (db.prepare('SELECT CAST(server_id AS TEXT) AS sid FROM Msg_test WHERE server_id IS NOT NULL').all() as Array<{ sid: string }>)
        .map((r) => r.sid)
      expect(ids.length, '夹具没造出数据 ⇒ 下面的比对恒真').toBeGreaterThan(3)

      const numeric = ids.map(safeBigInt).filter((v): v is bigint => v !== null)
      const textual = ids.filter((s) => safeBigInt(s) === null)

      // 路径 A：整型绑定（命中索引）
      const byInt = numeric.length === 0 ? [] : (db.prepare(
        `SELECT CAST(server_id AS TEXT) AS sid, CAST(create_time AS TEXT) AS ct FROM Msg_test WHERE server_id IN (${numeric.map(() => '?').join(', ')})`,
      ).all(...numeric) as Array<{ sid: string; ct: string }>)
      // 路径 B：CAST 文本（退化路径）
      const byText = textual.length === 0 ? [] : (db.prepare(
        `SELECT CAST(server_id AS TEXT) AS sid, CAST(create_time AS TEXT) AS ct FROM Msg_test WHERE CAST(server_id AS TEXT) IN (${textual.map(() => '?').join(', ')})`,
      ).all(...textual) as Array<{ sid: string; ct: string }>)

      const key = (rows: Array<{ sid: string; ct: string }>): string[] =>
        rows.map((r) => r.sid + '|' + r.ct).sort()
      // 两条路合起来必须覆盖「用 CAST 一次查全部」的结果 —— 这是等价性的正面判据。
      const all = db.prepare(
        `SELECT CAST(server_id AS TEXT) AS sid, CAST(create_time AS TEXT) AS ct FROM Msg_test WHERE CAST(server_id AS TEXT) IN (${ids.map(() => '?').join(', ')})`,
      ).all(...ids) as Array<{ sid: string; ct: string }>
      expect([...key(byInt), ...key(byText)].sort()).toEqual(key(all))
    } finally {
      db.close()
    }
  })

  it('safeBigInt 拒绝非十进制与超 int64 的值（它们必须走文本路径）', () => {
    expect(safeBigInt('3688459477803949')).toBe(3688459477803949n)
    expect(safeBigInt('-1')).toBe(-1n)
    expect(safeBigInt('abc')).toBeNull()
    expect(safeBigInt('1.5')).toBeNull()
    expect(safeBigInt('')).toBeNull()
    expect(safeBigInt('0x10')).toBeNull()
    // 2^63 超出 int64 上界 ⇒ 必须退文本路径（否则绑定会溢出）。
    expect(safeBigInt((INT64_MAX + 1n).toString())).toBeNull()
    expect(safeBigInt((INT64_MIN - 1n).toString())).toBeNull()
  })

  it('整型绑定真的用上 _SERVERID 索引（这是本优化的全部意义）', () => {
    const db = fixture()
    try {
      db.exec('CREATE INDEX Msg_test_SERVERID ON Msg_test(server_id)')
      const intPlan = (db.prepare('EXPLAIN QUERY PLAN SELECT create_time FROM Msg_test WHERE server_id IN (?)').all() as Array<{ detail: string }>)
        .map((r) => r.detail).join(' ')
      const textPlan = (db.prepare('EXPLAIN QUERY PLAN SELECT create_time FROM Msg_test WHERE CAST(server_id AS TEXT) IN (?)').all() as Array<{ detail: string }>)
        .map((r) => r.detail).join(' ')
      expect(intPlan, '整型绑定没走索引 ⇒ 优化没生效').toContain('SEARCH')
      expect(intPlan).toContain('SERVERID')
      expect(textPlan, 'CAST 文本居然也走了索引 ⇒ 这条优化可以删掉').toContain('SCAN')
    } finally {
      db.close()
    }
  })
})
