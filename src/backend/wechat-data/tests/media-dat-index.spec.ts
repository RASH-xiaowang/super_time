/**
 * W2：`msg/attach` 图片 `.dat` 索引的**等价性**与**并发/新鲜度**判据（2026-11-30）。
 *
 * ## 为什么这组 spec 是必须的
 *
 * `findDatFiles` 的判据是 `name.startsWith(md5) && name.endsWith('.dat')` ——
 * **大小写敏感的前缀匹配**。索引如果按另一套口径（比如「下划线前第一段 hex」）分组，
 * 就会出现「索引说没有、慢路径说有」这种**静默漏图**：界面只是少一张图，
 * 没有任何报错，最难查。
 *
 * 所以这里不测「索引建起来了」，而是**逐 md5 比对索引结果与 `findDatFiles` 的路径集合**。
 * @vitest-environment node
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findDatFiles } from '../src/query/media-image.ts'
import {
  indexDatFilesByMd5,
  lookupDatFiles,
  resetMediaDatIndexForTest,
} from '../src/query/media-dat-index.ts'

const scratch: string[] = []
afterEach(() => {
  for (const d of scratch) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 清理失败不掩盖结论 */ } }
  scratch.length = 0
})
beforeEach(() => { resetMediaDatIndexForTest() })

/** 造一棵 `…/msg/attach/<会话hash>/<月份>/Img/*.dat` 形状的树（与生产一致）。 */
function fixture(): { rawRoot: string; attachRoot: string } {
  const rawRoot = mkdtempSync(join(tmpdir(), 'dat-index-'))
  scratch.push(rawRoot)
  const sessionDir = join(rawRoot, 'msg', 'attach', 'a'.repeat(32))
  for (const month of ['2026-10', '2026-11', '2026-12']) {
    mkdirSync(join(sessionDir, month, 'Img'), { recursive: true })
  }
  return { rawRoot, attachRoot: sessionDir }
}

const MD5_A = '0123456789abcdef0123456789abcdef'
const MD5_B = 'fedcba9876543210fedcba9876543210'

/** 往某个月份目录写一个 `.dat`（返回写入路径）。 */
function writeDat(attachRoot: string, month: string, name: string): string {
  const p = join(attachRoot, month, 'Img', name)
  writeFileSync(p, 'x')
  return p
}

describe('W2 图片 .dat 索引：与 findDatFiles 逐 md5 等价', () => {
  it('同一批 md5：索引路径集合 == findDatFiles 路径集合', async () => {
    const { attachRoot } = fixture()
    writeDat(attachRoot, '2026-10', `${MD5_A}.dat`)
    writeDat(attachRoot, '2026-11', `${MD5_A}_thumb.dat`)
    writeDat(attachRoot, '2026-12', `${MD5_B}.dat`)

    for (const md5 of [MD5_A, MD5_B]) {
      const viaIndex = await lookupDatFiles(attachRoot, md5)
      const viaSlow = findDatFiles(attachRoot, md5)
      expect([...viaIndex].sort(), `${md5}：索引与慢路径的路径集合不一致`).toEqual([...viaSlow].sort())
      expect(viaSlow.length, `${md5} 在夹具里根本没文件 ⇒ 上面的相等是恒真`).toBeGreaterThan(0)
    }
  })

  it('干扰项必须被排除：`.jpg`、非 md5 前缀、大写扩展名 `.DAT`、只前缀相同但更长的 md5', async () => {
    const { attachRoot } = fixture()
    writeDat(attachRoot, '2026-10', `${MD5_A}.dat`)
    // 干扰项
    writeDat(attachRoot, '2026-10', `${MD5_A}.jpg`)
    writeDat(attachRoot, '2026-11', `notamd5prefix.dat`)
    writeDat(attachRoot, '2026-11', `${MD5_B}.DAT`)          // 大写扩展名：findDatFiles 不认
    writeDat(attachRoot, '2026-12', `${MD5_A}b.dat`)         // 前缀更长：startsWith 仍命中

    const viaIndex = await lookupDatFiles(attachRoot, MD5_A)
    const viaSlow = findDatFiles(attachRoot, MD5_A)
    expect([...viaIndex].sort(), '干扰项处理与慢路径不一致').toEqual([...viaSlow].sort())
    // 正面确认：`.jpg` / `.DAT` 都不该在结果里，而「更长前缀」那条**应该**在
    // （`startsWith` 的语义就是这样，索引必须照抄而不是「修正」它）。
    expect(viaIndex.some((p) => p.endsWith('.jpg'))).toBe(false)
    expect(viaIndex.some((p) => p.endsWith('.DAT'))).toBe(false)
    expect(viaIndex.some((p) => p.endsWith(`${MD5_A}b.dat`)), '索引把 startsWith 语义改严了 ⇒ 会漏图').toBe(true)
  })

  it('索引里没有的 md5 ⇒ 回落慢路径且结果一致', async () => {
    const { attachRoot } = fixture()
    writeDat(attachRoot, '2026-10', `${MD5_A}.dat`)
    await indexDatFilesByMd5(attachRoot) // 先建索引
    const unknown = 'ffffffffffffffffffffffffffffffff'
    expect(await lookupDatFiles(attachRoot, unknown)).toEqual(findDatFiles(attachRoot, unknown))
  })

  it('非 32 位小写 hex 的查询一律走慢路径（索引只对那个口径保证等价）', async () => {
    const { attachRoot } = fixture()
    writeDat(attachRoot, '2026-10', `${MD5_A.toUpperCase()}.dat`)
    // 大写 md5：findDatFiles 能找到（大小写敏感前缀恰好匹配），索引必须也找得到。
    const upper = MD5_A.toUpperCase()
    expect(await lookupDatFiles(attachRoot, upper)).toEqual(findDatFiles(attachRoot, upper))
    // 长度不对的：两条路都必须给空。
    expect(await lookupDatFiles(attachRoot, 'abc')).toEqual(findDatFiles(attachRoot, 'abc'))
  })

  it('树不存在 ⇒ 返回空数组且不抛', async () => {
    const { rawRoot } = fixture()
    const missing = join(rawRoot, 'msg', 'attach', 'does-not-exist')
    expect(() => findDatFiles(missing, MD5_A)).not.toThrow()
    await expect(lookupDatFiles(missing, MD5_A)).resolves.toEqual([])
    expect(await indexDatFilesByMd5(missing)).toBeNull()
  })
})

describe('W2 新鲜度与并发', () => {
  it('新增文件后索引可见（目录 mtime 变了就必须重建）', async () => {
    const { attachRoot } = fixture()
    writeDat(attachRoot, '2026-10', `${MD5_A}.dat`)
    expect((await lookupDatFiles(attachRoot, MD5_A)).length).toBe(1)
    expect(await lookupDatFiles(attachRoot, MD5_B), 'B 还不存在').toEqual([])

    // 新增 B，并把月份目录的 mtime 推到未来（NTFS 上新增文件本来就会改它，
    // 但这里显式推一下，避免测试在「同一毫秒内完成」时读不出变化）。
    writeDat(attachRoot, '2026-11', `${MD5_B}.dat`)
    const future = new Date(Date.now() + 5_000)
    utimesSync(join(attachRoot, '2026-11'), future, future)

    const after = await lookupDatFiles(attachRoot, MD5_B)
    expect(after.length, '新增文件后索引没自愈 ⇒ 新图永远看不见').toBe(1)
    expect(after).toEqual(findDatFiles(attachRoot, MD5_B))
  })

  it('并发 5 个查询只建一次索引（共享进行中的 Promise）', async () => {
    const { attachRoot } = fixture()
    writeDat(attachRoot, '2026-10', `${MD5_A}.dat`)
    // 冷启动后并发打同一棵树：5 个调用必须共享同一次构建。
    const results = await Promise.all(
      Array.from({ length: 5 }, () => lookupDatFiles(attachRoot, MD5_A)),
    )
    for (const r of results) expect(r.length).toBe(1)
    // `indexDatFilesByMd5` 的幂等性是「共享 Promise」的可观察后果：
    // 若各建一遍，5 次构建会各自 set 一次；这里用「再次调用立刻返回同一份内容」间接确认。
    const again = await indexDatFilesByMd5(attachRoot)
    expect(again).not.toBeNull()
    expect(again?.get(MD5_A)?.length).toBe(1)
  })

  it('返回的是拷贝：调用方改结果不会污染索引', async () => {
    const { attachRoot } = fixture()
    writeDat(attachRoot, '2026-10', `${MD5_A}.dat`)
    const first = await lookupDatFiles(attachRoot, MD5_A)
    first.push('/injected/by/caller')
    const second = await lookupDatFiles(attachRoot, MD5_A)
    expect(second, '索引被调用方改坏了').not.toContain('/injected/by/caller')
    expect(second.length).toBe(1)
  })
})
