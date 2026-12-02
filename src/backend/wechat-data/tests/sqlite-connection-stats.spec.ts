/**
 * sqlite 连接统计（2026-10-21 性能专项 · 内存归因）。
 *
 * 为什么测：第五轮 heap 快照显示 worker 空闲时 `external` 53MB 而 `arrayBuffers=0`，
 * 怀疑是 node:sqlite 的堆外内存；一个直接可疑来源是**同时打开的连接数**（每连接至少
 * 一份页缓存）。`[mem]` 行现在带 `sqlite=open/peak`，这条用例钉住计数本身：
 * 打开 +1、关闭 −1、峰值只增、重复 close 不把计数扣成负数。
 * @vitest-environment node
 */
import { once } from 'node:events'
import { DatabaseSync as NativeDatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'
import { DatabaseSync, configureSqliteCachePolicy, sqliteConnectionStats } from '../src/sqlite-connection.ts'

function openDb(): DatabaseSync {
  return new DatabaseSync(':memory:')
}

it('只读门闩只影响启用它的工作线程，且先于原生连接构造', async () => {
  // 在真实的线程隔离环境动态 import，不让门闩或原生 close 补丁泄漏到其他测试。
  const script = `
    import assert from 'node:assert/strict'
    import { workerData } from 'node:worker_threads'
    const { DatabaseSync, enforceReadOnlySqlite, sqliteConnectionStats } = await import(workerData)
    enforceReadOnlySqlite()

    const denied = /只读 SQLite 工作线程要求显式指定 readOnly: true/
    assert.throws(() => new DatabaseSync(':memory:'), denied)
    assert.throws(() => new DatabaseSync(':memory:', { readOnly: false }), denied)
    // 原生构造器本应先拒绝无效路径；仍收到门闩错误才证明没有调用构造器。
    assert.throws(() => new DatabaseSync(null), denied)
    assert.deepEqual(sqliteConnectionStats(), { open: 0, peak: 0 })

    const db = new DatabaseSync(':memory:', { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT 1 AS ok').get().ok, 1)
      assert.deepEqual(sqliteConnectionStats(), { open: 1, peak: 1 })
    } finally {
      db.close()
    }
    assert.deepEqual(sqliteConnectionStats(), { open: 0, peak: 1 })
  `
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(script)}`), {
    execArgv: ['--experimental-strip-types'],
    workerData: new URL('../src/sqlite-connection.ts', import.meta.url).href,
  })
  const [code] = await once(worker, 'exit')
  expect(code).toBe(0)

  const writer = openDb()
  try {
    writer.exec('CREATE TABLE probe (id INTEGER)')
  } finally {
    writer.close()
  }
}, 10_000)

describe('sqliteConnectionStats：连接数可观测', () => {
  it('超过 16 个连接同时打开时，每个连接仍可查询并由调用方关闭', () => {
    const base = sqliteConnectionStats()
    const count = 18
    const peak = Math.max(base.peak, base.open + count)
    const dbs: DatabaseSync[] = []
    try {
      for (let i = 0; i < count; i += 1) dbs.push(openDb())
      for (const db of dbs) expect(db.prepare('SELECT 1 AS ok').get()?.ok).toBe(1)
      expect(sqliteConnectionStats()).toEqual({ open: base.open + count, peak })
    } finally {
      for (const db of dbs) if (db.isOpen) db.close()
    }
    expect(sqliteConnectionStats()).toEqual({ open: base.open, peak })
  })

  it('打开 +1、关闭 −1，峰值只增不减', () => {
    const base = sqliteConnectionStats()
    const peak = Math.max(base.peak, base.open + 3)
    const a = openDb()
    const b = openDb()
    const c = openDb()
    try {
      expect(sqliteConnectionStats()).toEqual({ open: base.open + 3, peak })
      b.close()
      expect(sqliteConnectionStats()).toEqual({ open: base.open + 2, peak })
    } finally {
      for (const db of [a, b, c]) if (db.isOpen) db.close()
    }
    expect(sqliteConnectionStats()).toEqual({ open: base.open, peak })
  })

  it('重复 close 和关闭未包装的连接不影响仍打开的连接计数', () => {
    const base = sqliteConnectionStats()
    const live = openDb()
    const db = openDb()
    const native = new NativeDatabaseSync(':memory:')
    try {
      expect(sqliteConnectionStats().open).toBe(base.open + 2)
      db.close()
      try { db.close() } catch { /* 二次 close 是否抛错由原生实现决定。 */ }
      native.close()
      expect(sqliteConnectionStats().open).toBe(base.open + 1)
    } finally {
      for (const handle of [db, native, live]) if (handle.isOpen) handle.close()
    }
    expect(sqliteConnectionStats().open).toBe(base.open)
  })

  it('只读与可写连接沿用各自的页缓存策略', () => {
    configureSqliteCachePolicy({ readOnlyKb: 384, writableKb: 768 })
    let reader: DatabaseSync | undefined
    let writer: DatabaseSync | undefined
    try {
      reader = new DatabaseSync(':memory:', { readOnly: true })
      writer = openDb()
      expect(reader.prepare('PRAGMA cache_size').get()?.cache_size).toBe(-384)
      expect(writer.prepare('PRAGMA cache_size').get()?.cache_size).toBe(-768)
    } finally {
      configureSqliteCachePolicy()
      reader?.close()
      writer?.close()
    }
  })

  it('包装不改变实例类型（instanceof 原生 DatabaseSync 仍成立）', () => {
    const db = openDb()
    try {
      expect(db instanceof NativeDatabaseSync).toBe(true)
    } finally {
      db.close()
    }
  })
})
