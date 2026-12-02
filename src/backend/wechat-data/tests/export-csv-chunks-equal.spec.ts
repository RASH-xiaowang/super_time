// @vitest-environment node
/**
 * `exportCsv` 分块化之后**逐字节等价**（2026-11-30 W6）。
 *
 * ## 为什么必须 `toBe`
 *
 * 用户拿到手的是文件本体。CSV 少一个 `\r\n` 就是少一行、多一个就是多一条空记录；
 * 这类差异**不抛异常、不进日志**，只有打开文件才发现。所以判据是严格字符串相等。
 *
 * ## 测的两层
 *
 * ① **写盘核心**：`csvChunks` 拼回去 === `buildCsv`。`buildCsv` 就是改前那一条
 *    （`Array.from(csvChunks(...)).join('')`），所以这一层是「同一个字节序列」的直接判据。
 * ② **落盘**：`exportCsv` 写到磁盘的字节 === `Buffer.from(buildCsv(...))`。
 *    改后走 `writeChunksAtomic`（逐块 UTF-8），只有比字节才能同时钉住「编码没变」
 *    与「原子写没吞内容」。
 *
 * ⚠️ ② 的基准也要先过 `Buffer.from(...,'utf8')`：含**孤立 UTF-16 代理**的单元格
 * （隐私片段里真有，如 `\uDE03`）在写盘时会被折成 U+FFFD，那是**写盘本身**的性质
 * （改前 `writeFileSync` 一样），不该算到分块头上。
 *
 * ## 样本覆盖（判据要求的五种 + 跨块边界）
 *
 * 空集 / 单行 / 含逗号与双引号 / 多列 / 含换行（CRLF、LF、裸 CR）；
 * 内部块 = `TXT_CHUNK_MSGS` = 200 行 ⇒ 用 431 行跨三块。
 *
 * @module export-csv-chunks-equal
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCsv, csvChunks, UTF8_BOM } from '../src/query/export-format.ts'
import { cancellableCsvRows, isExportCsvKind } from '../src/query/export-csv-rows.ts'
import { queryContacts } from '../src/query/contacts.ts'
import { queryFiles } from '../src/query/files.ts'
import { exportCsv } from '../src/query/export.ts'

const BOM = UTF8_BOM
const scratch: string[] = []
afterEach(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true })
  scratch.length = 0
})
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(d)
  return d
}

/** 收集分块（与 `writeChunksAtomic` 的拼接顺序一致）。 */
function collect(chunks: Iterable<string>): string {
  let out = ''
  for (const c of chunks) out += c
  return out
}

/**
 * 判据要求的那几种刁钻单元格。
 *
 * 每条都对应一个真实的坏法：
 *  - 逗号/分号 ⇒ 不加引号就把一行拆成多列；
 *  - 双引号 ⇒ 必须成对转义；
 *  - CRLF / LF / 裸 CR ⇒ 块间补分隔符时最容易少一个换行；
 *  - 前后空格 ⇒ 某些工具会裁掉；
 *  - 空串 ⇒ 必须是 `""` 而不是空。
 */
const TRICKY: readonly string[][] = [
  ['单行'],
  ['含,逗号', '含"双引号"', '含;分号'],
  ['多\n行', 'CRLF\r\n第二行', '裸\rcarriage'],
  ['  前后空格  ', ''],
  ['<script>alert("x")</script> & <b>'],
  ['🎀😛🎉', '代理对不能切一半'],
]

/** 造 N 行 × cols 列，单元格里轮着放刁钻样本。 */
function manyRows(count: number, cols: number): string[][] {
  const out: string[][] = []
  for (let i = 0; i < count; i += 1) {
    const t = TRICKY[i % TRICKY.length] as readonly string[]
    out.push(Array.from({ length: cols }, (_, c) => (t[c % t.length] as string) + '#' + String(i)))
  }
  return out
}

describe('① 写盘核心：csvChunks ⇒ buildCsv 逐字节等价', () => {
  const header = ['列一', '列二', '列三', '列四', '列五']

  it('空集：只有表头 + 一个 CRLF，且以 BOM 开头', () => {
    expect(collect(csvChunks(header, []))).toBe(buildCsv(header, []))
    expect(collect(csvChunks(header, []))).toBe(BOM + '"列一","列二","列三","列四","列五"\r\n')
  })

  it('单行：与 buildCsv 完全相同', () => {
    const rows = [['a', 'b', 'c', 'd', 'e']]
    expect(collect(csvChunks(header, rows))).toBe(buildCsv(header, rows))
    expect(collect(csvChunks(header, rows))).toBe(BOM + '"列一","列二","列三","列四","列五"\r\n"a","b","c","d","e"\r\n')
  })

  it('含逗号与双引号：每个单元格都被引号包住，内部引号成对', () => {
    const rows = [['张三, "大" 张', 'x', 'y', 'z', 'w']]
    const csv = collect(csvChunks(header, rows))
    expect(csv).toBe(buildCsv(header, rows))
    expect(csv).toContain('"张三, ""大"" 张"')
  })

  it('多列：每行都是 5 列，且列数由「引号 + 逗号」唯一决定', () => {
    // 这一条刻意用**不含换行**的样本：`manyRows` 里的单元格本身含 `\r\n`，
    // 按 `\r\n` 切会多切（这正是下一条用例要证明的），所以列数不能那样数。
    const rows = Array.from({ length: 5 }, (_, i) => ['a' + String(i), 'b', 'c', 'd', 'e'])
    const csv = collect(csvChunks(header, rows))
    expect(csv).toBe(buildCsv(header, rows))
    const lines = csv.slice(1).trimEnd().split('\r\n')
    expect(lines.length).toBe(rows.length + 1)
    for (const line of lines) expect((line.match(/","/g) ?? []).length + 1).toBe(header.length)
  })

  it('含换行（CRLF / LF / 裸 CR）：单元格里的换行不增加记录数', () => {
    const rows = [['a\r\nb', 'c\nd', 'e\rf', 'g', 'h']]
    const csv = collect(csvChunks(header, rows))
    expect(csv).toBe(buildCsv(header, rows))
    // 三条换行都在引号内部 ⇒ 用「引号 + CRLF + 引号」切，仍然只有 1 条数据记录。
    expect(csv.slice(1).split('\r\n"').length).toBe(2)
  })

  it('431 行跨块边界：拼回去与 buildCsv **严格相等**（toBe）', () => {
    const rows = manyRows(431, header.length)
    expect(collect(csvChunks(header, rows))).toBe(buildCsv(header, rows))
  })

  it('每个中间块都以 CRLF 开头、末块以 CRLF 收尾', () => {
    const blocks = Array.from(csvChunks(header, manyRows(431, 5)))
    expect(blocks.length, '431 行必须切成多块，否则这条断言什么都没测').toBeGreaterThan(2)
    for (const b of blocks.slice(1)) expect(b.startsWith('\r\n')).toBe(true)
    expect(blocks[blocks.length - 1]?.endsWith('\r\n')).toBe(true)
  })

  it('行源是生成器（一条一条算）时结果不变 —— 这正是 exportCsv 现在的形状', () => {
    const rows = manyRows(431, header.length)
    const lazy = (function* (): Generator<string[]> { yield* rows })()
    expect(collect(csvChunks(header, lazy))).toBe(buildCsv(header, rows))
  })
})

describe('② cancellableCsvRows：取消逐行生效，且不改内容', () => {
  it('未取消时内容逐字节不变（只是多了一层检查）', () => {
    const rows = manyRows(431, 5)
    // `cancellableCsvRows` 产出的是**行**（string[]），不是 CSV 文本块 ——
    // 所以先比行源本身，再比它拼出来的 CSV。直接把它喂给 `collect`（收集 string）
    // 是类型错误，也是「把两层搞混」的信号。
    // header 用本 block 自己的（① 的作用域不外溢）。
    const hdr = ['列一', '列二', '列三', '列四', '列五']
    expect(Array.from(cancellableCsvRows(rows))).toEqual(rows)
    expect(collect(csvChunks(hdr, cancellableCsvRows(rows)))).toBe(buildCsv(hdr, rows))
  })

  it('消费到第 2 行就抛出（不是等整段跑完）', () => {
    const ac = new AbortController()
    const g = cancellableCsvRows([['a'], ['b'], ['c']], ac.signal)
    expect(g.next().done).toBe(false)
    ac.abort()
    expect(() => g.next()).toThrow(/取消|abort/i)
  })

  it('一开始就已取消 ⇒ 一次都不 yield', () => {
    const ac = new AbortController()
    ac.abort()
    const g = cancellableCsvRows([['a']], ac.signal)
    expect(() => g.next()).toThrow(/取消|abort/i)
  })
})

describe('③ isExportCsvKind：未知 kind 仍要抛错', () => {
  it('六种已知 kind 全为 true', () => {
    for (const k of ['contacts', 'favorites', 'files', 'records', 'moments', 'privacy']) expect(isExportCsvKind(k)).toBe(true)
  })

  it('拼错/空串为 false（exportCsv 据此抛「未知导出类型」而不是产出空文件）', () => {
    for (const k of ['', 'contact', 'CONTACTS', 'bogus']) expect(isExportCsvKind(k)).toBe(false)
  })
})

// ---------------------------------------------------------------- 端到端（真落盘）

/**
 * 改前 `exportCsv` 的 contacts 表头与 12 列构造，**在这里重抄一遍**。
 *
 * 为什么不 import `contactCsvRows`：基准若从被测模块推出来，「等价」就是自证 ——
 * 行源改了列顺序，两边会一起变，断言照样绿。这里只借 `queryContacts`（改前也调它）
 * 拿原始数据，列的顺序/取值表达式是独立的一份。
 */
const CONTACT_HEADER = ['显示名', '备注', '昵称', '微信号', '别名', '企业名称', '类型', '首字母', '全拼', '群成员数', '群主', '所在群']

/** 改前 contacts 分支的产物（基准）。 */
function referenceContactCsv(decryptedDir: string, category?: string): string {
  const env = queryContacts(decryptedDir, category ? { category } : undefined)
  const rows = env.contacts.map(c => [
    c.displayName ?? '',
    c.remark ?? '',
    c.nickName ?? '',
    c.username ?? '',
    c.alias ?? '',
    c.enterpriseName ?? '',
    c.localTypeLabel ?? c.category ?? '',
    c.initial ?? '',
    c.quanPin ?? '',
    c.memberCount != null ? String(c.memberCount) : '',
    c.owner ?? '',
    c.groupName ?? '',
  ])
  return buildCsv(CONTACT_HEADER, rows)
}

/**
 * 造一个最小但真实的联系人库。
 *
 * `samples` 刻意把判据的五种样本都放进去：逗号、双引号、CRLF、LF、空串、代理对。
 * @param decrypted - 数据根下的 `decrypted/`。
 * @param samples - 备注/昵称共用的取值（空数组 = 只有表头的空库）。
 */
function makeRoot(decrypted: string, samples: readonly string[]): void {
  mkdirSync(join(decrypted, 'contact'), { recursive: true })
  const db = new DatabaseSync(join(decrypted, 'contact', 'contact.db'))
  db.exec(`CREATE TABLE contact (
    id INTEGER, username TEXT, local_type INTEGER, alias TEXT, delete_flag INTEGER,
    remark TEXT, remark_pin_yin_initial TEXT, nick_name TEXT, pin_yin_initial TEXT, quan_pin TEXT,
    remark_quan_pin TEXT, big_head_url TEXT, small_head_url TEXT, description TEXT, is_in_chat_room INTEGER
  )`)
  const ins = db.prepare(`INSERT INTO contact
    (id, username, local_type, remark, remark_pin_yin_initial, nick_name, pin_yin_initial, quan_pin, remark_quan_pin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  samples.forEach((s, i) => { ins.run(i + 1, 'wxid_' + String(i), 1, s, 'Z', s, '', 'pinyin', 'pinyin') })
  db.close()
}

/** 新造一个「数据根 + decrypted」并返回 decrypted 路径。 */
function newRoot(samples: readonly string[]): string {
  const decrypted = join(tempDir('csv-chunks-'), 'wechat-data', 'decrypted')
  makeRoot(decrypted, samples)
  return decrypted
}

/**
 * 造 `count` 条 hardlink 索引（`image_hardlink_info_v4`），用于验证 `files` 的**多页**翻页。
 *
 * 为什么单独造：`files` 是六条分支里唯一改动了翻页逻辑的一条（改前一次攒完、
 * 改后逐页 yield）。页宽若写错（例如把 `limit` 当「本次要的条数」），
 * 会静默只导出第一页 —— 那是最容易漏、也最像「导出成功」的失败形态。
 * @param decrypted - `decrypted/` 根。
 * @param count - 行数（用例取 1200 > 两页 500）。
 */
function makeHardlink(decrypted: string, count: number): void {
  mkdirSync(join(decrypted, 'hardlink'), { recursive: true })
  const db = new DatabaseSync(join(decrypted, 'hardlink', 'hardlink.db'))
  db.exec('CREATE TABLE image_hardlink_info_v4 (md5 TEXT, file_name TEXT, file_size INTEGER, modify_time INTEGER, dir1 INTEGER, dir2 INTEGER)')
  const ins = db.prepare('INSERT INTO image_hardlink_info_v4 VALUES (?, ?, ?, ?, ?, ?)')
  for (let i = 0; i < count; i += 1) {
    // modify_time 递减：ORDER BY modify_time DESC 的次序即插入次序，结果可预测。
    ins.run(String(i).padStart(32, '0'), 'img_' + String(i) + '.dat', 1000 + i, 1700000000 - i, 0, 0)
  }
  db.close()
}

/** 改前 `files` 分支的产物（基准）：一次攒完。 */
function referenceFilesCsv(decrypted: string): string {
  const header = ['MD5', '文件名', '类目', '大小', '修改时间', '来源月份', '来源会话', '来源用户名']
  const rows: string[][] = []
  let offset = 0
  for (;;) {
    const env = queryFiles(decrypted, 500, offset)
    for (const f of env.files) {
      rows.push([
        f.md5, f.fileName, f.category, String(f.fileSize), String(f.modifyTime),
        f.sourceMonth ?? '', f.sessionName ?? f.sourceTalker ?? '', f.sessionUsername ?? f.sourceUsername ?? '',
      ])
    }
    offset += env.files.length
    if (env.files.length === 0 || offset >= env.total) break
  }
  return buildCsv(header, rows)
}

const SAMPLE_VALUES: readonly string[] = ['张三, "大" 张', '多\n行', 'CRLF\r\n行', '', '🎀 代理对', '  空格  ']

describe('④ 端到端：exportCsv 落盘字节 === buildCsv 的字节', () => {
  it('contacts（6 行，含逗号/双引号/换行/空串/代理对）', async () => {
    const decrypted = newRoot(SAMPLE_VALUES)
    const dest = join(tempDir('csv-dest-'), 'contacts.csv')
    const r = await exportCsv(decrypted, 'contacts', undefined, dest)
    const want = Buffer.from(referenceContactCsv(decrypted), 'utf8')
    expect(r.count).toBe(SAMPLE_VALUES.length)
    expect(readFileSync(dest).equals(want)).toBe(true)
    // 防空转：产物必须真的包含那几种难缠样本，否则上面比的是两份「表头」。
    const text = readFileSync(dest, 'utf8')
    expect(text).toContain('"张三, ""大"" 张"')
    expect(text).toContain('CRLF\r\n行')
    expect(text).toContain('"🎀 代理对"')
  })

  it('contacts 空库：只有表头，仍是带 BOM 的一行', async () => {
    const decrypted = newRoot([])
    const dest = join(tempDir('csv-dest-'), 'empty.csv')
    const r = await exportCsv(decrypted, 'contacts', undefined, dest)
    expect(r.count).toBe(0)
    expect(readFileSync(dest, 'utf8')).toBe(referenceContactCsv(decrypted))
    expect(readFileSync(dest, 'utf8')).toBe(BOM + CONTACT_HEADER.map(h => '"' + h + '"').join(',') + '\r\n')
  })

  it('contacts 单行：与 buildCsv 逐字节相同', async () => {
    const decrypted = newRoot(['只有一行'])
    const dest = join(tempDir('csv-dest-'), 'one.csv')
    const r = await exportCsv(decrypted, 'contacts', undefined, dest)
    expect(r.count).toBe(1)
    expect(readFileSync(dest).equals(Buffer.from(referenceContactCsv(decrypted), 'utf8'))).toBe(true)
  })

  it('未知 kind 仍抛「未知导出类型」，且不落任何文件', async () => {
    const decrypted = newRoot(SAMPLE_VALUES)
    const dest = join(tempDir('csv-dest-'), 'bogus.csv')
    await expect(exportCsv(decrypted, 'bogus', undefined, dest)).rejects.toThrow(/未知导出类型/)
    expect(readdirSync(join(dest, '..')).length).toBe(0)
  })

  it('取消令牌已中止：一个字节都不落盘（写前那道检查）', async () => {
    const decrypted = newRoot(SAMPLE_VALUES)
    const dir = tempDir('csv-cancel-')
    const dest = join(dir, 'cancelled.csv')
    const ac = new AbortController()
    ac.abort()
    await expect(exportCsv(decrypted, 'contacts', undefined, dest, undefined, { signal: ac.signal }))
      .rejects.toThrow(/取消|abort/i)
    // 目录里必须空（连 `.partial-` 都不能留）。
    expect(readdirSync(dir)).toEqual([])
  })

  it('成功路径不留 .partial- 残留，且目录里只有产物本身', async () => {
    const decrypted = newRoot(SAMPLE_VALUES)
    const dir = tempDir('csv-partial-')
    const dest = join(dir, 'ok.csv')
    await exportCsv(decrypted, 'contacts', undefined, dest)
    expect(readdirSync(dir)).toEqual(['ok.csv'])
    // 防空转：先证明这个判据**能**看见 partial 名字。
    writeFileSync(join(dir, 'x.partial-1-1'), '')
    expect(readdirSync(dir).filter(n => n.includes('.partial-'))).toEqual(['x.partial-1-1'])
  })

  it('files 跨 3 页（1200 行 > 500/页）：一条不少，且与「一次攒完」逐字节相同', async () => {
    const decrypted = newRoot([])
    makeHardlink(decrypted, 1200)
    const dest = join(tempDir('csv-files-'), 'files.csv')
    const r = await exportCsv(decrypted, 'files', undefined, dest)
    // 只导出第一页（500）是这条分支最像「成功」的坏法。
    expect(r.count, 'files 只翻了一页 ⇒ 后 700 行静默丢了').toBe(1200)
    expect(readFileSync(dest).equals(Buffer.from(referenceFilesCsv(decrypted), 'utf8'))).toBe(true)
    // 防空转：产物里确实有第 1200 条（最后一条），不是「两份都只有 500 行」。
    expect(readFileSync(dest, 'utf8')).toContain('img_1199.dat')
  })
})
