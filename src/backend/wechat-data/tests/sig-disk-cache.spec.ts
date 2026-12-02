/**
 * 「签名 + 结果」通用磁盘缓存（2026-10-21 性能专项）。
 *
 * 用途：首屏里纯函数式的聚合（`overviewExtras` 冷算 ~120ms）跨启动复用。
 * 判据：签名不符**必须**未命中（数据更新后绝不能返回旧结果）；损坏/缺失退化为 null；
 * 原子写；写失败只返回 false。外加接线守卫（compute 里真的读写缓存）。
 * @vitest-environment node
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { loadSigCached, saveSigCached } from '../src/query/sig-disk-cache.ts'
import { stableFileSigOf, stableShardCatalogSig } from '../src/query/meta.ts'

const scratch: string[] = []
afterEach(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true })
  scratch.length = 0
})

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sig-cache-'))
  scratch.push(dir)
  return join(dir, 'cache', 'x.v1.json')
}

describe('sig-disk-cache', () => {
  it('sig 一致 ⇒ 命中并原样返回', () => {
    const path = tempFile()
    const value = { a: 1, list: [1, 2, 3] }
    expect(saveSigCached(path, 'sig-1', value)).toBe(true)
    expect(loadSigCached(path, 'sig-1')).toEqual(value)
  })

  it('sig 不一致 ⇒ 未命中（数据一变立即失效，不靠 TTL）', () => {
    const path = tempFile()
    saveSigCached(path, 'sig-1', { a: 1 })
    expect(loadSigCached(path, 'sig-2')).toBeNull()
  })

  it('文件缺失/损坏/字段不全 ⇒ null，不抛', () => {
    const missing = tempFile()
    expect(loadSigCached(missing, 's')).toBeNull()
    const bad = tempFile()
    mkdirSync(dirname(bad), { recursive: true })
    writeFileSync(bad, '{ not json', 'utf8')
    expect(() => loadSigCached(bad, 's')).not.toThrow()
    expect(loadSigCached(bad, 's')).toBeNull()
    const noValue = tempFile()
    mkdirSync(dirname(noValue), { recursive: true })
    writeFileSync(noValue, JSON.stringify({ sig: 's' }), 'utf8')
    expect(loadSigCached(noValue, 's')).toBeNull()
  })

  it('原子写：成功后不留 .tmp', () => {
    const path = tempFile()
    saveSigCached(path, 's', { ok: true })
    expect(existsSync(path)).toBe(true)
    expect(existsSync(path + '.tmp')).toBe(false)
  })

  it('写失败只返回 false，不抛（缓存不能影响查询）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sig-cache-'))
    scratch.push(dir)
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'x', 'utf8')
    const path = join(blocker, 'cache', 'x.v1.json')
    expect(() => saveSigCached(path, 's', {})).not.toThrow()
    expect(saveSigCached(path, 's', {})).toBe(false)
  })
})

describe('storage file-names 接线守卫', () => {
  const HERE = dirname(fileURLToPath(import.meta.url))
  const SRC = readFileSync(join(HERE, '..', 'src', 'query', 'storage.ts'), 'utf8')

  it('loadFileNamesBySize 真的按签名读写磁盘缓存（缺任一边都不算跨启动命中）', () => {
    // 2026-11-30：值形状 `[number, string]` → `[number, string[]]`（同 size 不再互相覆盖），
    // 缓存文件也从 v1 升到 v2。判据强度不变：仍然要求「读 + 写 + 签名三方都在」。
    expect(SRC, '缺 load ⇒ 每次启动都要整树 stat').toContain('loadSigCached<Array<[number, string[]]>>(diskPath, sig)')
    expect(SRC, '缺 save ⇒ 扫完从不落盘').toContain('saveSigCached(diskPath, sig, Array.from(map.entries()))')
    expect(SRC, '签名必须来自 msg/file 目录树而不是 SQLite 文件（checkpoint 会改库文件）').toContain('const sig = fileNamesSig(root)')
    expect(SRC, '缓存文件名必须带版本号（形状变了要让旧文件失效，否则读回旧形状会 TypeError）')
      .toContain("'file-names.v2.json'")
  })

  /**
   * 2026-11-30 W8/ST-3：按需索引必须**提前收工**。
   *
   * 本机实测：Top 100 大文件里 94 条自带 `packed_name`，只有 6 条需要文件名索引，
   * 而全量索引要 `statSync` 10,482 个文件 / 124.7ms。如果这条守卫失效，
   * 那 124.7ms 会无声无息地回来（结果依然正确，只是慢）—— 正是最难发现的那类回归。
   */
  it('按需索引在找齐所有 size 后必须提前 return（否则 10,482 次 stat 会回来）', () => {
    expect(SRC, '缺 wantedSizes 过滤 ⇒ 退化成全量扫描').toContain('wantedSizes.has(st.size)')
    // 判据从 `map.size` 改成 `found.size`：map 现在可能有同 size 的多个候选，
    // 用 map.size 会因为「一个 size 收了两个名字」而提前达标。found 才是「找齐了几个 size」。
    expect(SRC, '缺提前收工 ⇒ 找齐了还要扫完剩下的月份目录').toContain('found.size >= wantedSizes.size')
    expect(SRC, '调用点必须先算「哪些 size 真的缺 packed_name」').toContain('const wantedSizes = new Set<number>()')
    expect(SRC, '全都被 packed_name 覆盖时不该碰磁盘').toContain('wantedSizes.size === 0')
  })
})

describe('overview-extras 接线守卫', () => {
  const HERE = dirname(fileURLToPath(import.meta.url))
  const SRC = readFileSync(join(HERE, '..', 'src', 'query', 'overview-extras.ts'), 'utf8')

  it('compute 里真的按签名读缓存并落盘（否则磁盘缓存永远不会生效）', () => {
    expect(SRC, '缺 loadSigCached ⇒ 重启后永远重算').toContain('loadSigCached<OverviewExtras>')
    expect(SRC, '缺 saveSigCached ⇒ 算完从不落盘').toContain('saveSigCached(extrasCachePath(dec), sig, result)')
    expect(SRC, 'compute 必须拿到 sig 才能校验').toContain('computeOverviewExtras(dec, diskSig, talkerDays)')
  })

  /**
   * 2026-11-30 W1 的**反向用例**：磁盘签名绝不能含 `dataGenerationSig()`。
   *
   * 那个计数器只在进程内存在、从 `datagen:0` 起算且不落盘，写进磁盘签名在数学上
   * 就等于「永不命中」—— 本机盘上实测存的是 `datagen:9`，下次启动却是 `datagen:0`。
   * 这条断言钉的就是「别再把它塞回去」。
   *
   * 2026-11-30 W2：`diskSig` 变成了 `diskSig`（extras 仍是一份），**签名体仍是同一段**；
   * 断言从「固定变量名」改成「按 `].join('|')` 切出签名体」，这样拆分/改名不会误报，
   * 而「签名体里混进 datagen / 非稳定签名」照样会红。
   */
  it('磁盘签名不含进程内计数器 datagen（否则跨启动必然 miss）', () => {
    const diskStart = SRC.indexOf('const diskSig = [')
    expect(diskStart, '找不到 diskSig 的定义 —— 这条守卫失效了').toBeGreaterThan(-1)
    const diskEnd = SRC.indexOf('].join(', diskStart)
    expect(diskEnd, '找不到 diskSig 的结束位置').toBeGreaterThan(diskStart)
    const diskBody = SRC.slice(diskStart, diskEnd)
    expect(diskBody, 'diskSig 里出现了 dataGenerationSig —— 跨启动必然 miss').not.toContain('dataGenerationSig')
    expect(diskBody, 'diskSig 必须用稳定签名（stableFileSigOf 一族），不能用含 mtimeNs 的 fileSigOf')
      .toContain('stableFileSigOf')
    expect(diskBody, 'diskSig 里的分片清单必须用稳定版').toContain('stableShardCatalogSig')
  })
})

describe('overview 磁盘签名接线守卫（W1 / W2 拆分后）', () => {
  const HERE = dirname(fileURLToPath(import.meta.url))
  const SRC = readFileSync(join(HERE, '..', 'src', 'query', 'overview.ts'), 'utf8')

  /**
   * 2026-11-30 W2 拆分后的**结构**不变量（原守卫守的是「一份 diskSig + computeOverview」，
   * 拆分后这两个名字都不存在了，但两条真正要守的事情没变）：
   *
   *  ① 每半份都要**同时**算两种签名 —— 进程内用 `fileSigOf`（立刻感知写入）、
   *     磁盘用 `stableFileSigOf` 一族（跨启动稳定）。少一种就会退化成
   *     「写入 5–30s 才可见」或「每次启动必然 miss」。
   *  ② 磁盘签名体里绝不能出现 `datagen`（进程内计数器，写进去等于永不命中）。
   *
   * 所以这里按**函数体**切，而不是按固定变量名 —— 拆分/改名不会误报，
   * 但「某一半只剩一种签名」照样会红。
   */
  const bodyOf = (name: string): string => {
    const start = SRC.indexOf(`function ${name}(`)
    expect(start, `找不到 ${name} —— 接线守卫失效了`).toBeGreaterThan(-1)
    const end = SRC.indexOf('\n}\n', start)
    expect(end, `找不到 ${name} 的结束位置`).toBeGreaterThan(start)
    return SRC.slice(start, end)
  }

  it('两份磁盘缓存各自落盘：稳定半份与易变半份文件名不同', () => {
    expect(SRC, '稳定半份的缓存文件没了 ⇒ 又要每次启动重算通讯录/朋友圈')
      .toContain("'overview-stable.v1.json'")
    expect(SRC, '易变半份的缓存文件没了 ⇒ 同一进程连开两次面板也要重算资源库')
      .toContain("'overview-volatile.v1.json'")
  })

  it('每半份都同时算「进程内签名」与「磁盘签名」', () => {
    const stable = bodyOf('stableHalfDiskSig')
    const volatileHalf = bodyOf('volatileHalfDiskSig')
    // 磁盘签名必须是稳定版：含 mtimeNs 的 fileSigOf 会让跨启动永远 miss。
    expect(stable, '稳定半份的磁盘签名没用 stableFileSigOf').toContain('stableFileSigOf')
    expect(volatileHalf, '易变半份的磁盘签名没用 stableFileSigOf').toContain('stableFileSigOf')
    // 稳定半份的磁盘签名**只许**签 contact/sns/favorite/emoticon：混进 session 或
    // 消息分片就又把两个失效时钟绑在一起了（这正是本次拆分要解决的回归）。
    expect(stable, '稳定半份的磁盘签名混进了 session —— 两个失效时钟又被绑在一起')
      .not.toContain("'session'")
    expect(stable, '稳定半份的磁盘签名混进了消息分片 —— 分片一变它就跟着失效')
      .not.toContain('stableShardCatalogSig')
    // 进程内那一层仍必须用含 mtimeNs 的 fileSigOf（否则写入 5–30s 才可见）。
    const entry = bodyOf('queryOverview')
    expect(entry, '进程内签名不能改成稳定签名 —— 那会让写入延迟 5–30s 才可见')
      .toContain('fileSigOf(')
    expect(entry, '两半必须各自走一次缓存（否则又变回一份整签名）')
      .toContain("cachedBySigAsync('overview-stable:'")
    expect(entry, '两半必须各自走一次缓存（否则又变回一份整签名）')
      .toContain("cachedBySigAsync('overview-volatile:'")
  })

  it('两份磁盘签名都不含进程内计数器 datagen（否则跨启动必然 miss）', () => {
    for (const name of ['stableHalfDiskSig', 'volatileHalfDiskSig']) {
      expect(bodyOf(name), `${name} 里出现了 dataGenerationSig —— 跨启动必然 miss`).not.toContain('dataGenerationSig')
    }
  })
})

describe('stableFileSigOf / stableShardCatalogSig', () => {
  it('mtime 改变但内容与大小不变 ⇒ 稳定签名不变（这正是跨启动 miss 的根因）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stable-sig-'))
    scratch.push(dir)
    // 造一个带 SQLite 魔数的假库：`sqliteChangeCounter` 会读偏移 24 的计数器。
    const head = Buffer.alloc(4096)
    head.write('SQLite format 3\u0000', 0, 'latin1')
    head.writeUInt32BE(1234, 24)
    const p = join(dir, 'x.db')
    writeFileSync(p, head)
    const before = stableFileSigOf(p)
    // `sqliteChangeCounter` 自带前导冒号（既有约定，见 file-sig.ts:43），所以这里是 `size::counter`。
    expect(before).toBe(`4096::1234:0`)
    // 只改 mtime（内容一个字节都不动）—— 模拟「重解密写出相同字节」。
    const future = new Date(Date.now() + 60_000)
    utimesSync(p, future, future)
    expect(stableFileSigOf(p)).toBe(before)
  })

  it('内容真变（change counter 自增）⇒ 稳定签名必须变', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stable-sig-'))
    scratch.push(dir)
    const head = Buffer.alloc(4096)
    head.write('SQLite format 3\u0000', 0, 'latin1')
    head.writeUInt32BE(9, 24)
    const p = join(dir, 'x.db')
    writeFileSync(p, head)
    expect(stableFileSigOf(p)).toBe('4096::9:0')
    head.writeUInt32BE(10, 24)
    writeFileSync(p, head)
    expect(stableFileSigOf(p), '计数器变了签名却没变 ⇒ 会返回旧数据').toBe('4096::10:0')
  })

  it('分片清单口径与 shardCatalogSig 一致（同样的文件集合）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stable-cat-'))
    scratch.push(dir)
    const msg = join(dir, 'message')
    mkdirSync(msg, { recursive: true })
    for (const n of ['message_0.db', 'message_1.db', 'message_0.db-wal', 'x_shm.db', 'fts_index.db']) {
      writeFileSync(join(msg, n), 'x')
    }
    const stable = stableShardCatalogSig(dir, ['message'])
    // `_wal` / `fts` 必须被排除；两个真实分片必须在场。
    expect(stable).toContain('message_0.db:')
    expect(stable).toContain('message_1.db:')
    expect(stable, '_wal 不该进清单').not.toContain('message_0.db-wal')
    expect(stable, 'fts 不该进清单').not.toContain('fts_index.db')
  })
})
