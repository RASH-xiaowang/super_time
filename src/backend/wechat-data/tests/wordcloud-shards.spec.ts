// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { fileSigOf } from '../src/query/meta.ts'
import { messageTableName } from '../src/query/message-identity.ts'
import { queryWordCloud, type WordCloudShardScheduler } from '../src/query/wordcloud.ts'
import { executeWordCloudShard, type WordCloudShardJob } from '../src/query/wordcloud-shard.ts'
import { sqliteConnectionStats } from '../src/sqlite-connection.ts'

const roots: string[] = []
const TABLE = messageTableName('synthetic-chat')
const TS_2024 = +new Date(2024, 0, 1) / 1000
const TS_2025 = +new Date(2025, 0, 1) / 1000
const NO_RESULT = { words: [], scanned: 0, canceled: true }
const GLOBAL = { scope: 'global', year: 2024 } as const

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'wordcloud-shards-'))
  roots.push(root)
  mkdirSync(join(root, 'message'))
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function contacts(root: string, nick: string): void {
  mkdirSync(join(root, 'contact'), { recursive: true })
  const path = join(root, 'contact', 'contact.db')
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS contact (username TEXT PRIMARY KEY, nick_name TEXT)')
    db.prepare("INSERT OR REPLACE INTO contact VALUES ('synthetic-friend', ?)").run(nick)
  } finally { db.close() }
}

type Body = string | Uint8Array | null
function shard(root: string, file: string, rows: ReadonlyArray<readonly [Body, number?, number?]>, large = true): string {
  const path = join(root, 'message', file)
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE ${TABLE} (create_time INTEGER, local_type INTEGER, message_content); CREATE TABLE Msg_broken (missing INTEGER);`)
    db.exec('BEGIN')
    const ins = db.prepare(`INSERT INTO ${TABLE} VALUES (?, ?, ?)`)
    for (const [text, type = 1, time = TS_2024] of rows) ins.run(time, type, text)
    // Select the pilot by DB size without inserting irrelevant message text.
    if (large) db.exec('CREATE TABLE padding (bytes BLOB); INSERT INTO padding VALUES (zeroblob(4194304));')
    db.exec('COMMIT')
  } finally { db.close() }
  return path
}

function pair(root: string, text = '苹果 苹果'): void {
  shard(root, 'message_0.db', [[text]])
  shard(root, 'message_1.db', [['香蕉 香蕉']])
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

const turn = () => new Promise<void>(resolve => setImmediate(resolve))

function canceledFlag(job: WordCloudShardJob | undefined): number {
  if (!job?.cancelFlag) throw new Error('expected a shard cancellation flag')
  return Atomics.load(new Int32Array(job.cancelFlag), 0)
}

function loadParity(root: string): void {
  contacts(root, '苏小雨')
  shard(root, 'message_0.db', [
    [zstdCompressSync(Buffer.from('<msg>苹果 创建任务 苏小雨 苏小雨</msg>')), 4294967297],
    ['123,456'], ['<img />'], [null], ['图片 图片', 3], ['旧年 旧年', 1, TS_2024 - 1],
    ['明年 明年', 1, TS_2025],
  ])
  shard(root, 'message_1.db', [['香蕉 创建']])
  shard(root, 'message_1_small.db', [['花园 花园']], false)
  shard(root, 'message_2.db', [[Buffer.from('苹果 建任务 苏小雨')]])
  shard(root, 'message_3.db', [['香蕉']])
  shard(root, 'resource_0.db', [['不得计入 不得计入']])
}

describe('word cloud message-shard pilot', () => {
  it('matches yielding serial results in reverse worker completion order, including cross-shard pruning and ties', async () => {
    const serialRoot = fixture()
    const workerRoot = fixture()
    loadParity(serialRoot)
    loadParity(workerRoot)
    const serial = await queryWordCloud(serialRoot, GLOBAL)
    const submitted: string[] = []
    const finished: string[] = []
    let active = 0
    let maxActive = 0
    const scheduleShard: WordCloudShardScheduler = async job => {
      submitted.push(job.path)
      active += 1
      maxActive = Math.max(maxActive, active)
      if (submitted.length % 2 === 1) await turn()
      const result = executeWordCloudShard(structuredClone(job))
      finished.push(job.path)
      active -= 1
      return structuredClone(result)
    }
    const result = await queryWordCloud(workerRoot, GLOBAL, { scheduleShard })
    expect(submitted).toHaveLength(4)
    expect(finished).toEqual([submitted[1], submitted[0], submitted[3], submitted[2]])
    expect(maxActive).toBe(2)
    expect(result).toEqual(serial)
    expect(result.scanned).toBe(5)
    expect(result.words).toEqual(expect.arrayContaining([
      { text: '苏小雨', count: 2 }, { text: '苹果', count: 2 }, { text: '香蕉', count: 2 },
      { text: '创建', count: 2 }, { text: '任务', count: 2 },
    ]))
    expect(result.words.some(({ text }) => ['建任', '旧年', '明年', '图片'].includes(text))).toBe(false)
    expect(await queryWordCloud(workerRoot, { ...GLOBAL, limit: 1 }, { scheduleShard })).toEqual({ ...result, words: result.words.slice(0, 1) })
    const touched = join(workerRoot, 'message', 'message_2.db')
    const later = new Date(Date.now() + 3000)
    utimesSync(touched, later, later)
    expect(await queryWordCloud(workerRoot, GLOBAL, { scheduleShard })).toEqual(result)
    expect(submitted).toHaveLength(4) // one cold shard must stay serial
  })

  it('keeps small corpora and chat/moments scopes serial', async () => {
    const small = fixture()
    shard(small, 'message_0.db', [['苹果 苹果']], false)
    shard(small, 'message_1.db', [['香蕉 香蕉']], false)
    let scheduled = 0
    const scheduleShard: WordCloudShardScheduler = async job => { scheduled += 1; return executeWordCloudShard(job) }
    expect((await queryWordCloud(small, GLOBAL, { scheduleShard })).scanned).toBe(2)
    const root = fixture()
    pair(root)
    const db = new DatabaseSync(join(root, 'message', 'message_0.db'))
    try { db.exec(`CREATE TABLE Msg_other AS SELECT * FROM ${TABLE}`) } finally { db.close() }
    expect((await queryWordCloud(root, { username: 'synthetic-chat', scope: 'chat', year: 2024 }, { scheduleShard })).scanned).toBe(2)
    mkdirSync(join(root, 'sns'))
    const sns = new DatabaseSync(join(root, 'sns', 'sns.db'))
    try { sns.exec("CREATE TABLE SnsTimeLine (Content TEXT); INSERT INTO SnsTimeLine VALUES ('<p>花园 花园</p>');") } finally { sns.close() }
    expect(await queryWordCloud(root, { scope: 'moments', year: 2024 }, { scheduleShard })).toEqual({ scanned: 1, words: [{ text: '花园', count: 2 }], canceled: false })
    expect(scheduled).toBe(0)
  })

  it('invalidates both caches when only the contact lexicon changes', async () => {
    const root = fixture()
    contacts(root, '苏小雨')
    shard(root, 'message_0.db', [['苏小雨 蒋小兰']])
    shard(root, 'message_1.db', [['苏小雨 蒋小兰']])
    const jobs: WordCloudShardJob[] = []
    const scheduleShard: WordCloudShardScheduler = async job => { jobs.push(job); return executeWordCloudShard(job) }
    const first = await queryWordCloud(root, GLOBAL, { scheduleShard })
    expect(first.words).toContainEqual({ text: '苏小雨', count: 2 })
    const messagePath = join(root, 'message', 'message_0.db')
    const before = fileSigOf(messagePath)
    contacts(root, '蒋小兰')
    const second = await queryWordCloud(root, GLOBAL, { scheduleShard })
    expect(fileSigOf(messagePath)).toBe(before)
    expect(second.words).toContainEqual({ text: '蒋小兰', count: 2 })
    expect(second.words).not.toContainEqual({ text: '苏小雨', count: 2 })
    expect(jobs.map(job => job.entityNames)).toEqual([['苏小雨'], ['苏小雨'], ['蒋小兰'], ['蒋小兰']])
  })

  it('never reuses identical file fingerprints from another root', async () => {
    const first = fixture()
    const second = fixture()
    pair(first, '苹果 苹果')
    pair(second, '桂圆 桂圆')
    const mtime = new Date(2024, 1, 1)
    for (const file of ['message_0.db', 'message_1.db']) {
      const a = join(first, 'message', file)
      const b = join(second, 'message', file)
      utimesSync(a, mtime, mtime)
      utimesSync(b, mtime, mtime)
      expect(fileSigOf(a)).toBe(fileSigOf(b))
    }
    const scheduleShard = async (job: WordCloudShardJob) => executeWordCloudShard(job)
    await queryWordCloud(first, GLOBAL, { scheduleShard })
    const result = await queryWordCloud(second, GLOBAL, { scheduleShard })
    expect(result.words).toContainEqual({ text: '桂圆', count: 2 })
    expect(result.words).not.toContainEqual({ text: '苹果', count: 2 })
  })

  it('isolates same-root cache entries by account scope without disabling warm reuse', async () => {
    const root = fixture()
    pair(root)
    const scheduleJobs: string[] = []
    const scheduleShard: WordCloudShardScheduler = async job => { scheduleJobs.push(job.path); return executeWordCloudShard(job) }
    const first = await queryWordCloud(root, GLOBAL, { scheduleShard, cacheScope: 'account-a' })
    expect(await queryWordCloud(root, GLOBAL, { scheduleShard, cacheScope: 'account-a' })).toEqual(first)
    expect(scheduleJobs).toHaveLength(2)
    expect(await queryWordCloud(root, GLOBAL, { scheduleShard, cacheScope: 'account-b' })).toEqual(first)
    expect(scheduleJobs).toHaveLength(4)
  })

  it('discards a changed worker shard before merge; retry reads the new text', async () => {
    const root = fixture()
    pair(root)
    const target = join(root, 'message', 'message_1.db')
    let scheduled = 0
    const scheduleShard: WordCloudShardScheduler = async job => {
      const result = executeWordCloudShard(job)
      if (++scheduled === 2) {
        const db = new DatabaseSync(target)
        try { db.prepare(`UPDATE ${TABLE} SET message_content = ?`).run('桂圆 桂圆') } finally { db.close() }
        const later = new Date(Date.now() + 3000)
        utimesSync(target, later, later)
      }
      return result
    }
    expect(await queryWordCloud(root, GLOBAL, { scheduleShard })).toEqual(NO_RESULT)
    expect(await queryWordCloud(root, GLOBAL, { scheduleShard })).toEqual({ scanned: 2, canceled: false,
      words: [{ text: '苹果', count: 2 }, { text: '桂圆', count: 2 }],
    })
    expect(scheduled).toBe(2) // the unchanged/complete shard is still warm
  })

  it('rejects a serial scan whose file changed since open, and closes the cursor', async () => {
    const root = fixture()
    const path = shard(root, 'message_0.db', Array.from({ length: 2100 }, () => ['苹果']), false)
    const opened = sqliteConnectionStats().open
    let changed = false
    const isCurrent = () => {
      if (!changed && sqliteConnectionStats().open > opened) {
        const later = new Date(Date.now() + 3000)
        utimesSync(path, later, later)
        changed = true
      }
      return true
    }
    expect(await queryWordCloud(root, GLOBAL, { isCurrent })).toEqual(NO_RESULT)
    expect(changed).toBe(true)
    expect(sqliteConnectionStats().open).toBe(opened)
    expect(await queryWordCloud(root, GLOBAL)).toEqual({ scanned: 2100, canceled: false,
      words: [{ text: '苹果', count: 2100 }],
    })
  })

  it('coalesces identical requests, but one subscriber can abort without canceling the other', async () => {
    const root = fixture()
    pair(root)
    const release = gate()
    const started = gate()
    const jobs: WordCloudShardJob[] = []
    const scheduleShard: WordCloudShardScheduler = async job => {
      jobs.push(job)
      if (jobs.length === 2) started.open()
      await release.wait
      return executeWordCloudShard(job)
    }
    const abort = new AbortController()
    const first = queryWordCloud(root, GLOBAL, { scheduleShard, signal: abort.signal })
    try {
      await started.wait
      const second = queryWordCloud(root, { ...GLOBAL, limit: 1 }, { scheduleShard })
      const third = queryWordCloud(root, { ...GLOBAL, limit: 2 }, { scheduleShard })
      abort.abort()
      expect(await first).toEqual(NO_RESULT)
      expect(canceledFlag(jobs[0])).toBe(0)
      release.open()
      expect(await second).toEqual({ scanned: 2, words: [{ text: '苹果', count: 2 }], canceled: false })
      expect((await third).words).toEqual([{ text: '苹果', count: 2 }, { text: '香蕉', count: 2 }])
      expect(jobs).toHaveLength(2)
    } finally { release.open() }
  })

  it('stops obsolete work and does not oversubscribe or return the previous root on switch', async () => {
    const root = fixture()
    const newRoot = fixture()
    pair(root)
    pair(newRoot, '桂圆 桂圆')
    const release = gate()
    const started = gate()
    const jobs: WordCloudShardJob[] = []
    const scheduleShard: WordCloudShardScheduler = async job => {
      jobs.push(job)
      if (jobs.length === 2) started.open()
      if (job.path.startsWith(root + '\\') || job.path.startsWith(root + '/')) await release.wait
      return executeWordCloudShard(job)
    }
    const first = queryWordCloud(root, GLOBAL, { scheduleShard })
    try {
      await started.wait
      const next = queryWordCloud(newRoot, GLOBAL, { scheduleShard })
      expect(await first).toEqual(NO_RESULT)
      await turn()
      expect(jobs).toHaveLength(2)
      expect(canceledFlag(jobs[0])).toBe(1)
      release.open()
      const result = await next
      expect(jobs).toHaveLength(4)
      expect(jobs[2]?.cancelFlag).not.toBe(jobs[0]?.cancelFlag)
      expect(result).toEqual({ scanned: 2, words: [{ text: '桂圆', count: 2 }, { text: '香蕉', count: 2 }], canceled: false })
    } finally { release.open() }
  })

  it('discards a generation that changes during worker work and never caches its result', async () => {
    const root = fixture()
    pair(root)
    const finishFirst = gate()
    const finishSecond = gate()
    const started = gate()
    const jobs: WordCloudShardJob[] = []
    let current = true
    const scheduleShard: WordCloudShardScheduler = async job => {
      jobs.push(job)
      if (jobs.length === 1) await finishFirst.wait
      else if (jobs.length === 2) { started.open(); await finishSecond.wait }
      return executeWordCloudShard(job)
    }
    const pending = queryWordCloud(root, GLOBAL, { scheduleShard, isCurrent: () => current })
    try {
      await started.wait
      current = false
      finishFirst.open()
      expect(await pending).toEqual(NO_RESULT)
      expect(canceledFlag(jobs[1])).toBe(1)
      finishSecond.open()
      const retry = await queryWordCloud(root, GLOBAL, { scheduleShard })
      expect(retry.scanned).toBe(2)
      expect(retry.canceled).toBe(false)
      expect(jobs).toHaveLength(4)
    } finally { finishFirst.open(); finishSecond.open() }
  })

  it('surfaces a worker fault, cancels its peer, and does not rescan inline or cache the partial result', async () => {
    const root = fixture()
    pair(root)
    const release = gate()
    const jobs: WordCloudShardJob[] = []
    const scheduleShard: WordCloudShardScheduler = async job => {
      jobs.push(job)
      if (jobs.length === 1) throw new Error('synthetic worker overload')
      if (jobs.length === 2) await release.wait
      return executeWordCloudShard(job)
    }
    try {
      await expect(queryWordCloud(root, GLOBAL, { scheduleShard })).rejects.toThrow(/词云计算.*重试/)
      expect(jobs).toHaveLength(2)
      expect(canceledFlag(jobs[1])).toBe(1)
      const retry = queryWordCloud(root, GLOBAL, { scheduleShard })
      await turn()
      expect(jobs).toHaveLength(2)
      release.open()
      expect((await retry).scanned).toBe(2)
      expect(jobs).toHaveLength(4)
    } finally { release.open() }
  })

  it('recovers an explicitly oversized shard without truncation, double counting or more worker jobs', async () => {
    const root = fixture()
    const body = zstdCompressSync(Buffer.from('苹果 '.repeat(50_000)))
    shard(root, 'message_0.db', [[body]])
    shard(root, 'message_1.db', [['苹果 香蕉 香蕉']])
    shard(root, 'message_2.db', [['香蕉 苹果']])
    shard(root, 'message_3.db', [['橘子 橘子']])
    const statuses: string[] = []
    const scheduleShard: WordCloudShardScheduler = async job => {
      const result = executeWordCloudShard(job)
      statuses.push(result.status)
      return result
    }
    const result = await queryWordCloud(root, GLOBAL, { scheduleShard })
    expect(statuses).toEqual(['overflow', 'ok'])
    expect(result).toEqual({ scanned: 4, canceled: false, words: [
      { text: '苹果', count: 50_002 }, { text: '香蕉', count: 3 }, { text: '橘子', count: 2 },
    ] })
  })
})
