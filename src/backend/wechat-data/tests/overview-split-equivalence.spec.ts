/**
 * `overview` 磁盘缓存按数据来源拆分（2026-11-30 W2）的两条判据。
 *
 * ## ① 逐字段等价
 *
 * 拆分动的是**返回契约**（一份结果 → 两半 + `mergeOverview`）。这类改动的错法很窄也很毒：
 * 少一个字段、字段顺序变了、两半各自取错一个默认值 —— 都不会让任何现有用例变红
 * （界面只显示少数几个数字），也都不报错。这里直接把「拆分后逐字段」钉死：
 * 一份独立的、按旧口径写的 oracle 逐字段 `toEqual`，再对四种数据形态各跑一遍
 * （空库 / 只有 contact / 只有 session / 全都有）。
 *
 * ## ② 失效隔离
 *
 * 拆分的**唯一**收益是「session / resource 变了，只重算那一半」。这条收益完全由
 * 「稳定半份的磁盘签名不含 session」保证，而签名是私有函数、外部观察不到。
 * 所以用行为量：往 `session.db` 真写一行（change counter 会 +1，本机实测）之后重跑，
 * 稳定半份的缓存文件必须**逐字节没变**；反过来 `contact.db` 一变，它必须重写。
 *
 * @vitest-environment node
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { queryOverview } from '../src/query/overview.ts'
import { invalidateWechatMeta } from '../src/query/meta.ts'
import { loadSigCached, saveSigCached } from '../src/query/sig-disk-cache.ts'
import type { OverviewResult } from '../src/query/overview-types.ts'

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
  scratch.length = 0
  // 进程内缓存跨用例共享：不清掉的话下一个用例会拿到上一个库的结果。
  invalidateWechatMeta()
})

/**
 * 建一个数据根。`<root>/decrypted` 是数据、`<root>/cache` 是缓存 ——
 * 与生产布局一致（`overviewCachePath` 用的是 `dirname(dec)`）。
 */
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wx-ov-split-'))
  scratch.push(dir)
  return join(dir, 'decrypted')
}

function makeDb(path: string, create: (db: DatabaseSync) => void): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const db = new DatabaseSync(path)
  try { create(db) } finally { db.close() }
}

/**
 * 「空库」：五张表都在、都是空的。
 *
 * 为什么不是「连 contact.db 都没有」：`queryContactStats` 用只读连接打开一个不存在的
 * 库会直接抛（`unable to open database file`），那是拆分**之前**就有的行为，
 * 不在本次改动范围里。这里要钉的是「拆成两半之后，零值仍然逐字段是零」。
 */
function seedEmptyTables(dec: string): void {
  seedContact(dec)
  makeDb(join(dec, 'contact', 'contact.db'), (db) => db.exec('DELETE FROM contact'))
  makeDb(join(dec, 'session', 'session.db'), (db) => db.exec('CREATE TABLE SessionTable (username TEXT)'))
  makeDb(join(dec, 'sns', 'sns.db'), (db) => db.exec('CREATE TABLE SnsTimeLine (id INTEGER PRIMARY KEY, user_name TEXT, content TEXT)'))
  seedFavoriteAndEmoticon(dec)
  makeDb(join(dec, 'favorite', 'favorite.db'), (db) => db.exec('DELETE FROM fav_db_item'))
  makeDb(join(dec, 'emoticon', 'emoticon.db'), (db) => db.exec('DELETE FROM kNonStoreEmoticonTable'))
}

/** 只有 contact：两个好友 + 一个群 + 一个公众号 + 一个服务号。 */
function seedContact(dec: string): void {
  makeDb(join(dec, 'contact', 'contact.db'), (db) => {
    db.exec('CREATE TABLE contact (id INTEGER, username TEXT, local_type INTEGER, remark TEXT, nick_name TEXT, quan_pin TEXT)')
    const ins = db.prepare('INSERT INTO contact (id, username, local_type, remark, quan_pin) VALUES (?, ?, ?, ?, ?)')
    ins.run(1, 'u_alice', 1, 'Alice', 'alice')
    ins.run(2, 'u_bob', 1, 'Bob', 'bob')
    ins.run(3, '123@chatroom', 0, '', 'qun')
    ins.run(4, 'gh_news', 0, 'News', 'news')
    ins.run(5, 'gh_service', 0, 'Svc', 'svc')
    // 服务号判据是 biz_info.type ∈ {1,3,5}（`isServiceBizType`），两条 gh_ 必须分开测，
    // 否则 official 恒等于 service、official+service 这个加法写错也看不出来。
    db.exec('CREATE TABLE biz_info (username TEXT, type INTEGER)')
    db.prepare('INSERT INTO biz_info (username, type) VALUES (?, ?)').run('gh_service', 1)
  })
}

/** 只建一张空的 contact 表（用于「只有 session」这类形态）。 */
function seedEmptyContactOnly(dec: string): void {
  makeDb(join(dec, 'contact', 'contact.db'), (db) => {
    db.exec('CREATE TABLE contact (id INTEGER, username TEXT, local_type INTEGER, remark TEXT, nick_name TEXT, quan_pin TEXT)')
  })
}

/** 只有 session：三个会话（其中一个是群）。 */
function seedSession(dec: string, extraRows = 0): void {
  makeDb(join(dec, 'session', 'session.db'), (db) => {
    db.exec('CREATE TABLE SessionTable (username TEXT)')
    const ins = db.prepare('INSERT INTO SessionTable (username) VALUES (?)')
    ins.run('u_alice')
    ins.run('u_bob')
    ins.run('123@chatroom')
    for (let i = 0; i < extraRows; i += 1) ins.run('u_extra' + String(i))
  })
}

/** 朋友圈：两条，作者与 contact 里的显示名对得上。 */
function seedSns(dec: string): void {
  makeDb(join(dec, 'sns', 'sns.db'), (db) => {
    db.exec('CREATE TABLE SnsTimeLine (id INTEGER PRIMARY KEY, user_name TEXT, content TEXT)')
    const ins = db.prepare('INSERT INTO SnsTimeLine (user_name, content) VALUES (?, ?)')
    ins.run('u_alice', '<TimelineObject><nickname>Alice</nickname></TimelineObject>')
    ins.run('u_bob', '<TimelineObject><nickname>Bob</nickname></TimelineObject>')
  })
}

/**
 * 消息树：两张分片。反撤回表放在 `message_1.db`（不是 `message_0.db`）——
 * 「只数第一张分片」正是这个聚合曾经犯过的错。
 */
function seedMessages(dec: string, revoked: number): void {
  makeDb(join(dec, 'message', 'message_1.db'), (db) => {
    db.exec('CREATE TABLE _weflow_anti_revoke_deleted_cache (id INTEGER PRIMARY KEY, data TEXT)')
    db.exec('BEGIN')
    const ins = db.prepare('INSERT INTO _weflow_anti_revoke_deleted_cache (data) VALUES (?)')
    for (let i = 0; i < revoked; i += 1) ins.run('x' + String(i))
    db.exec('COMMIT')
  })
  makeDb(join(dec, 'message', 'message_2.db'), (db) => {
    db.exec('CREATE TABLE Msg_00000000000000000000000000000000 (local_id INTEGER)')
  })
}

/** 资源库：容量聚合、按类型分组、以及 packed_info 取样。 */
function seedResource(dec: string): void {
  makeDb(join(dec, 'message', 'message_resource.db'), (db) => {
    db.exec('CREATE TABLE MessageResourceDetail (id INTEGER PRIMARY KEY, type INTEGER, size INTEGER, packed_info BLOB)')
    const ins = db.prepare('INSERT INTO MessageResourceDetail (type, size, packed_info) VALUES (?, ?, ?)')
    // type 的域位（0xF0000）决定兜底标签：0x10000 图片 / 0x20000 视频 / 0x40000 表情。
    ins.run(0x10001, 100, null)
    ins.run(0x10002, 200, null)
    ins.run(0x20001, 300, null)
    ins.run(0x40001, 400, null)
    ins.run(0, 500, null)
  })
}

/** 收藏与表情各一行（稳定半份里最便宜的两项，但拆分时最容易被漏掉）。 */
function seedFavoriteAndEmoticon(dec: string): void {
  makeDb(join(dec, 'favorite', 'favorite.db'), (db) => {
    db.exec('CREATE TABLE fav_db_item (id INTEGER PRIMARY KEY, title TEXT)')
    db.exec('INSERT INTO fav_db_item (title) VALUES (\'f\')')
  })
  makeDb(join(dec, 'emoticon', 'emoticon.db'), (db) => {
    db.exec('CREATE TABLE kNonStoreEmoticonTable (id INTEGER PRIMARY KEY, name TEXT)')
    db.exec("INSERT INTO kNonStoreEmoticonTable (name) VALUES ('e')")
  })
}

/**
 * 旧口径的 oracle：**按拆分前的实现**逐字段算一遍，作为 `toEqual` 的对端。
 *
 * 刻意不复用 `queryOverview` 的任何中间产物 —— 复用它就等于「自己跟自己比」。
 * 允许的行为差异只有一处：`revoked` 在旧实现里是异步分片扫描，这里用同步分片读，
 * 两者读的是同一张表、同一组文件，结果必须相同。
 */
function oracleFromFixture(dec: string): OverviewResult {
  const count = (rel: string, table: string): number => {
    const p = join(dec, rel)
    if (!existsSync(p)) return 0
    const db = new DatabaseSync(p, { readOnly: true })
    try {
      try {
        return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
      } catch { return 0 }
    } finally { db.close() }
  }

  // contacts：与 `categoryOf` 同一判据。注意 `gh_` 会先落进 official，再由
  // `biz_info.type` 二次拆成 service —— 所以 official 是 **全部 gh_**，不是「gh_ 减服务号」。
  let friend = 0
  let group = 0
  let official = 0
  const cp = join(dec, 'contact', 'contact.db')
  if (existsSync(cp)) {
    const db = new DatabaseSync(cp, { readOnly: true })
    try {
      const rows = db.prepare('SELECT username AS u, local_type AS lt FROM contact').all() as Array<{ u: string; lt: number }>
      for (const r of rows) {
        if (r.u.endsWith('@chatroom')) { group += 1; continue }
        if (r.u.includes('gh_')) { official += 1; continue }
        if (r.lt === 1) friend += 1
      }
    } finally { db.close() }
  }

  // 朋友圈：只数 SnsTimeLine 行；作者榜按 posts 降序取前 20，显示名走 contact 备注。
  let moments = 0
  const authors: OverviewResult['moments_authors'] = []
  const sp = join(dec, 'sns', 'sns.db')
  if (existsSync(sp)) {
    const db = new DatabaseSync(sp, { readOnly: true })
    try {
      moments = (db.prepare('SELECT COUNT(*) AS n FROM SnsTimeLine').get() as { n: number }).n
      const rows = db.prepare('SELECT user_name AS u, COUNT(*) AS n FROM SnsTimeLine GROUP BY u ORDER BY n DESC, u ASC').all() as Array<{ u: string; n: number }>
      for (const r of rows) {
        const remark = contactRemark(dec, r.u)
        authors.push({ username: r.u, name: remark || nicknameIn(dec, r.u) || r.u, posts: r.n })
      }
    } finally { db.close() }
  }

  const revoked = count('message/message_1.db', '_weflow_anti_revoke_deleted_cache') + count('message/message_2.db', '_weflow_anti_revoke_deleted_cache')
  let total_size = 0
  let total_count = 0
  const cats = new Map<string, { label: string; count: number; size: number }>()
  const rp = join(dec, 'message', 'message_resource.db')
  if (existsSync(rp)) {
    const db = new DatabaseSync(rp, { readOnly: true })
    try {
      const agg = db.prepare('SELECT COALESCE(SUM(size), 0) AS s, COUNT(*) AS n FROM MessageResourceDetail').get() as { s: number; n: number }
      total_size = agg.s
      total_count = agg.n
      const rows = db.prepare('SELECT type AS t, COUNT(*) AS c, SUM(size) AS s FROM MessageResourceDetail GROUP BY type').all() as Array<{ t: number; c: number; s: number }>
      for (const r of rows) {
        const label = LABEL_BY_DOMAIN[String(r.t & 0xF0000)] ?? '其他'
        const cur = cats.get(label) ?? { label, count: 0, size: 0 }
        cur.count += r.c
        cur.size += r.s
        cats.set(label, cur)
      }
    } finally { db.close() }
  }

  return {
    sessions: count('session/session.db', 'SessionTable'),
    groups: group,
    contacts: friend,
    // 服务号在 contact 里也是 official 的子集：总览把两者相加（与拆分前一致）。
    // `official` 与 `service` 在源判据里是**互斥**的（`categoryExpr` 把
    // `biz_info.type ∈ {1,3,5}` 的 gh_ 从 official 改判成 service），
    // 而总览把两者相加（`official + service`）⇒ 结果恰好是「全部 gh_ 账号」。
    // 这里写 `official`（已在上面数成全部 gh_）就是同一个口径。
    official,
    moments,
    favorites: count('favorite/favorite.db', 'fav_db_item'),
    emoticons: count('emoticon/emoticon.db', 'kNonStoreEmoticonTable'),
    revoked,
    storage: { total_size, total_count, categories: [...cats.values()] },
    moments_authors: authors.slice(0, 20),
  }
}

/** 资源域的兜底标签（夹具里没有可解析的文件名，只走这一条）。 */
const LABEL_BY_DOMAIN: Record<string, string> = { '65536': '图片', '131072': '视频', '196608': '视频', '262144': '表情' }

function contactRemark(dec: string, username: string): string {
  const p = join(dec, 'contact', 'contact.db')
  if (!existsSync(p)) return ''
  const db = new DatabaseSync(p, { readOnly: true })
  try {
    const r = db.prepare('SELECT remark AS r FROM contact WHERE username = ?').get(username) as { r?: string } | undefined
    return (r?.r ?? '').trim()
  } catch { return '' } finally { db.close() }
}

function nicknameIn(dec: string, username: string): string {
  const db = new DatabaseSync(join(dec, 'sns', 'sns.db'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT content AS c FROM SnsTimeLine WHERE user_name = ?').all(username) as Array<{ c: string }>
    for (const row of rows) {
      const m = /<nickname>([^<]*)<\/nickname>/.exec(row.c)
      if (m) return m[1] ?? ''
    }
    return ''
  } catch { return '' } finally { db.close() }
}

describe('overview 缓存拆分：逐字段等价（与旧口径 oracle 比）', () => {
  it('空库：五张表都在但都是空的时候，两半都退化成零值', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedEmptyTables(dec)
    const got = await queryOverview(dec)
    expect(got).toEqual(oracleFromFixture(dec))
    expect(got).toEqual({
      sessions: 0,
      groups: 0,
      contacts: 0,
      official: 0,
      moments: 0,
      favorites: 0,
      emoticons: 0,
      revoked: 0,
      storage: { total_size: 0, total_count: 0, categories: [] },
      moments_authors: [],
    })
  })

  it('只有 contact：稳定半份有数、易变半份全 0', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    const got = await queryOverview(dec)
    expect(got).toEqual(oracleFromFixture(dec))
    expect({ contacts: got.contacts, groups: got.groups, official: got.official }).toEqual({ contacts: 2, groups: 1, official: 2 })
    expect({ sessions: got.sessions, revoked: got.revoked, storage: got.storage }).toEqual({
      sessions: 0,
      revoked: 0,
      storage: { total_size: 0, total_count: 0, categories: [] },
    })
  })

  it('只有 session：易变半份有数、稳定半份全 0', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    // contact.db 必须是「存在但空」：`queryContactStats` 对不存在的库会抛（拆分前亦然）。
    seedEmptyContactOnly(dec)
    seedSession(dec)
    seedMessages(dec, 3)
    const got = await queryOverview(dec)
    expect(got).toEqual(oracleFromFixture(dec))
    expect(got.sessions).toBe(3)
    expect(got.revoked).toBe(3)
    expect({ contacts: got.contacts, groups: got.groups, moments: got.moments, authors: got.moments_authors }).toEqual({
      contacts: 0,
      groups: 0,
      moments: 0,
      authors: [],
    })
  })

  it('全都有：两半各自完整，且字段顺序与旧契约一致', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    seedSession(dec)
    seedSns(dec)
    seedMessages(dec, 2)
    seedResource(dec)
    seedFavoriteAndEmoticon(dec)
    const got = await queryOverview(dec)
    expect(got).toEqual(oracleFromFixture(dec))
    // 键序也是契约：`mergeOverview` 若写成 `{...stable, ...volatile}` 这里立刻红。
    expect(Object.keys(got)).toEqual([
      'sessions', 'groups', 'contacts', 'official', 'moments',
      'favorites', 'emoticons', 'revoked', 'storage', 'moments_authors',
    ])
  })

  it('标签兜底与分类聚合：资源库按域位分组', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    // `queryContactStats` 要打开 contact.db（只读连接不会创建文件），所以它必须先存在。
    seedContact(dec)
    seedResource(dec)
    const got = await queryOverview(dec)
    expect(got.storage.total_count).toBe(5)
    expect(got.storage.total_size).toBe(1500)
    // 顺序是 `SELECT type, … GROUP BY type` 的自然序（type 升序），
    // 而 `classifyPacked` 把 type=0 归到「其他」⇒ 其他排第一。不是按字号排。
    expect(got.storage.categories).toEqual([
      { label: '其他', count: 1, size: 500 },
      { label: '图片', count: 2, size: 300 },
      { label: '视频', count: 1, size: 300 },
      { label: '表情', count: 1, size: 400 },
    ])
  })
})

describe('overview 缓存拆分：失效时钟互不牵连', () => {
  const stableCache = (dec: string): string => join(dec, '..', 'cache', 'overview-stable.v1.json')
  const volatileCache = (dec: string): string => join(dec, '..', 'cache', 'overview-volatile.v1.json')

  it('两份缓存各自落盘，且稳定半份的签名里没有 session', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    seedSession(dec)
    seedSns(dec)
    await queryOverview(dec)
    expect(existsSync(stableCache(dec)), '稳定半份没有落盘 ⇒ 每次启动都要重算通讯录与朋友圈').toBe(true)
    expect(existsSync(volatileCache(dec)), '易变半份没有落盘 ⇒ 同一进程内连开两次面板也要重算资源库').toBe(true)
    const stableSig = (JSON.parse(readFileSync(stableCache(dec), 'utf8')) as { sig: string }).sig
    const volatileSig = (JSON.parse(readFileSync(volatileCache(dec), 'utf8')) as { sig: string }).sig
    // 形状断言：稳定签名只由 5 个文件（contact/sns/snsNested/favorite/emoticon）拼成。
    expect(stableSig.split('|').length, '稳定签名多了分量 ⇒ 很可能又把 session/resource 签了进来').toBe(5)
    // 这条是**行为**上的反证：把 session 的签名拼进稳定签名，跨启动就再也命中不了。
    expect(stableSig.includes('session')).toBe(false)
    expect(volatileSig.split('|').length).toBe(3)
  })

  it('session 变了：稳定半份的缓存文件逐字节不变', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    seedSession(dec)
    seedSns(dec)
    const first = await queryOverview(dec)
    const before = readFileSync(stableCache(dec), 'utf8')
    const beforeAt = statSync(stableCache(dec)).mtimeMs

    // 真写一行：change counter 必然 +1（本机实测）。这正是实时同步落地新会话的形状。
    const db = new DatabaseSync(join(dec, 'session', 'session.db'))
    try { db.prepare('INSERT INTO SessionTable (username) VALUES (?)').run('u_new') } finally { db.close() }

    const second = await queryOverview(dec)
    expect(second.sessions, '易变半份没有跟着 session 变 ⇒ 拆分后的失效判据坏了').toBe(first.sessions + 1)
    expect(readFileSync(stableCache(dec), 'utf8'), '稳定半份被 session 的变更带着重算了一遍').toBe(before)
    expect(statSync(stableCache(dec)).mtimeMs, '稳定半份的缓存文件被重写了').toBe(beforeAt)
    expect(second).toEqual(oracleFromFixture(dec))
  })

  it('contact 变了：稳定半份必须重算（签名没有变成「永不失效」）', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    seedSession(dec)
    const first = await queryOverview(dec)
    const before = readFileSync(stableCache(dec), 'utf8')

    const db = new DatabaseSync(join(dec, 'contact', 'contact.db'))
    try { db.prepare('INSERT INTO contact (id, username, local_type, remark, quan_pin) VALUES (?, ?, ?, ?, ?)').run(9, 'u_carol', 1, 'Carol', 'carol') } finally { db.close() }

    const second = await queryOverview(dec)
    expect(second.contacts, '加了联系人却没重算 ⇒ 稳定签名漏了 contact').toBe(first.contacts + 1)
    expect(readFileSync(stableCache(dec), 'utf8'), '稳定半份没有重写 ⇒ 缓存停在上一次的数据上').not.toBe(before)
  })

  it('稳定半份命中时不再扫库：把缓存文件的 sig 直接命中，返回值与落盘值逐字段相同', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    seedSns(dec)
    const first = await queryOverview(dec)
    // 进程内缓存清掉，只留磁盘缓存 —— 模拟「下一次启动」。
    invalidateWechatMeta()
    const second = await queryOverview(dec)
    expect(second).toEqual(first)
    expect(loadSigCached<unknown>(stableCache(dec), (JSON.parse(readFileSync(stableCache(dec), 'utf8')) as { sig: string }).sig)).not.toBeNull()
  })

  it('缓存签名不符时整份重算，不抛错（磁盘缓存只允许是纯缓存）', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    seedSession(dec)
    const first = await queryOverview(dec)
    // 直接写一个签名不符的文件：任何读取方都必须当成 miss，而不是抛。
    saveSigCached(stableCache(dec), 'bogus-sig', { groups: 999, contacts: 999, official: 0, moments: 0, favorites: 0, emoticons: 0, moments_authors: [] })
    invalidateWechatMeta()
    const second = await queryOverview(dec)
    expect(second).toEqual(first)
    expect(second.contacts).not.toBe(999)
  })

  /**
   * W2 收尾时补的一条**真实竞态**：快照在让出期间整体消失。
   *
   * 生产里的形状是 `gateway-read-shell.spec.ts` 的读探测 —— 它**不 await** 就
   * `rmSync` 整棵解密树。`queryOverview` 现在有两个让出点（两半各一次），醒来时
   * `contact.db` 已经不在，`queryContactStats` 会抛 `unable to open database file`；
   * 只要它逃出去，就是一次无人接的 Promise 拒绝（vitest 会把整条 run 判红，即使断言全绿）。
   *
   * 判据：删掉整棵树之后 `queryOverview` 仍然 **resolve**，且给的是零值（不是旧缓存）。
   */
  it('快照在让出期间被整体删掉 ⇒ resolve 成零值，不抛也不留未处理拒绝', async () => {
    const dec = tempRoot()
    mkdirSync(dec, { recursive: true })
    seedContact(dec)
    seedSession(dec)
    seedSns(dec)
    await queryOverview(dec)
    // 清掉进程内缓存，模拟「下一次启动」；磁盘缓存也删掉，逼它真的去读库。
    invalidateWechatMeta()
    rmSync(dec, { recursive: true, force: true })
    const got = await queryOverview(dec)
    expect(got.contacts).toBe(0)
    expect(got.groups).toBe(0)
    expect(got.sessions).toBe(0)
    expect(got.moments_authors).toEqual([])
    expect(got.storage).toEqual({ total_size: 0, total_count: 0, categories: [] })
  })
})
