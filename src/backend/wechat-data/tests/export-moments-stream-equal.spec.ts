// @vitest-environment node
/**
 * `exportMoments` 四条格式的**逐字节等价**。
 *
 * ## 为什么用 `toBe` 而不是 `toEqual`
 *
 * 这四条路径的输出会被用户直接打开（CSV 进 Excel、TXT 进记事本、HTML 进浏览器）。
 * 任何"只差一个换行/一个空格"的差异都不算等价：CSV 差一个 `\n` 会多出一行空记录，
 * HTML 里 `📍 ` 多一个空格就是与旧导出文件不一致，TXT 少一个 `---` 分隔符会让人
 * 分不清两条动态。所以判据必须是 `toBe`（严格字符相等）。
 *
 * ## 基准从哪来
 *
 * 基准是**改造前的原实现**，逐行抄在下面（`referenceCsv` / `referenceTxt` /
 * `referenceJson` / `referenceHtml`）。不 import 旧版本 —— 旧版本已被删除，
 * 若基准也从被测模块推出来，「等价」就变成了自证。
 *
 * ## 覆盖的样本形状
 *
 * 必须覆盖到所有分支：有/无正文、有/无位置、有/无 link_url、多图/单图、
 * 多视频、有/无点赞、有/无评论、正文含 `,` 与 `"`（CSV 转义）、空数组。
 * @module export-moments-stream-equal
 */
import { describe, expect, it } from 'vitest'
import type { MomentItem } from '../src/types.ts'
import {
  MOMENTS_CSV_HEADER,
  momentsCsvChunks,
  momentsHtmlChunks,
  momentsJsonChunks,
  momentsTxtChunks,
} from '../src/query/export-moments-render.ts'

const NL = String.fromCharCode(10)

/** 收集同步分块。 */
function collect(chunks: Iterable<string>): string {
  let out = ''
  for (const c of chunks) out += c
  return out
}

/** 收集异步分块。 */
async function collectAsync(chunks: AsyncIterable<string>): Promise<string> {
  let out = ''
  for await (const c of chunks) out += c
  return out
}

// ---------------------------------------------------------------- 基准实现

function csvCell(v: string): string {
  return '"' + v.replace(/"/g, '""') + '"'
}

function referenceCsv(items: readonly MomentItem[]): string {
  const lines = ['时间,作者,内容,图片数,视频数,位置,链接标题,链接URL']
  for (const m of items) {
    lines.push(csvCell(m.time) + ',' + csvCell(m.author) + ',' + csvCell(m.text) + ',' + String(m.images.length) + ',' + String(m.videos.length) + ',' + csvCell(m.location) + ',' + csvCell(m.link_title) + ',' + csvCell(m.link_url ?? ''))
  }
  return lines.join(NL)
}

function referenceTxt(items: readonly MomentItem[]): string {
  const lines: string[] = []
  for (const m of items) {
    lines.push(m.time + ' ' + m.author)
    if (m.text) lines.push(m.text)
    const tags: string[] = []
    if (m.images.length > 0) tags.push('图片×' + String(m.images.length))
    if (m.videos.length > 0) tags.push('视频×' + String(m.videos.length))
    if (m.location) tags.push('📍' + m.location)
    if (m.link_title) tags.push('🔗' + m.link_title + (m.link_url ? ' ' + m.link_url : ''))
    if (tags.length > 0) lines.push(tags.join('  '))
    lines.push('---')
  }
  return lines.join(NL)
}

function referenceJson(items: readonly MomentItem[]): string {
  return JSON.stringify(items, null, 2)
}

// ---------------------------------------------------------------- 样本

/** 造一条动态；只给需要的字段，其余按真实形状补空。 */
function moment(over: Partial<MomentItem>): MomentItem {
  return {
    tid: 't0',
    username: 'wxid_a',
    author: '作者甲',
    text: '',
    ts: 1704067200,
    time: '2024-01-01 08:00',
    media_count: 0,
    media_desc: '',
    images: [],
    videos: [],
    location: '',
    link_title: '',
    is_self: false,
    likes: [],
    comments: [],
    ...over,
  }
}

const img = (md5: string) => ({ thumb: '', url: '', key: '', md5 })
const vid = { url: '', thumb: '', key: '', md5: '', duration: 12 }

const SAMPLE: MomentItem[] = [
  // 有正文 + 位置 + 链接（有 URL）+ 多图 + 多视频 + 点赞 + 评论
  moment({
    tid: 't1', author: '张三', text: '今天去了公园', time: '2024-03-05 10:11',
    images: [img('a1'), img('a2'), img('a3')],
    videos: [vid, { ...vid, md5: 'v2' }],
    location: '南宁市青秀山',
    link_title: '一篇文章', link_url: 'https://example.com/x?a=1&b=2',
    likes: [{ username: 'wxid_b', nickname: '李四' }],
    comments: [
      { username: 'wxid_c', nickname: '王五', to_username: '', to_nickname: '', content: '好看', ts: 1 },
      { username: 'wxid_d', nickname: '', to_username: '', to_nickname: '', content: '', ts: 2 },
    ],
  }),
  // 无正文、无位置、无链接、无图无视频（纯空动态）
  moment({ tid: 't2', author: '李四', time: '2024-03-06 00:00' }),
  // 单图（HTML 走 single 分支）+ 链接无 URL
  moment({
    tid: 't3', author: '王五', text: '一张图', time: '2024-03-07 23:59',
    images: [img('b1')], link_title: '无链接的标题',
  }),
  // 正文含逗号与双引号（CSV 转义）+ 正文含换行（TXT 多行块）
  moment({
    tid: 't4', author: '赵"六", 带逗号', text: '第一行, 有逗号\n第二行 有"引号"',
    time: '2024-03-08 12:00', location: '北京',
  }),
  // 只有视频
  moment({ tid: 't5', author: '孙七', time: '2024-03-09 09:00', videos: [vid] }),
  // likes 里 nickname 为空、只有 username（HTML 的 `l.nickname || l.username` 分支）
  moment({
    tid: 't6', author: '周八', text: 'likes 回退', time: '2024-03-10 09:00',
    likes: [{ username: 'wxid_e', nickname: '' }],
  }),
  // 评论里 nickname 为空、content 为空（HTML 的两处回退）
  moment({
    tid: 't7', author: '吴九', time: '2024-03-11 09:00',
    comments: [{ username: 'wxid_f', nickname: '', to_username: '', to_nickname: '', content: '', ts: 3 }],
  }),
]

describe('exportMoments 四条格式逐字节等价', () => {
  it('CSV：分块拼起来与改造前 lines.join(NL) 完全相等', () => {
    expect(collect(momentsCsvChunks(SAMPLE))).toBe(referenceCsv(SAMPLE))
  })

  it('CSV：表头常量与改造前一致（不带 BOM）', () => {
    expect(MOMENTS_CSV_HEADER).toBe('时间,作者,内容,图片数,视频数,位置,链接标题,链接URL')
    expect(MOMENTS_CSV_HEADER.startsWith('\uFEFF'), '改造前的朋友圈 CSV 没有 BOM，加了就是字节不等价').toBe(false)
  })

  it('TXT：分块拼起来与改造前 lines.join(NL) 完全相等', () => {
    expect(collect(momentsTxtChunks(SAMPLE))).toBe(referenceTxt(SAMPLE))
  })

  it('JSON：分块拼起来与 JSON.stringify(items, null, 2) 完全相等', () => {
    expect(collect(momentsJsonChunks(SAMPLE))).toBe(referenceJson(SAMPLE))
  })

  it('JSON：空数组仍是 `[]`（没有内层换行）', () => {
    expect(collect(momentsJsonChunks([]))).toBe('[]')
    expect(collect(momentsJsonChunks([]))).toBe(referenceJson([]))
  })

  it('CSV / TXT：空输入与改造前一致（CSV 只剩表头，TXT 空串）', () => {
    expect(collect(momentsCsvChunks([]))).toBe(referenceCsv([]))
    expect(collect(momentsCsvChunks([]))).toBe(MOMENTS_CSV_HEADER)
    expect(collect(momentsTxtChunks([]))).toBe('')
    expect(collect(momentsTxtChunks([]))).toBe(referenceTxt([]))
  })

  it('CSV / TXT：末行不带换行（多一个 \\n 就多一条空记录）', () => {
    const csv = collect(momentsCsvChunks(SAMPLE))
    expect(csv.endsWith(NL)).toBe(false)
    const txt = collect(momentsTxtChunks(SAMPLE))
    expect(txt.endsWith(NL)).toBe(false)
    // 末行必须是最后一条动态的 `---`，说明没有多补分隔
    expect(txt.endsWith('---')).toBe(true)
  })
})

describe('HTML 分块（不内嵌图片，mediaCtx 为空）', () => {
  it('拼起来与改造前 parts.join(\'\') 完全相等', async () => {
    const got = await collectAsync(momentsHtmlChunks(SAMPLE, { decodedDir: '' }))
    // 基准：逐行复刻改造前的 HTML 循环（mediaCtx 为 undefined 的那一支）
    const parts: string[] = []
    parts.push('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>微信朋友圈导出</title>')
    parts.push(referenceHeadingStyle + '</head><body><div class="wrap"><div class="hd"><h1>微信朋友圈</h1><p>共 ' + String(SAMPLE.length) + ' 条动态</p></div>')
    for (const m of SAMPLE) {
      parts.push('<div class="card"><div class="meta">' + esc(m.author) + ' · ' + esc(m.time) + '</div>')
      if (m.text) parts.push('<div class="content">' + esc(m.text) + '</div>')
      if (m.images.length > 0) parts.push('<div class="tag">图片×' + String(m.images.length) + '（未内嵌，重新导出时请勾选“HTML 内嵌离线图片”）</div>')
      if (m.videos.length > 0) parts.push('<div class="tag">视频×' + String(m.videos.length) + '（视频文件请用 ZIP 含媒体导出）</div>')
      if (m.location) parts.push('<div class="tag">📍' + esc(m.location) + '</div>')
      if (m.link_title) {
        const link = m.link_url ? ' href="' + esc(m.link_url) + '" target="_blank" rel="noopener"' : ''
        parts.push('<div class="tag"><a' + link + '>🔗' + esc(m.link_title) + '</a></div>')
      }
      if (m.likes.length > 0) parts.push('<div class="tag">❤ ' + esc(m.likes.map(l => l.nickname || l.username || '').join('、')) + '</div>')
      if (m.comments.length > 0) {
        parts.push('<div class="tag">💬 ' + String(m.comments.length) + ' 条评论</div>')
        for (const c of m.comments) {
          parts.push('<div class="tag" style="color:#555">' + esc((c.nickname || c.username) + (c.content ? '：' + c.content : '')) + '</div>')
        }
      }
      parts.push('</div>')
    }
    parts.push('</div></body></html>')
    expect(got).toBe(parts.join(''))
  })

  it('`📍` 后面没有空格（改造前就这样，加了就是字节不等价）', async () => {
    const html = await collectAsync(momentsHtmlChunks(SAMPLE, { decodedDir: '' }))
    expect(html).toContain('📍南宁市青秀山')
    expect(html.includes('📍 南宁市青秀山'), '`📍` 后面多了一个空格').toBe(false)
  })

  it('图片被禁时输出明确占位（不是空数组）', async () => {
    const html = await collectAsync(momentsHtmlChunks([SAMPLE[0]!], { decodedDir: '' }))
    expect(html).toContain('图片×3（未内嵌，重新导出时请勾选“HTML 内嵌离线图片”）')
  })

  it('链接是 `<a ...>🔗标题</a>` 一整块，不是「标题 + 单独 URL」', async () => {
    const html = await collectAsync(momentsHtmlChunks([SAMPLE[0]!], { decodedDir: '' }))
    expect(html).toContain('<a href="https://example.com/x?a=1&amp;b=2" target="_blank" rel="noopener">🔗一篇文章</a>')
  })

  it('视频有独立提示块', async () => {
    const html = await collectAsync(momentsHtmlChunks([SAMPLE[4]!], { decodedDir: '' }))
    expect(html).toContain('视频×1（视频文件请用 ZIP 含媒体导出）')
  })
})

// 与 `export-format.ts` 的 `htmlEscape` 同一份规则（基准侧独立实现，避免自证）。
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 改造前 HTML 头部 style 块 + `</style>` 闭合（逐字抄；漏掉 `</style>` 会让基准与真实现差 8 个字节）。 */
const referenceHeadingStyle = '<style>body{background:#f2f2f2;font-family:sans-serif;margin:0;padding:24px 12px;color:#222}.wrap{max-width:680px;margin:0 auto}.hd{text-align:center;margin-bottom:18px}.card{background:#fff;border-radius:12px;padding:14px 16px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}.meta{color:#888;font-size:12px;margin-bottom:6px}.content{font-size:14px;line-height:1.6;white-space:pre-wrap}.tag{color:#576b95;font-size:12px;margin-top:6px}.divider{text-align:center;color:#bbb;font-size:12px;margin:14px 0}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px}.grid img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;display:block}.grid.single{grid-template-columns:1fr;max-width:240px}</style>'
