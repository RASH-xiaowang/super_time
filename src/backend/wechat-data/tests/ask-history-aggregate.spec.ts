/**
 * 问答历史聚合计数（`ask-history-aggregate.ts`）的**对拍**用例。
 *
 * ── 为什么要有这个文件 ────────────────────────────────────────────
 * 这次改动的全部风险集中在一句话上：把两条 `GROUP BY` 合成一条之后，页签上的数字
 * 必须**一个都不变**。`ask-history.spec.ts` 里的既有断言只覆盖 `ok / session` 这类
 * 干净取值，覆盖不到「SQLite 把 `NULL` 和 `''` 当成两个分组、归一后相互覆盖」这种
 * 只有对拍才看得见的语义。所以这里把**改前那条 SQL 原样**再跑一遍当基准
 * （{@link referenceCounts}），逐字段、逐键序比对。
 *
 * ── 造数为什么允许 NULL ───────────────────────────────────────────
 * 生产写路径（`recordAsk`）永远写非空 `status` / `source`，但旧库、手工改库、
 * 未来的列迁移都可能留下 NULL；对拍的基准必须建在「库里有 NULL」这种数据上才有意义
 * （`NULL` 与 `''` 在 SQLite 里是两个分组）。因此本文件的建表语句只删掉这两列的
 * `NOT NULL`，其余列与生产方式逐字一致。
 * @vitest-environment node
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from '../src/query/db-open.ts'
import { AGG_CACHE_TTL_MS, askHistoryCounts } from '../src/query/ask-history-aggregate.ts'
import { listAskHistory, recordAsk } from '../src/query/ask-history.ts'

const scratch: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of scratch) rmSync(d, { recursive: true, force: true })
  scratch.length = 0
})

/** 造一个数据根 + decrypted 目录；返回 `decryptedDir`。 */
function makeRoot(): string {
  const dataRoot = join(mkdtempSync(join(tmpdir(), 'wx-askagg-')), 'wechat-data')
  const decrypted = join(dataRoot, 'decrypted')
  mkdirSync(decrypted, { recursive: true })
  scratch.push(join(dataRoot, '..'))
  return decrypted
}

/**
 * 按生产方式建表，但 `status` / `source` 允许 NULL（理由见文件头）。
 *
 * 连 `runtime_trace` 与 `ask_history_ts` 索引也一并建好：否则 `openStore` 会替我们补列/
 * 补索引，那是一次真实写入 —— 会把「缓存命中」的用例污染成「签名变了所以重算」。
 */
function openSeeded(dec: string, rows: ReadonlyArray<readonly [string | null, string | null, string]>): DatabaseSync {
  const db = new DatabaseSync(join(dec, '..', 'wechat_privacy.db'))
  db.exec(`CREATE TABLE IF NOT EXISTS ask_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    source TEXT,
    username TEXT,
    username_name TEXT,
    from_day TEXT,
    to_day TEXT,
    model TEXT,
    intent TEXT,
    terms TEXT,
    citations TEXT,
    cited_indexes TEXT,
    basis TEXT,
    status TEXT,
    error TEXT,
    retrieval TEXT,
    elapsed_ms INTEGER,
    runtime_trace TEXT NOT NULL DEFAULT ''
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS ask_history_ts ON ask_history(ts)')
  const insert = db.prepare(
    'INSERT INTO ask_history (ts, question, answer, source, status, username) VALUES (?, ?, ?, ?, ?, ?)',
  )
  db.exec('BEGIN')
  rows.forEach(([status, source, question], i) => {
    insert.run(1_000 + i, question, `answer-${String(i)}`, source, status, 'wxid_a')
  })
  db.exec('COMMIT')
  return db
}

/**
 * 只读打开同一个库（对拍基准用）。
 *
 * 为什么不开写连接：基准只是两条 SELECT，而 `dec` 目录在测试结束时会被 `rmSync` ——
 * Windows 下留着任何写句柄都会让清理变成 EPERM，还会平白改一次数据签名。
 * @param dec - 解密数据根。
 * @returns 只读连接（调用方负责 close）。
 */
function openReadOnly(dec: string): DatabaseSync {
  return new DatabaseSync(join(dec, '..', 'wechat_privacy.db'), { readOnly: true })
}

/**
 * 改前 `ask-history.ts` 的 `cleanText`，**逐字复用**（trim；字面量 undefined/null 收敛成空串）。
 *
 * 为什么在这里抄一份而不是 import：这是一份「旧行为」的独立证词。一旦有人改了生产侧
 * 的归一化，基准若跟着一起改，对拍就永远为真、再也发现不了漂移。
 */
function legacyClean(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const t = raw.trim()
  return t === 'undefined' || t === 'null' ? '' : t
}

/**
 * 基准：**改前那两条 SQL**，以及改前那两段「逐行赋值」的还原逻辑。
 * @param db - 已打开的库。
 * @param where - WHERE 子句（含前导空格）。
 * @param params - 绑定参数。
 * @returns 改前的 `statusCounts` / `sourceCounts`（含键序）。
 */
function referenceCounts(
  db: DatabaseSync,
  where: string,
  params: ReadonlyArray<string | number>,
): { statusCounts: Record<string, number>, sourceCounts: Record<string, number> } {
  const statusRows = db.prepare(`SELECT status, COUNT(*) AS c FROM ask_history${where} GROUP BY status`)
    .all(...params) as Array<{ status: unknown, c: number }>
  const sourceRows = db.prepare(`SELECT source, COUNT(*) AS c FROM ask_history${where} GROUP BY source`)
    .all(...params) as Array<{ source: unknown, c: number }>
  const statusCounts: Record<string, number> = {}
  for (const r of statusRows) statusCounts[legacyClean(r.status)] = Number(r.c ?? 0)
  const sourceCounts: Record<string, number> = {}
  for (const r of sourceRows) sourceCounts[legacyClean(r.source)] = Number(r.c ?? 0)
  return { statusCounts, sourceCounts }
}

/**
 * 一批「脏」取值：NULL、空串、前后空格、大小写字面量 `undefined/null`、以及 `ok`。
 * 前四种专门压 SQLite 的分组语义（NULL ≠ ''），后两种压归一化后的键碰撞。
 */
const STATUS_POOL: ReadonlyArray<string | null> = ['ok', 'insufficient', 'withheld', 'fail', null, '', ' ok ', 'null']
const SOURCE_POOL: ReadonlyArray<string | null> = ['ask', 'session', 'kb', 'cli', null, '', 'session ', 'undefined']

/** 200 行：两个维度各取 8 个值，轮转组合（不是笛卡尔积，避免每格都恰好一条而看不出覆盖）。 */
function dirtyRows(count = 200): Array<readonly [string | null, string | null, string]> {
  const out: Array<readonly [string | null, string | null, string]> = []
  for (let i = 0; i < count; i += 1) {
    out.push([
      STATUS_POOL[(i * 3) % STATUS_POOL.length] ?? null,
      SOURCE_POOL[(i * 5) % SOURCE_POOL.length] ?? null,
      `问题 ${String(i)} q${String(i % 7)}`,
    ])
  }
  return out
}

describe('问答历史聚合：合并 GROUP BY 与改前逐字段对拍', () => {
  it('无筛选：合并查询的 statusCounts / sourceCounts 与两条独立 GROUP BY 完全一致（含键序）', () => {
    const dec = makeRoot()
    const db = openSeeded(dec, dirtyRows())
    try {
      const expected = referenceCounts(db, '', [])
      const actual = askHistoryCounts({ db, dbFile: join(dec, '..', 'wechat_privacy.db'), where: '', params: [], normalizeKey: legacyClean })
      expect(actual.statusCounts).toEqual(expected.statusCounts)
      expect(actual.sourceCounts).toEqual(expected.sourceCounts)
      // 键序是 `Object.keys` 层面的契约（面板按插入序渲染页签），必须一起钉住。
      expect(Object.keys(actual.statusCounts)).toEqual(Object.keys(expected.statusCounts))
      expect(Object.keys(actual.sourceCounts)).toEqual(Object.keys(expected.sourceCounts))
    } finally {
      db.close()
    }
  })

  it('每一种 where（状态 / 来源 IN / 会话 / 时间段 / LIKE 搜索）都与独立聚合一致', () => {
    const dec = makeRoot()
    const db = openSeeded(dec, dirtyRows())
    try {
      const file = join(dec, '..', 'wechat_privacy.db')
      const cases: ReadonlyArray<{ where: string, params: Array<string | number> }> = [
        { where: ' WHERE status = ?', params: ['ok'] },
        { where: ' WHERE source IN (?, ?)', params: ['ask', 'session'] },
        { where: ' WHERE username = ?', params: ['wxid_a'] },
        { where: ' WHERE ts >= ? AND ts <= ?', params: [1_050, 1_120] },
        {
          where: " WHERE (question LIKE ? ESCAPE '\\' OR answer LIKE ? ESCAPE '\\')",
          params: ['%q3%', '%q3%'],
        },
        { where: ' WHERE status = ? AND source = ?', params: ['ok', 'ask'] },
      ]
      for (const { where, params } of cases) {
        const expected = referenceCounts(db, where, params)
        const actual = askHistoryCounts({ db, dbFile: file, where, params, normalizeKey: legacyClean })
        expect(actual.statusCounts, where).toEqual(expected.statusCounts)
        expect(actual.sourceCounts, where).toEqual(expected.sourceCounts)
      }
    } finally {
      db.close()
    }
  })

  it('NULL 与空串：仍是两个分组，归一后由「排序在后的那个」覆盖（不是相加，也不造 unknown 键）', () => {
    const dec = makeRoot()
    const file = join(dec, '..', 'wechat_privacy.db')
    // 4 条 NULL + 6 条空串 + 3 条 ' ok ' + 5 条 'ok'
    const rows: Array<readonly [string | null, string | null, string]> = [
      ...Array.from({ length: 4 }, (_v, i) => [null, null, `n${String(i)}`] as const),
      ...Array.from({ length: 6 }, (_v, i) => ['', '', `e${String(i)}`] as const),
      ...Array.from({ length: 3 }, (_v, i) => [' ok ', 'ok ', `t${String(i)}`] as const),
      ...Array.from({ length: 5 }, (_v, i) => ['ok', 'ok', `o${String(i)}`] as const),
    ]
    const db = openSeeded(dec, rows)
    try {
      const actual = askHistoryCounts({ db, dbFile: file, where: '', params: [], normalizeKey: legacyClean })
      expect(actual.statusCounts).toEqual(referenceCounts(db, '', []).statusCounts)
      // 空串组（6）在后、覆盖 NULL 组（4）—— 相加会得到 10，那是改前没有的行为。
      expect(actual.statusCounts['']).toBe(6)
      // 'ok' 在后、覆盖 ' ok '（3）。
      expect(actual.statusCounts['ok']).toBe(5)
      // 绝不给空值编一个假名字：面板上的「未知」由读取侧显式判 fail，聚合只报事实。
      expect(Object.keys(actual.statusCounts)).not.toContain('unknown')
      expect(actual.sourceCounts).toEqual(referenceCounts(db, '', []).sourceCounts)
    } finally {
      db.close()
    }
  })

  it('缓存命中后不再执行聚合 SQL（第二次 listAskHistory 的 GROUP BY 查询数为 0）', () => {
    const dec = makeRoot()
    const seedDb = openSeeded(dec, dirtyRows())
    seedDb.close()
    // 先跑一次让建表/补列等一次性写入落定，签名从此稳定。
    const first = listAskHistory(dec, { limit: 20 })
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare')
    const second = listAskHistory(dec, { limit: 20 })
    const aggregateCalls = spy.mock.calls.filter(call => String(call[0]).includes('GROUP BY'))
    expect(aggregateCalls, '第二次翻页不该再扫一遍聚合').toHaveLength(0)
    // 缓存只包聚合：分页与计数照常实跑，条目/总数必须仍然是最新的。
    expect(spy.mock.calls.some(call => String(call[0]).includes('COUNT(*)'))).toBe(true)
    expect(second.total).toBe(first.total)
    expect(second.statusCounts).toEqual(first.statusCounts)
    expect(second.sourceCounts).toEqual(first.sourceCounts)
    expect(second.items.map(item => item.id)).toEqual(first.items.map(item => item.id))
  })

  it('where 不同 ⇒ 缓存不串味（各自得到各自的计数）', () => {
    const dec = makeRoot()
    const seedDb = openSeeded(dec, dirtyRows())
    seedDb.close()
    const okOnly = listAskHistory(dec, { status: 'ok' })
    const failOnly = listAskHistory(dec, { status: 'fail' })
    const all = listAskHistory(dec, {})
    expect(okOnly.total).toBe(25)
    expect(failOnly.total).toBe(25)
    expect(Object.keys(okOnly.statusCounts)).toEqual(['ok'])
    expect(Object.keys(failOnly.statusCounts)).toEqual(['fail'])
    expect(okOnly.statusCounts).toEqual({ ok: 25 })
    // 各自的 sourceCounts 也必须是「在该筛选内」的分布，而不是全表分布。
    expect(Object.values(okOnly.sourceCounts).reduce((a, b) => a + b, 0)).toBe(25)
    expect(Object.values(failOnly.sourceCounts).reduce((a, b) => a + b, 0)).toBe(25)
    expect(all.total).toBe(200)
    // 全表的计数之和**小于** 200：'ok'/' ok ' 与 NULL/'' 各自归一后相互覆盖（改前同语义）。
    // 这条断言把「不串味」与「覆盖语义」同时钉住 —— 若缓存把某个筛选的结果错给了另一个
    // 筛选，这里的数字会立刻变成 25 或 50 之类的值。
    expect(Object.values(all.statusCounts).reduce((a, b) => a + b, 0)).toBeLessThan(all.total)
    const base = openReadOnly(dec)
    try {
      expect(all.statusCounts).toEqual(referenceCounts(base, '', []).statusCounts)
      expect(all.sourceCounts).toEqual(referenceCounts(base, '', []).sourceCounts)
    } finally {
      base.close()
    }
  })

  it('写入新记录后签名失效：计数立刻含新行，不会卡在 30 秒 TTL 里', () => {
    const dec = makeRoot()
    const seedDb = openSeeded(dec, dirtyRows())
    seedDb.close()
    const before = listAskHistory(dec, {})
    expect(before.statusCounts['withheld']).toBeGreaterThan(0)
    // `withheld: true` 走的是历史四态里的 withheld（`runtimeStatus` 只认运行时六态，
    // 传 'withheld' 会被显式记成 fail —— 那是另一条既有契约，这里不该顺手踩到）。
    const added = recordAsk(dec, { question: '新增一条', answer: 'a', withheld: true })
    expect(added).not.toBeNull()
    const after = listAskHistory(dec, {})
    expect(after.total).toBe(before.total + 1)
    expect(after.statusCounts['withheld']).toBe((before.statusCounts['withheld'] ?? 0) + 1)
    // TTL 只是「签名没变时的最短重复间隔」：这条用例就是它的上界证明。
    expect(AGG_CACHE_TTL_MS).toBeGreaterThan(0)
  })

  it('两个数据根各算各的（同一个 where 不会共用缓存）', () => {
    const decA = makeRoot()
    const decB = makeRoot()
    openSeeded(decA, dirtyRows(20)).close()
    openSeeded(decB, dirtyRows(60)).close()
    const a = listAskHistory(decA, {})
    const b = listAskHistory(decB, {})
    const aAgain = listAskHistory(decA, {})
    expect(a.total).toBe(20)
    expect(b.total).toBe(60)
    expect(aAgain.statusCounts).toEqual(a.statusCounts)
    expect(b.statusCounts).not.toEqual(a.statusCounts)
  })

  it('端到端返回结构不变：listAskHistory 的四个字段与改前形状一致', () => {
    const dec = makeRoot()
    openSeeded(dec, dirtyRows(12)).close()
    const snap = listAskHistory(dec, { limit: 5 })
    expect(Object.keys(snap).sort()).toEqual(['items', 'sourceCounts', 'statusCounts', 'total'])
    expect(snap.items).toHaveLength(5)
    expect(snap.total).toBe(12)
    for (const counts of [snap.statusCounts, snap.sourceCounts]) {
      for (const value of Object.values(counts)) expect(typeof value).toBe('number')
      for (const key of Object.keys(counts)) expect(typeof key).toBe('string')
    }
  })
})
