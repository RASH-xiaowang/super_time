/**
 * 跨进程签名账：源没变时冷启动不必整树重解密；账本不可读/不可信时必须重解，
 * 否则优化会变成「永久显示旧数据」。夹具只用临时目录里的合成 SQLite 和文本。
 * @vitest-environment node
 */
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { failingTargets, forgetSyncFailures } from '../src/query/sync-pacing.ts'
import * as ledgerModule from '../src/query/sync-state.ts'
import { flushSyncSourceState, forgetPendingSyncSourceState, loadSyncSourceState, noteSyncSourceState } from '../src/query/sync-state.ts'
import { forgetFullDecryptCooldown, startRealtimeSync } from '../src/query/sync.ts'

const PAGE_SZ = 4096
const RESERVE_SZ = 80
const RAW_KEY = '4304020f3020400d967181c0f2f68a45ae9eb6e806f442a2a96c470e7fb62e34'
const STATE_FILE = 'sync-state.json'
const SHARD = 'message_0.db'
const BASE_MTIME = 1_700_000_000
const SESSION_SIG = { main: '1700000000000000000:4096', wal: '' }

const scratch: string[] = []
beforeEach(() => {
  forgetPendingSyncSourceState()
  vi.stubEnv('SUPERTIME_SYNC_OFF', '0')
  vi.stubEnv('SUPERTIME_SYNC_WATCH', '0')
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeStateRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wx-sync-state-'))
  scratch.push(root)
  return { root, decrypted: join(root, 'decrypted'), ledger: join(root, STATE_FILE) }
}

/** 单页真 SQLite：user_version 可区分代际，同时确保发布会走真正的 quick_check。 */
function writeSource(root: string, file: string, version: number, mtime: number, corrupt = false): void {
  const plainFile = join(root, 'fixture.sqlite')
  const db = new DatabaseSync(plainFile)
  try {
    db.exec(`PRAGMA page_size=${PAGE_SZ}; PRAGMA user_version=${version}`)
  } finally { db.close() }
  const plain = readFileSync(plainFile)
  if (plain.length !== PAGE_SZ || plain[100] !== 13 || plain.readUInt16BE(103) !== 0) {
    throw new Error('expected a single empty SQLite leaf page')
  }
  // 空 schema B-tree 无单元格：只须更新页尾保留区大小和 cell content 起点。
  const end = PAGE_SZ - RESERVE_SZ
  plain[20] = RESERVE_SZ
  plain.writeUInt16BE(end, 105)
  if (corrupt) plain[21] = 0 // 解密稳定得到坏头，不赌错误密钥解出的字节。
  const salt = randomBytes(16)
  const iv = randomBytes(16)
  const key = pbkdf2Sync(Buffer.from(RAW_KEY, 'hex'), salt, 256_000, 32, 'sha512')
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  cipher.setAutoPadding(false)
  const page = Buffer.alloc(PAGE_SZ)
  salt.copy(page)
  Buffer.concat([cipher.update(plain.subarray(salt.length, end)), cipher.final()]).copy(page, salt.length)
  iv.copy(page, end)
  writeFileSync(file, page)
  utimesSync(file, mtime, mtime)
}

function makeRoots(mtime = BASE_MTIME) {
  const state = makeStateRoot()
  const raw = join(state.root, 'raw')
  const source = join(raw, 'message', SHARD)
  const target = join(state.decrypted, 'message', SHARD)
  mkdirSync(dirname(source), { recursive: true })
  writeFileSync(join(state.root, 'config.json'), JSON.stringify({
    db_enc_key: RAW_KEY, key_format: 'wx_key_v4.1',
  }))
  writeSource(state.root, source, 1, mtime)
  return { ...state, raw, source, target }
}

function snapshotVersion(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true })
  try { return Number(db.prepare('PRAGMA user_version').get()?.['user_version']) } finally { db.close() }
}

function sourceSig(file: string) {
  const { mtimeNs, size } = statSync(file, { bigint: true })
  return { main: `${String(mtimeNs)}:${String(size)}`, wal: '' }
}

/** 跑真实首拍。观察落盘收口（无变化也会到达），不靠固定 sleep 猜这一拍跑没跑完。 */
async function runOnce(raw: string, decrypted: string): Promise<string[]> {
  // 进程重启时退避和 6 秒整库冷却自然消失；同进程模拟时也得清，免得错误地量到冷却。
  forgetFullDecryptCooldown()
  forgetSyncFailures()
  const flush = vi.spyOn(ledgerModule, 'flushSyncSourceState')
  const seen: string[] = []
  const stop = startRealtimeSync(() => raw, () => decrypted, (shards) => { seen.push(...shards) })
  try {
    await vi.waitFor(() => expect(flush).toHaveBeenCalledWith(decrypted), { interval: 10, timeout: 5000 })
    return seen
  } finally {
    stop()
    flush.mockRestore()
  }
}

const fullPass = (shards: string[]): boolean => shards.some((shard) => shard.startsWith(`${SHARD}:full(`))

async function warmLedger(f: ReturnType<typeof makeRoots>): Promise<void> {
  expect(fullPass(await runOnce(f.raw, f.decrypted))).toBe(true)
  expect(snapshotVersion(f.target)).toBe(1)
  expect(loadSyncSourceState(f.decrypted).get(SHARD)).toEqual(sourceSig(f.source))
}

describe('跨进程签名账：第二次冷启动不再整树重解密', () => {
  it('第一轮发布并落盘；第二轮从账本命中，源没变就不再解密', async () => {
    const f = makeRoots()
    await warmLedger(f)
    expect(existsSync(f.ledger)).toBe(true)
    expect(await runOnce(f.raw, f.decrypted)).toEqual([])
    expect(snapshotVersion(f.target)).toBe(1)
  }, 20_000)

  it.runIf(process.platform === 'win32')('同毫秒、同大小的新源在 NTFS 上仍必须同步并记纳秒签名', async () => {
    const f = makeRoots(BASE_MTIME + 0.0001)
    expect(fullPass(await runOnce(f.raw, f.decrypted))).toBe(true)
    expect(snapshotVersion(f.target)).toBe(1)
    const before = statSync(f.source, { bigint: true })
    writeSource(f.root, f.source, 2, BASE_MTIME + 0.0008)
    const now = statSync(f.source, { bigint: true })
    expect(now.size).toBe(before.size)
    expect(now.mtimeMs).toBe(before.mtimeMs)
    expect(now.mtimeNs).not.toBe(before.mtimeNs)

    expect(fullPass(await runOnce(f.raw, f.decrypted))).toBe(true)
    expect(snapshotVersion(f.target)).toBe(2)
    expect(loadSyncSourceState(f.decrypted).get(SHARD)).toEqual(sourceSig(f.source))
  }, 20_000)
})

describe('跨进程签名账：失败方向必须倒向重新解密', () => {
  it('已经读取过的账本被写成坏 JSON ⇒ 回到整库重解密', async () => {
    const f = makeRoots()
    await warmLedger(f)
    writeFileSync(f.ledger, '{ this is not json', 'utf8')

    expect(loadSyncSourceState(f.decrypted).size).toBe(0)
    await warmLedger(f)
  }, 20_000)

  it('已有签名的账本版本不认识 ⇒ 回到整库重解密', async () => {
    const f = makeRoots()
    await warmLedger(f)
    // 必须塞回真正能命中跳过的旧签名；空 entries 无法证明版本闸在生效。
    const entries = Object.fromEntries(loadSyncSourceState(f.decrypted))
    writeFileSync(f.ledger, JSON.stringify({ version: 999, entries }))

    expect(loadSyncSourceState(f.decrypted).size).toBe(0)
    await warmLedger(f)
  }, 20_000)

  it('单条 main 不是字符串 ⇒ 只重解这一条，有效邻居仍保留', async () => {
    const f = makeRoots()
    await warmLedger(f)
    writeFileSync(f.ledger, JSON.stringify({
      version: 1, entries: { [SHARD]: { main: 42, wal: '' }, 'session.db': SESSION_SIG },
    }))
    expect(loadSyncSourceState(f.decrypted)).toEqual(new Map([['session.db', SESSION_SIG]]))
    await warmLedger(f)
    expect(loadSyncSourceState(f.decrypted).get('session.db')).toEqual(SESSION_SIG)
  }, 20_000)

  it('解密产物被删 ⇒ 即使账本说「解过」也必须重解密', async () => {
    const f = makeRoots()
    await warmLedger(f)
    rmSync(f.target)
    await warmLedger(f)
  }, 20_000)

  it('这一轮解失败的源签名不许进账（否则下次启动会跳过它）', async () => {
    const f = makeRoots()
    await warmLedger(f)
    const good = loadSyncSourceState(f.decrypted).get(SHARD)
    writeSource(f.root, f.source, 2, BASE_MTIME + 1, true)
    expect(sourceSig(f.source)).not.toEqual(good)

    expect(await runOnce(f.raw, f.decrypted)).toEqual([])
    expect(failingTargets()).toContain(SHARD)
    expect(snapshotVersion(f.target)).toBe(1)
    expect(loadSyncSourceState(f.decrypted).get(SHARD)).toEqual(good)
  }, 20_000)
})

describe('跨进程签名账：磁盘读写语义', () => {
  it('没有待写条目时不写盘', () => {
    const { decrypted, ledger } = makeStateRoot()
    expect(flushSyncSourceState(decrypted)).toBe(false)
    expect(existsSync(ledger)).toBe(false)
  })

  it('切换数据根时不复用签名；账本删掉后不返回之前读到的条目', () => {
    const a = makeStateRoot()
    const b = makeStateRoot()
    writeFileSync(a.ledger, JSON.stringify({ version: 1, entries: { 'session.db': SESSION_SIG } }))
    expect(loadSyncSourceState(a.decrypted).get('session.db')).toEqual(SESSION_SIG)
    expect(loadSyncSourceState(b.decrypted).size).toBe(0)
    rmSync(a.ledger)
    expect(loadSyncSourceState(a.decrypted).size).toBe(0)
  })

  it('entries 不是以库名为键的对象时不加载（数组不能当条目表）', () => {
    const { decrypted, ledger } = makeStateRoot()
    writeFileSync(ledger, JSON.stringify({ version: 1, entries: [SESSION_SIG] }))
    expect(loadSyncSourceState(decrypted).size).toBe(0)
  })

  it('落盘与最新磁盘账本合并：更新一个库，不覆盖其他库', () => {
    const { decrypted, ledger } = makeStateRoot()
    const old = { main: '1700000000000000000:8192', wal: '' }
    const next = { main: '1700000001000000000:8192', wal: '' }
    writeFileSync(ledger, JSON.stringify({ version: 1, entries: { [SHARD]: old } }))
    expect(loadSyncSourceState(decrypted).get(SHARD)).toEqual(old)
    noteSyncSourceState(SHARD, next)
    writeFileSync(ledger, JSON.stringify({ version: 1, entries: { [SHARD]: old, 'session.db': SESSION_SIG } }))

    expect(flushSyncSourceState(decrypted)).toBe(true)
    expect(loadSyncSourceState(decrypted)).toEqual(new Map([[SHARD, next], ['session.db', SESSION_SIG]]))
  })

  it.runIf(process.platform === 'win32')('Windows 阻塞原子 rename ⇒ 保留原账、不返回虚假的新账，释放后可正常落盘', () => {
    const { root, decrypted, ledger } = makeStateRoot()
    const previous = JSON.stringify({ version: 1, entries: { 'session.db': SESSION_SIG } })
    const next = { main: '1700000001000000000:4096', wal: '' }
    writeFileSync(ledger, previous)
    // SQLite 的 Windows 文件句柄不允许 rename；只持有句柄，不把文本账本当成 SQLite 查询。
    const hold = new DatabaseSync(ledger, { readOnly: true })
    try {
      noteSyncSourceState('session.db', next)
      expect(flushSyncSourceState(decrypted)).toBe(false)
      expect(readFileSync(ledger, 'utf8')).toBe(previous)
      expect(loadSyncSourceState(decrypted).get('session.db')).toEqual(SESSION_SIG)
      expect(readdirSync(root)).toEqual([STATE_FILE])
    } finally { hold.close() }

    noteSyncSourceState('session.db', next)
    expect(flushSyncSourceState(decrypted)).toBe(true)
    expect(loadSyncSourceState(decrypted).get('session.db')).toEqual(next)
  })
})
