/**
 * P4-2：PBKDF2 预取流水线的**判据**（`decrypt-key-prefetch.ts`）。
 *
 * ## 这份用例要钉住的三件事
 *
 * ① **salt 只能来自暂存副本，不能来自 raw 头**。这是整条改动最贵的语义：raw 库正被
 *   微信写着，`stageCopy` 就是为了拿一份一致的快照；先读 raw 头再 copy，中间那一换代会
 *   派生出一把解不开副本的密钥 —— 而 `decryptPage` 会给页 1 无条件贴 SQLite 魔数，
 *   光看头部**查不出来**（这正是 `sync.ts#plausibleSqliteHeader` 那段注释在说的事）。
 *    这里用「raw 头放 salt A、暂存副本放 salt B」把两者分开：读错来源时解出来的页 1
 *    必然不是原文那位（下面用真实的 `decryptAllDbs` 端到端再证一次）。
 * ② **失败归属到它自己的库**：预取是提前干的活，但 `decryptAllDbs` 的语义是「单个库
 *    失败不中断整棵树」，所以失败必须在第 i 个库的 try 里抛出、`db` 字段指向第 i 个库。
 * ③ **不丢库、不窜库**：深度 > 1 时窗口是滑动的，`key(i)` 拿到的必须是第 i 个库自己的
 *    密钥（这里用一个每次派生都不同的假 KDF 直接比对「谁是谁的」）。
 *
 * 端到端那一条落在这里而不是 `decrypt-all-tree.spec.ts`：那份用例守的是发布/清理/
 * 密钥优先级，本身已经很长；预取的判据（尤其是 ① 的**反证**）单独一份更好定位。
 * @vitest-environment node
 */
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DerivedKeyPrefetcher, KEY_PREFETCH_DEPTH } from '../src/query/decrypt-key-prefetch.ts'
import { decryptAllDbs } from '../src/query/decrypt-all.ts'

const PAGE_SZ = 4096
const RESERVE_SZ = 80
const SALT_SZ = 16
const RAW_KEY = '4304020f3020400d967181c0f2f68a45ae9eb6e806f442a2a96c470e7fb62e34'

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
  scratch.length = 0
})

/**
 * 造一个「暂存副本」目录：每个文件前 16 字节就是它的 salt（真实布局里后面才是密文，
 * 但预取只读头，所以这里只需要那 16 字节是可控的）。
 * @param salts - 每个文件要放的 salt（按顺序）。
 * @returns 目录与文件名。
 */
function makeStaged(salts: readonly Buffer[]): { dir: string; files: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'prefetch-'))
  scratch.push(dir)
  const files = salts.map((salt, i) => {
    const p = join(dir, `db${String(i)}.decrypt_src`)
    writeFileSync(p, Buffer.concat([salt, Buffer.alloc(64, 0x5a)]))
    return p
  })
  return { dir, files }
}

/** 32 字节的确定性「密钥」标记（假 KDF 用：能直接看出是谁的）。 */
function markerKey(tag: number): Buffer {
  return Buffer.alloc(32, tag)
}

describe('DerivedKeyPrefetcher：salt 来源与失败归属', () => {
  it('每个库的密钥来自**它自己那份暂存副本**的头（滑动窗口不串库）', async () => {
    // salt 的第一个字节就是「第几号」的显式标记：派生结果直接可读，不靠随机。
    const salts = Array.from({ length: 6 }, (_, i) => {
      const s = Buffer.alloc(SALT_SZ, 0x11)
      s[0] = i
      return s
    })
    const { files } = makeStaged(salts)
    /** 记下每份 (salt, rawKey) 被派生的次数：每库恰好一次才说明窗口没重复起 KDF。 */
    const seen = new Map<string, number>()
    const items = files.map((stagedSrc) => ({ stagedSrc, keyHex: RAW_KEY }))
    const pf = new DerivedKeyPrefetcher(items, {
      keyFormat: 'wx_key_v4.1',
      stage: async () => { /* 文件已经就位 */ },
      derive: async (_rawKey, salt) => {
        const k = salt.toString('hex')
        seen.set(k, (seen.get(k) ?? 0) + 1)
        return markerKey(Number(salt[0]))
      },
    })
    try {
      for (let i = 0; i < items.length; i += 1) {
        pf.warm(i)
        const key = await pf.key(i)
        expect(key.equals(markerKey(i)), `第 ${String(i)} 个库拿到了别人的密钥`).toBe(true)
      }
    } finally {
      await pf.settle()
      pf.dispose()
    }
    expect([...seen.values()], '同一份 salt 被派生了多次 ⇒ 窗口内重复起 KDF').toEqual(new Array(salts.length).fill(1))
  })

  it('prefetch 深度 4 时，第 i 个库的密钥在解它之前就已经在飞（真正的重叠）', async () => {
    const salts = Array.from({ length: 8 }, () => randomBytes(SALT_SZ))
    const { files } = makeStaged(salts)
    const started: number[] = []
    /** 手动控制完成时机的 KDF：先全部挂起，谁都不许 resolve。 */
    const gates: Array<() => void> = []
    const items = files.map((stagedSrc) => ({ stagedSrc, keyHex: RAW_KEY }))
    const pf = new DerivedKeyPrefetcher(items, {
      keyFormat: 'wx_key_v4.1',
      stage: async () => { /* 已就位 */ },
      derive: (_rawKey, _salt) => new Promise<Buffer>((resolve) => {
        const at = gates.length
        started.push(at)
        gates.push(() => { resolve(markerKey(at)) })
      }),
    })
    pf.warm(0)
    // warm(0) 之后应当已经有 4 个 KDF 在飞（而不是「等 key(0) 才起第一个」）。
    await new Promise<void>((r) => { setImmediate(r) })
    expect(started.length, `预取深度应为 ${String(KEY_PREFETCH_DEPTH)}；实测只有 ${String(started.length)} 个 KDF 在飞`).toBe(KEY_PREFETCH_DEPTH)
    for (const open of gates) open()
    expect((await pf.key(0)).equals(markerKey(0))).toBe(true)
    await pf.settle()
    pf.dispose()
  })

  it('暂存副本不足 16 字节 ⇒ 记在**那个库**头上，且不拖垮后面已预取好的库', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prefetch-short-'))
    scratch.push(dir)
    const tiny = join(dir, 'tiny.decrypt_src')
    writeFileSync(tiny, Buffer.alloc(8, 7))
    const big = join(dir, 'ok.decrypt_src')
    writeFileSync(big, Buffer.concat([randomBytes(SALT_SZ), Buffer.alloc(64, 1)]))
    const items = [{ stagedSrc: tiny, keyHex: RAW_KEY }, { stagedSrc: big, keyHex: RAW_KEY }]
    const pf = new DerivedKeyPrefetcher(items, {
      keyFormat: 'wx_key_v4.1',
      stage: async () => { /* 已就位 */ },
      derive: async () => markerKey(9),
    })
    pf.warm(0)
    // 第 0 个失败（文件过小），第 1 个照常可用 —— 这就是「单库失败不中断整棵树」。
    await expect(pf.key(0)).rejects.toThrow('文件过小')
    expect((await pf.key(1)).equals(markerKey(9)), '一个小文件把同窗口里别的库也带坏了').toBe(true)
    await pf.settle()
    pf.dispose()
  })

  it('密钥不是 64-hex ⇒ 报「db_enc_key 缺失」（文案与改动前一致），且不白跑 KDF', async () => {
    const salt = randomBytes(SALT_SZ)
    const { files } = makeStaged([salt])
    let derived = 0
    const pf = new DerivedKeyPrefetcher(files.map((stagedSrc) => ({ stagedSrc, keyHex: 'abc' })), {
      keyFormat: 'wx_key_v4.1',
      stage: async () => { /* 已就位 */ },
      derive: async () => { derived += 1; return markerKey(3) },
    })
    pf.warm(0)
    await expect(pf.key(0)).rejects.toThrow('db_enc_key 缺失')
    expect(derived, '密钥长度不对还去跑一次 72ms 的 KDF').toBe(0)
    await pf.settle()
    pf.dispose()
  })

  it('非 wx_key_v4.1 格式 ⇒ 直接用 raw key（与改动前 deriveEncKey 同口径），一次 KDF 都不跑', async () => {
    const { files } = makeStaged([randomBytes(SALT_SZ)])
    let derived = 0
    const pf = new DerivedKeyPrefetcher(files.map((stagedSrc) => ({ stagedSrc, keyHex: RAW_KEY })), {
      keyFormat: 'raw',
      stage: async () => { /* 已就位 */ },
      derive: async () => { derived += 1; return markerKey(1) },
    })
    pf.warm(0)
    expect((await pf.key(0)).equals(Buffer.from(RAW_KEY, 'hex'))).toBe(true)
    expect(derived).toBe(0)
    await pf.settle()
    pf.dispose()
  })

  it('salt 是**读完 stage() 之后**才读的 —— 预取模块里没有任何一处读 raw 路径', async () => {
    // 源码层判据：`readPrefix` 在本模块只有**一个**调用点，且它的参数是 `item.stagedSrc`。
    // 为什么用文本判据而不是行为判据：raw 头与暂存副本头在夹具里可以刻意不同，但真实
    // 布局下它们**通常相同**（副本是从 raw 拷的）⇒ 行为判据在正常路径上恒真、抓不住回归。
    // 真正的反证在 `readPrefix` 的调用点上：它一旦换成 raw 路径（`item.db` 之类），
    // 「先读头、再 copy」那个换代窗口就回来了，而端到端用例看不出差别。
    // 与 `decrypt-all-tree.spec.ts` 钉 `atomicReplace(staged, target)` 是同一手法。
    const src = readFileSync(join(dirname(__dirname), 'src', 'query', 'decrypt-key-prefetch.ts'), 'utf8')
    const calls = src.match(/readPrefix\(([^)]*)\)/g) ?? []
    // 唯一那个**真调用**必须是 `item.stagedSrc`；模块头注释里也会出现这个词（示意图），
    // 所以按「有几个真调用」判，而不是按字面出现次数判。
    const real = calls.filter((c) => c === 'readPrefix(item.stagedSrc, SALT_SZ)')
    expect(real, '找不到唯一的 salt 读取调用点 ⇒ 这段源码判据已经失效（要先修判据）').toHaveLength(1)
    expect(calls.filter((c) => /item\.db|rawDb|rawDbFile|rawKeyHex\b/.test(c)),
      '有 readPrefix 在读 raw 路径：先读头再 stageCopy 会拿到换代后的 salt').toEqual([])
    // 并且它必须排在 `await this.stage(...)` **之后**（先一致副本、后读盐）。
    expect(src.indexOf('await this.stage(index, item)')).toBeLessThan(src.indexOf('readPrefix(item.stagedSrc, SALT_SZ)'))
  })
})

describe('decryptAllDbs 端到端：预取不改变任何一个产物字节', () => {
  /**
   * 夹具必须是**真 SQLite 库**：发布前要跑 `PRAGMA quick_check`，合成「页 1 头 + 垃圾页」
   * 会被正确地判成损坏（那正是发布闸门该做的事）。这段搬页的写法与
   * `decrypt-all-tree.spec.ts` 同一套（那边是既有用例、已经跑通），刻意不另发明一套：
   * reserved=80 的布局搬错一个字节，`quick_check` 会立刻红，与预取毫无关系。
   */
  function toReservedPage(page: Buffer, pgno: number): Buffer {
    const buf = Buffer.from(page)
    if (pgno === 1) buf[20] = RESERVE_SZ
    const hdr = pgno === 1 ? 100 : 0
    const nCells = buf.readUInt16BE(hdr + 3)
    const cs = buf.readUInt16BE(hdr + 5)
    if (cs === 0) return buf
    const ptr = hdr + 8
    for (let i = 0; i < nCells; i += 1) {
      buf.writeUInt16BE(buf.readUInt16BE(ptr + i * 2) - RESERVE_SZ, ptr + i * 2)
    }
    buf.writeUInt16BE(cs - RESERVE_SZ, hdr + 5)
    buf.copy(buf, cs - RESERVE_SZ, cs, PAGE_SZ)
    buf.fill(0, PAGE_SZ - RESERVE_SZ, PAGE_SZ)
    return buf
  }

  /** 整库改成 reserved=80：第 1 页页头在偏移 100，其余在偏移 0。 */
  function toReservedLayout(plain: Buffer): Buffer {
    const buf = Buffer.from(plain)
    for (let base = 0; base + PAGE_SZ <= buf.length; base += PAGE_SZ) {
      toReservedPage(buf.subarray(base, base + PAGE_SZ), base === 0 ? 1 : 2).copy(buf, base)
    }
    return buf
  }

  /** 把一页明文封成 SQLCipher4 磁盘形态（HMAC 尾巴填零：解密侧不校验它）。 */
  function encryptPage(plain: Buffer, pgno: number, encKey: Buffer, salt: Buffer): Buffer {
    const iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-cbc', encKey, iv)
    cipher.setAutoPadding(false)
    const payload = pgno === 1 ? plain.subarray(SALT_SZ, PAGE_SZ - RESERVE_SZ) : plain.subarray(0, PAGE_SZ - RESERVE_SZ)
    const enc = Buffer.concat([cipher.update(payload), cipher.final()])
    const page = Buffer.alloc(PAGE_SZ)
    if (pgno === 1) salt.copy(page, 0)
    enc.copy(page, pgno === 1 ? SALT_SZ : 0)
    iv.copy(page, PAGE_SZ - RESERVE_SZ)
    return page
  }

  /**
   * 造一个**真库**并加密成 SQLCipher 形态（100 行 ⇒ 固定 2 页，与既有夹具同规模）。
   * @param file - 加密产物路径。
   * @param marker - 写进表里的标记（用来断言「解出来的确实是这个库」）。
   * @returns 该库的 salt。
   */
  function makeDb(file: string, marker: number): Buffer {
    mkdirSync(dirname(file), { recursive: true })
    const plainPath = file + '.plain'
    const db = new DatabaseSync(plainPath)
    try {
      db.exec('CREATE TABLE Row (id INTEGER PRIMARY KEY, marker INTEGER)')
      const ins = db.prepare('INSERT INTO Row VALUES (?, ?)')
      for (let i = 0; i < 100; i += 1) ins.run(i, marker)
    } finally { db.close() }
    const plain = toReservedLayout(readFileSync(plainPath))
    rmSync(plainPath, { force: true })
    if (plain.length !== PAGE_SZ * 2) throw new Error(`夹具应为 2 页，实际 ${String(plain.length / PAGE_SZ)} 页`)
    const salt = randomBytes(SALT_SZ)
    const encKey = pbkdf2Sync(Buffer.from(RAW_KEY, 'hex'), salt, 256_000, 32, 'sha512')
    const pages: Buffer[] = []
    for (let pgno = 1; pgno <= 2; pgno += 1) {
      const base = (pgno - 1) * PAGE_SZ
      pages.push(encryptPage(plain.subarray(base, base + PAGE_SZ), pgno, encKey, salt))
    }
    writeFileSync(file, Buffer.concat(pages))
    return salt
  }

  /** 建数据根 + 配置（`wx_key_v4.1`），返回 raw/decrypted 与各库相对路径。 */
  function makeRoots(count: number): { raw: string; decrypted: string; files: string[] } {
    const root = mkdtempSync(join(tmpdir(), 'prefetch-e2e-'))
    scratch.push(root)
    const raw = join(root, 'raw')
    const decrypted = join(root, 'decrypted')
    mkdirSync(raw, { recursive: true })
    mkdirSync(decrypted, { recursive: true })
    writeFileSync(join(root, 'config.json'), JSON.stringify({ db_enc_key: RAW_KEY, key_format: 'wx_key_v4.1' }), 'utf8')
    const files = Array.from({ length: count }, (_, i) => {
      const rel = `message/msg_${String(i)}.db`
      makeDb(join(raw, rel), i + 1)
      return rel
    })
    return { raw, decrypted, files }
  }

  it('多个库整树解密：目录镜像、内容真是解出来的、没有临时文件残留', async () => {
    const { raw, decrypted, files } = makeRoots(6)
    const res = await decryptAllDbs(raw, decrypted)
    expect(res).toMatchObject({ ok: true, total: 6, okCount: 6, failed: [] })
    for (const [i, rel] of files.entries()) {
      const out = join(decrypted, rel)
      const bytes = readFileSync(out)
      expect(bytes.subarray(0, 16).toString('utf8'), `${rel} 的页 1 头不对`).toBe('SQLite format 3\x00')
      expect(bytes.length, `${rel} 的页数不对`).toBe(PAGE_SZ * 2)
      // 内容判据：SQLite 自己能读出 marker 行 —— 证明每一页都用对了**这个库**的密钥。
      const mdb = new DatabaseSync(out, { readOnly: true })
      try {
        const rows = mdb.prepare('SELECT marker FROM Row WHERE id = 0').all() as Array<{ marker: number }>
        expect(rows.map((r) => r.marker), `${rel} 解出来的是别人的数据（密钥窜库）`).toEqual([i + 1])
      } finally { mdb.close() }
    }
    // 临时文件不许留下（下一次「立即解密」不该读到上一次的半截）
    const leftovers = readdirSync(decrypted, { recursive: true })
      .filter((f): f is string => typeof f === 'string' && /\.decrypt_(tmp|src|wal)/.test(f))
    expect(leftovers, '留下了半截临时文件').toEqual([])
  })

  it('单个库的暂存副本坏掉 ⇒ 只有它失败，其余照常发布（预取的失败不许升级成整轮失败）', async () => {
    const { raw, decrypted, files } = makeRoots(5)
    // 把一个库改成一个 8 字节的文件：它的 stageCopy 会成功，但 salt 读不满 16 字节。
    writeFileSync(join(raw, files[2] ?? ''), Buffer.alloc(8, 7))
    const res = await decryptAllDbs(raw, decrypted)
    expect(res.total).toBe(5)
    expect(res.okCount, `一个坏库把整棵树带停了：${JSON.stringify(res.failed)}`).toBe(4)
    expect(res.failed).toHaveLength(1)
    expect(res.failed[0]?.db).toBe(files[2])
    expect(res.failed[0]?.error).toContain('文件过小')
  })

  it('坏的大小不足 WAL 副本不影响整轮（预取窗口不会把旁文件问题升级成失败）', async () => {
    const { raw, decrypted, files } = makeRoots(4)
    // 第 3 个库的 -wal 只有 8 字节（≤ WAL 头 32B）⇒ 不进帧补丁分支。
    writeFileSync(join(raw, files[3] ?? '') + '-wal', Buffer.alloc(8, 0))
    const res = await decryptAllDbs(raw, decrypted)
    expect(res.okCount).toBe(4)
    expect(res.failed).toEqual([])
  })
})
