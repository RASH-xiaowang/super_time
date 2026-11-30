/**
 * 导出流式化的**第一判据**：`*ChunksAsync` 与同步版**逐字节相同**（2026-11-30 W6）。
 *
 * ## 为什么这条 spec 比实现本身更重要
 *
 * 流式化的收益是「峰值内存从整份降到一块」，但代价是**输出可能差一个字节** ——
 * 多一个 `\r\n`、少一个 BOM、末尾换行不一致，都会让用户拿到的文件与改前不同。
 * 而这类差异**没有任何运行时错误**，只有在用户打开文件时才发现。
 *
 * 所以这里用 `toBe`（严格字符串相等）而不是 `toEqual`，并且每条相等断言后面都跟着
 * 「正面确认夹具真的覆盖到了那条路径」的断言 —— 夹具写错字段名（第一版就用过
 * `content` 而不是 `displayText`）会让两边都是空串、`toBe` 全绿而实际没测到正文。
 *
 * ## 覆盖
 *
 * 五种格式 × 两个分支（无媒体 / 带媒体链接），加上空集与单条消息两个边界，
 * 每条都跨块边界（431 条 ≫ 内部 `TXT_CHUNK_MSGS` = 200）。
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest'
import type { WechatMessage } from '../src/types.ts'
import {
  formatCsv,
  formatCsvChunksAsync,
  formatHtml,
  formatHtmlChunksAsync,
  formatJson,
  formatJsonChunksAsync,
  formatMarkdown,
  formatMarkdownChunksAsync,
  formatSql,
  formatSqlChunksAsync,
  formatTxt,
  formatTxtChunksAsync,
} from '../src/query/export-format.ts'
import type { ExportMediaEntry, ExportMediaLinks } from '../src/query/export-media.ts'

const USER = 'wxid_test'
const NOW = '2026-11-30 12:00'

/** 把异步生成器收成一个字符串（与写盘时的拼接顺序一致）。 */
async function collect(gen: AsyncIterable<string>): Promise<string> {
  let out = ''
  for await (const chunk of gen) out += chunk
  return out
}

/**
 * 刻意难缠的样本。
 *
 * 每一条都对应一个真实会出问题的字符/形状：
 * - `\r\n` / `\n` / 裸 `\r` 混用 ⇒ 块边界拼接时最容易多/少一个换行
 * - 引号 + 逗号 + 分号 ⇒ CSV / SQL 转义
 * - `<` `&` ⇒ HTML / XML 转义
 * - emoji（代理对，含 ZWJ 家庭）⇒ 按字符切块时不能切断
 * - 空正文 ⇒ 行首/行尾的空字段
 * - 制表符 ⇒ 某些格式会当分隔符
 * - 前后空格 ⇒ Markdown 的硬换行语义
 *
 * ⚠️ 字段名必须对：导出层读的是 `m.displayText`（不是 `content`）、`m.isSender` /
 * `m.type` / `m.createTime`（见 `export-format.ts#rowOf`）。
 */
const TRICKY: string[] = [
  '单行正文',
  '多行\n第二行\n第三行',
  '多行\r\nCRLF 第二行\r\n第三行',
  '裸回车\r第二段',
  '含"引号"与,逗号;与分号',
  '<script>alert("x")</script> & <b>bold</b>',
  '😀🎉 代理对不能切坏 👨‍👩‍👧‍👦',
  '制表符\t在这里\t两次',
  '  前后都有空格  ',
  '',
]

/**
 * 造 `count` 条消息：文本 / 图片 / 语音（有媒体）/ 表情（媒体缺失）/ 带 rich 的链接。
 * @param count - 条数。
 */
function makeMessages(count: number): WechatMessage[] {
  const base = { username: 'wxid_test', createTime: 1700000000 }
  const out: WechatMessage[] = []
  for (let i = 1; i <= count; i += 1) {
    // kind 按「每 10 条换一种」推进（`TRICKY` 有 10 条）：这样每一种难缠正文都会以
    // **文本消息**的身份出现一次，而不是被 `i % 5` 与 `i % 10` 的相位差挤掉
    // （第一版就是这么写的：多行样本一次都没成为正文，等价断言覆盖不到 `\r?\n` 替换）。
    const kind = Math.floor((i - 1) / TRICKY.length) % 5
    const text = TRICKY[i % TRICKY.length] as string
    const common = {
      ...base,
      localId: i,
      sortSeq: i,
      createTime: 1700000000 + i * 137,
      isSender: i % 3 === 0 ? 1 : 0,
      sender: i % 3 === 0 ? '我' : 'wxid_f' + String(i % 7),
    }
    if (kind === 1) {
      out.push({ ...common, type: 34, displayText: '[语音]', typeLabel: '语音' } as WechatMessage)
    } else if (kind === 2) {
      out.push({ ...common, type: 47, displayText: '[表情]', typeLabel: '表情' } as WechatMessage)
    } else if (kind === 3) {
      out.push({ ...common, type: 3, displayText: '[图片]', typeLabel: '图片' } as WechatMessage)
    } else if (kind === 4) {
      out.push({
        ...common,
        type: 49,
        displayText: text,
        typeLabel: '链接',
        rich: { type: 'appmsg', title: '标题 "引号"', url: 'https://example.com/?a=1&b=2' },
      } as WechatMessage)
    } else {
      out.push({ ...common, type: 1, displayText: text, typeLabel: '文本' } as WechatMessage)
    }
  }
  return out
}

/** 给语音造「成功」媒体、给表情造「缺失」媒体（覆盖 `resourceText` 的两个分支）。 */
function makeLinks(msgs: WechatMessage[]): ExportMediaLinks {
  const links: ExportMediaLinks = new Map()
  for (const m of msgs) {
    if (m.type !== 34 && m.type !== 47) continue
    const ok = m.type === 34
    const entry: ExportMediaEntry = {
      id: 'media_' + String(m.localId),
      kind: ok ? 'voice' : 'sticker',
      role: 'content',
      status: ok ? 'ok' : 'missing',
      label: ok ? '语音' : '表情',
      messageLocalId: m.localId,
      messageLocalIds: [m.localId],
      messageTime: m.createTime,
      sender: m.sender ?? '',
      ...(ok ? { archivePath: 'media/voices/' + String(m.localId) + '_voice.silk', mime: 'audio/silk', size: 1234 } : {}),
      ...(ok ? {} : { error: '原图不在本地：' + String(m.localId) }),
    }
    links.set(m.localId, [entry])
  }
  return links
}

/**
 * Markdown 的导语里带 `new Date().toLocaleString()`：同步与流式各自取一次，
 * 跨秒就会不同（那不是我方漂移）。用假时钟把两侧钉在同一毫秒。
 * @param fn - 要跑的函数。
 */
async function withFrozenDate<T>(fn: () => Promise<T>): Promise<T> {
  const RealDate = Date
  const FIXED = 1767225600000
  class FrozenDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(FIXED)
      else super(...(args as [number]))
    }
    // `Date.now` 是基类的静态成员 ⇒ 必须 `override`（TS4114）。
    static override now(): number {
      return FIXED
    }
  }
  const globals = globalThis as unknown as { Date: typeof Date }
  const saved = globals.Date
  globals.Date = FrozenDate as unknown as typeof Date
  try {
    return await fn()
  } finally {
    globals.Date = saved
  }
}

describe('导出流式：逐字节等价（五种格式）', () => {
  const msgs = makeMessages(431) // > 2×TXT_CHUNK_MSGS：确保跨块边界
  const links = makeLinks(msgs)

  it('夹具真的跨块、且真的带了媒体（防空转）', () => {
    // 块大小是 200：单块夹具会让「块间补分隔符」那段代码根本没被执行到。
    expect(msgs.length).toBeGreaterThan(400)
    expect(links.size).toBeGreaterThan(100)
  })

  it('CSV：无媒体列 / 带资源列都逐字节相同（BOM + CRLF + 转义）', async () => {
    const plain = await collect(formatCsvChunksAsync(msgs, USER))
    expect(plain, 'CSV 流式产物与同步版不一致（BOM / CRLF / 字段转义）').toBe(formatCsv(msgs, USER))
    expect(plain.charCodeAt(0), 'CSV 丢了 UTF-8 BOM').toBe(0xfeff)
    expect(plain, '样本没触发引号转义 ⇒ 覆盖不到转义路径').toContain('""')

    const withMedia = await collect(formatCsvChunksAsync(msgs, USER, undefined, links))
    expect(withMedia, 'CSV（带资源列）流式产物与同步版不一致').toBe(formatCsv(msgs, USER, links))
    expect(withMedia.split('\r\n')[0]).toContain('资源')
  })

  it('HTML：无媒体 / 带媒体附件都逐字节相同（含转义）', async () => {
    const plain = await collect(formatHtmlChunksAsync(msgs, USER, NOW))
    expect(plain, 'HTML 流式产物与同步版不一致').toBe(formatHtml(msgs, USER, NOW))
    expect(plain, 'HTML 没转义 <script> ⇒ 样本没覆盖到转义路径').not.toContain('<script>alert("x")</script>')
    expect(plain).toContain('&lt;script&gt;')

    const withMedia = await collect(formatHtmlChunksAsync(msgs, USER, NOW, undefined, links))
    expect(withMedia, 'HTML（带媒体）流式产物与同步版不一致').toBe(formatHtml(msgs, USER, NOW, links))
    expect(withMedia, '带媒体时没渲染附件块').toContain('class="media-list"')
  })

  it('Markdown：无媒体 / 带媒体都逐字节相同（时间已钉住）', async () => {
    await withFrozenDate(async () => {
      const plain = await collect(formatMarkdownChunksAsync(msgs, USER))
      expect(plain, 'Markdown 流式产物与同步版不一致').toBe(formatMarkdown(msgs, USER))
      expect(plain, '样本没覆盖多行正文 ⇒ 覆盖不到 `\\r?\\n` → 两空格 的替换').toContain('  第二行')

      const withMedia = await collect(formatMarkdownChunksAsync(msgs, USER, undefined, links))
      expect(withMedia).toBe(formatMarkdown(msgs, USER, links))
      expect(withMedia, '带媒体时没有图片/链接语法').toMatch(/!?\[[^\]]*\]\(media\//)
    })
  })

  it('SQL：无资源列 / 带 resources 列都逐字节相同（含单引号转义）', async () => {
    const plain = await collect(formatSqlChunksAsync(msgs, USER))
    expect(plain, 'SQL 流式产物与同步版不一致').toBe(formatSql(msgs, USER))
    expect(plain, '样本没触发单引号转义 ⇒ 覆盖不到 SQL 转义路径').toContain("''")

    const withMedia = await collect(formatSqlChunksAsync(msgs, USER, undefined, links))
    expect(withMedia).toBe(formatSql(msgs, USER, links))
    expect(withMedia).toContain('resources TEXT')
  })

  it('JSON：无资源 / 带 resources 都逐字节相同（缩进层级不能漂）', async () => {
    const plain = await collect(formatJsonChunksAsync(msgs, USER))
    expect(plain, 'JSON 流式产物与同步版不一致（缩进/逗号/换行）').toBe(formatJson(msgs, USER))
    // 逐条缩进最容易错：解析回来还要能对上条数与字段。
    const parsed = JSON.parse(plain) as Array<{ localId: number }>
    expect(parsed.length).toBe(msgs.length)
    expect(parsed[0]?.localId).toBe(1)

    const withMedia = await collect(formatJsonChunksAsync(msgs, USER, undefined, links))
    expect(withMedia).toBe(formatJson(msgs, USER, links))
    expect(withMedia, '带媒体时没有 resources 字段').toContain('"resources"')
  })

  it('TXT：既有范式不能被这次新增带偏', async () => {
    expect(await collect(formatTxtChunksAsync(msgs, USER))).toBe(formatTxt(msgs, USER))
    expect(await collect(formatTxtChunksAsync(msgs, USER, undefined, links))).toBe(formatTxt(msgs, USER, links))
  })

  it('空集：五种格式都逐字节相同（边界：没有块时不能多一个分隔符）', async () => {
    await withFrozenDate(async () => {
      expect(await collect(formatCsvChunksAsync([], USER))).toBe(formatCsv([], USER))
      expect(await collect(formatHtmlChunksAsync([], USER, NOW))).toBe(formatHtml([], USER, NOW))
      expect(await collect(formatMarkdownChunksAsync([], USER))).toBe(formatMarkdown([], USER))
      expect(await collect(formatSqlChunksAsync([], USER))).toBe(formatSql([], USER))
      expect(await collect(formatJsonChunksAsync([], USER))).toBe(formatJson([], USER))
      // `JSON.stringify([], null, 2)` 就是 `[]`（不带内层换行）。
      expect(await collect(formatJsonChunksAsync([], USER))).toBe('[]')
    })
  })

  it('单条消息：五种格式都逐字节相同（边界：只有一块且是最后一块）', async () => {
    const one = [makeMessages(1)[0] as WechatMessage]
    await withFrozenDate(async () => {
      expect(await collect(formatCsvChunksAsync(one, USER))).toBe(formatCsv(one, USER))
      expect(await collect(formatHtmlChunksAsync(one, USER, NOW))).toBe(formatHtml(one, USER, NOW))
      expect(await collect(formatMarkdownChunksAsync(one, USER))).toBe(formatMarkdown(one, USER))
      expect(await collect(formatSqlChunksAsync(one, USER))).toBe(formatSql(one, USER))
      expect(await collect(formatJsonChunksAsync(one, USER))).toBe(formatJson(one, USER))
    })
  })
})
