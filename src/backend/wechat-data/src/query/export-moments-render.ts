/**
 * `exportMoments` 的分块渲染器（四条格式各一个）。
 *
 * ## 为什么必须分块（实测，不是估算）
 *
 * 真实库 3,511 条动态、7,971 张图。跑一次四条路径的实测：
 *
 * | 格式 | 成品 | 拼串耗时 | 分块有无收益 |
 * |---|---|---|---|
 * | txt  | 0.83 MB | 1.8 ms  | 无 |
 * | csv  | 0.84 MB | 3.8 ms  | 无 |
 * | json | 8.72 MB | 17.2 ms | 有（峰值内存） |
 * | html（不内嵌图） | 1.57 MB | 1.2 ms | 无 |
 * | html + 内嵌图片 | **GB 级** | 分钟级 | **必须** |
 *
 * 而 `decoded_images/` 本地已归档 **103,820 个文件 / 15.72 GB**。HTML 又是界面上的
 * **默认格式**、内嵌图片也是**默认开启**（`moments-export.ts:23` 的
 * `DEFAULT_EMBED_HTML_IMAGES = true`）。
 *
 * 原实现把每张原图 `toString('base64')` 后 push 进 `parts` 数组，最后 `parts.join('')`：
 * 峰值 = 全部 base64 串 + 整份 HTML，且整个过程**一次不让出**（同步 for 循环里只有 await
 * 解锁图片，但 base64 与 join 都是纯 CPU）。默认路径下这不是「慢」，是必然 OOM。
 *
 * ## 逐字节等价是硬约束
 *
 * 四个生成器拼起来必须与改造前 `lines.join(NL)` / `JSON.stringify` / `parts.join('')`
 * **完全相同**。`export-moments-stream-equal.spec.ts` 用 `toBe` 严格比对字节。
 * 所以这里的字符串拼接顺序、`📍` 后面有没有空格、`<img>` 是否自闭合、`loading="lazy"`
 * 前后的空格，全部按原样抄，一个字符都不要"顺手整理"。
 *
 * @module export-moments-render
 */

import { htmlEscape } from './export-format.ts'
import { loadSnsImageOriginalBytes } from './export-sns-media.ts'
import type { SnsMediaContext } from './export-sns-media.ts'
import type { MomentItem } from '../types.ts'

/**
 * 换行符。
 *
 * 不 import `export-format.ts` 的常量：那边没有导出 `NL`（`export-flows.ts` 里是
 * 局部 `const NL = String.fromCharCode(10)`），而 `'\n'` 字面量在源码里会与
 * "把 `\n` 换成真换行"的编辑脚本冲突（AGENTS 记录过这个坑）。
 */
const NL = String.fromCharCode(10)

/** 朋友圈 CSV 的表头（不带 BOM —— 改造前就没有，不许"顺手"加上）。 */
export const MOMENTS_CSV_HEADER = '时间,作者,内容,图片数,视频数,位置,链接标题,链接URL'

/** 每条动态产出多少块就让出一次（与 `TXT_CHUNK_MSGS` 同量级）。 */
const YIELD_EVERY_ITEMS = 64

/**
 * CSV 单元格：**始终加引号**并把内层引号翻倍。
 *
 * 与 `export-format.ts` 的 `csvCell` 是同一份规则，但这里不 import 它：
 * CSV 是唯一对「未加引号会破坏列数」零容忍的格式，本地复制一份可以把规则
 * 与它绑在同一个文件里（对面那条一旦改动，`export-moments-stream-equal.spec.ts`
 * 的严格字节比对会立刻红）。
 *
 * @param v - 单元格原文。
 */
function csvCell(v: string): string {
  return '"' + v.replace(/"/g, '""') + '"'
}

/**
 * CSV 分块。
 *
 * 逐字节要点：首块只放表头（无换行），此后**每块前面**补一个 `NL`。
 * 拼起来就是 `[header, row1, row2, ...].join(NL)` —— 末行不带换行。
 *
 * @param items - 已筛选的动态。
 */
export function* momentsCsvChunks(items: readonly MomentItem[]): Generator<string> {
  yield MOMENTS_CSV_HEADER
  for (const m of items) {
    yield NL + csvCell(m.time) + ',' + csvCell(m.author) + ',' + csvCell(m.text) + ','
      + String(m.images.length) + ',' + String(m.videos.length) + ','
      + csvCell(m.location) + ',' + csvCell(m.link_title) + ',' + csvCell(m.link_url ?? '')
  }
}

/**
 * TXT 分块。
 *
 * 逐字节要点：每条动态先拼成 `Lines.join(NL)` 当作**一个**块，块与块之间补 `NL`。
 * 一条动态内部的行序（时间作者 / 正文 / 标签行 / `---`）就是原实现的 push 顺序。
 *
 * @param items - 已筛选的动态。
 */
export function* momentsTxtChunks(items: readonly MomentItem[]): Generator<string> {
  let first = true
  for (const m of items) {
    const lines: string[] = [m.time + ' ' + m.author]
    if (m.text) lines.push(m.text)
    const tags: string[] = []
    if (m.images.length > 0) tags.push('图片×' + String(m.images.length))
    if (m.videos.length > 0) tags.push('视频×' + String(m.videos.length))
    if (m.location) tags.push('📍' + m.location)
    if (m.link_title) tags.push('🔗' + m.link_title + (m.link_url ? ' ' + m.link_url : ''))
    if (tags.length > 0) lines.push(tags.join('  '))
    lines.push('---')
    yield (first ? '' : NL) + lines.join(NL)
    first = false
  }
}

/**
 * JSON 分块，与 `JSON.stringify(items, null, 2)` 逐字节相同。
 *
 * 逐字节要点：`JSON.stringify` 对数组元素的做法是「元素各自缩进 2 空格、元素间 `,\n`」，
 * 所以把第一条的缩进补齐、后续元素前面补 `,\n`，再把内部换行统一加两个空格，
 * 结果与整份 stringify 一个字节都不差。空数组仍是 `[]`（没有内层换行）。
 *
 * 为什么这条最值得分块：实测整份 8.72 MB / 17.2 ms —— 单块 `JSON.stringify` 的
 * 峰值是「对象图 + 整份字符串」两份同时存在。
 *
 * @param items - 已筛选的动态。
 */
export function* momentsJsonChunks(items: readonly MomentItem[]): Generator<string> {
  if (items.length === 0) {
    yield '[]'
    return
  }
  yield '[\n'
  let first = true
  for (const m of items) {
    yield (first ? '' : ',\n') + '  ' + JSON.stringify(m, null, 2).replace(/\n/g, '\n  ')
    first = false
  }
  yield '\n]'
}

/**
 * HTML 渲染需要的两样东西：原图解锁用的密钥上下文，以及解码图片根。
 *
 * `media` 刻意用 `Omit<SnsMediaContext, 'decodedDir'>`：`exportMediaCtx()` 只回
 * `base/aesKey/xorKey` 三样，而 `decodedDir` 由调用方按 `dirname(decryptedDir)` 拼出。
 * 让它必填 `decodedDir` 会逼调用方在这里多传一个可能拼错的路径。
 */
export interface MomentsHtmlEnv {
  /** 原图解锁上下文；**为空表示不内嵌图片**（与原实现的 `mediaCtx` 判断同义）。 */
  media?: Omit<SnsMediaContext, 'decodedDir'>
  /** `decoded_images` 目录（原图归档与缓存所在）。 */
  decodedDir: string
}

/**
 * HTML 分块 —— 这是本模块存在的**唯一原因**。
 *
 * 改造前：`parts` 数组先攒齐所有 `data:image/...;base64,...`，最后 `join('')`。
 * 实测 `decoded_images/` 有 **15.72 GB**，而 HTML 是默认格式、内嵌图片默认开启
 * ⇒ 默认导出路径会在 `join('')` 那一刻同时持有「所有 base64 串」+「整份 HTML」。
 *
 * 改造后：每渲染完一条动态就 yield 一块，峰值只与**一条动态的图**相关。
 *
 * 逐字节要点（原实现有 5 处容易被"顺手指正"的细节，全部照抄）：
 *  ① `<img ... loading="lazy" />` 是**自闭合带空格**，且没有 `alt`；
 *  ② `📍` 后面**没有空格**（TXT 里也没有，但 HTML 里更容易被误加）；
 *  ③ 链接是 `<a href target rel>🔗标题</a>` 一整块，不是"标题 + 单独一行 URL"；
 *  ④ 视频有独立的提示块（`视频×N（视频文件请用 ZIP 含媒体导出）`）；
 *  ⑤ 不内嵌图片时是 `图片×N（未内嵌，重新导出时请勾选“HTML 内嵌离线图片”）`
 *     —— 注意全角引号，那是界面文案的一部分。
 *
 * @param items - 已筛选的动态。
 * @param env - 原图解锁上下文与解码目录。
 */
export async function* momentsHtmlChunks(
  items: readonly MomentItem[],
  env: MomentsHtmlEnv,
): AsyncGenerator<string> {
  const mediaCtx = env.media
  yield '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>微信朋友圈导出</title>'
    + '<style>body{background:#f2f2f2;font-family:sans-serif;margin:0;padding:24px 12px;color:#222}'
    + '.wrap{max-width:680px;margin:0 auto}.hd{text-align:center;margin-bottom:18px}'
    + '.card{background:#fff;border-radius:12px;padding:14px 16px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}'
    + '.meta{color:#888;font-size:12px;margin-bottom:6px}'
    + '.content{font-size:14px;line-height:1.6;white-space:pre-wrap}'
    + '.tag{color:#576b95;font-size:12px;margin-top:6px}'
    + '.divider{text-align:center;color:#bbb;font-size:12px;margin:14px 0}'
    + '.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px}'
    + '.grid img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:6px;display:block}'
    + '.grid.single{grid-template-columns:1fr;max-width:240px}</style></head><body><div class="wrap">'
    + '<div class="hd"><h1>微信朋友圈</h1><p>共 ' + String(items.length) + ' 条动态</p></div>'
  for (let i = 0; i < items.length; i += 1) {
    const m = items[i]!
    const parts: string[] = []
    parts.push('<div class="card"><div class="meta">' + htmlEscape(m.author) + ' · ' + htmlEscape(m.time) + '</div>')
    if (m.text) parts.push('<div class="content">' + htmlEscape(m.text) + '</div>')
    if (m.images.length > 0 && !mediaCtx) {
      parts.push('<div class="tag">图片×' + String(m.images.length) + '（未内嵌，重新导出时请勾选“HTML 内嵌离线图片”）</div>')
    } else if (m.images.length > 0) {
      const single = m.images.length === 1 ? ' single' : ''
      const imgs = (await Promise.all(m.images.map(async (im) => {
        // 微信 CDN URL 指向加密流且会过期，不能直接交给浏览器当 <img>。
        // 只嵌入经后端校验过的本地原图；失败时给明确占位，不产生破图图标。
        let src = ''
        if (mediaCtx) {
          const r = await loadSnsImageOriginalBytes(
            {
              ...(mediaCtx.base ? { base: mediaCtx.base } : {}),
              decodedDir: env.decodedDir,
              ...(mediaCtx.aesKey ? { aesKey: mediaCtx.aesKey } : {}),
              xorKey: mediaCtx.xorKey,
            },
            {
              md5: im.md5,
              ...(im.timelineId ? { timelineId: im.timelineId } : {}),
              ...(im.id ? { mediaId: im.id } : {}),
              ...(im.url ? { url: im.url } : {}),
              ...(im.token ? { token: im.token } : {}),
              ...(im.key ? { seed: im.key } : {}),
              ...(im.originalWidth !== undefined ? { originalWidth: im.originalWidth } : {}),
              ...(im.originalHeight !== undefined ? { originalHeight: im.originalHeight } : {}),
              ...(im.originalBytes !== undefined ? { originalBytes: im.originalBytes } : {}),
              ...(im.uhdUrl ? { uhdUrl: im.uhdUrl } : {}),
              ...(im.uhdToken ? { uhdToken: im.uhdToken } : {}),
              ...(im.uhdSeed ? { uhdSeed: im.uhdSeed } : {}),
            },
          )
          if (r.bytes && r.format) {
            const mime = r.format === 'jpg' ? 'jpeg' : r.format
            src = `data:image/${mime};base64,${r.bytes.toString('base64')}`
          }
        }
        return src
          ? '<img src="' + htmlEscape(src) + '" loading="lazy" />'
          : '<span class="tag">图片×1（原图未在本地解锁）</span>'
      }))).join('')
      parts.push('<div class="grid' + single + '">' + imgs + '</div>')
    }
    if (m.videos.length > 0) {
      // 视频本体不内嵌；封面同样来自微信 CDN，直接写 <img> 只会得到破图。
      parts.push('<div class="tag">视频×' + String(m.videos.length) + '（视频文件请用 ZIP 含媒体导出）</div>')
    }
    if (m.location) parts.push('<div class="tag">📍' + htmlEscape(m.location) + '</div>')
    if (m.link_title) {
      const link = m.link_url ? ' href="' + htmlEscape(m.link_url) + '" target="_blank" rel="noopener"' : ''
      parts.push('<div class="tag"><a' + link + '>🔗' + htmlEscape(m.link_title) + '</a></div>')
    }
    if (m.likes.length > 0) parts.push('<div class="tag">❤ ' + htmlEscape(m.likes.map(l => l.nickname || l.username || '').join('、')) + '</div>')
    if (m.comments.length > 0) {
      parts.push('<div class="tag">💬 ' + String(m.comments.length) + ' 条评论</div>')
      for (const c of m.comments) {
        parts.push('<div class="tag" style="color:#555">' + htmlEscape((c.nickname || c.username) + (c.content ? '：' + c.content : '')) + '</div>')
      }
    }
    parts.push('</div>')
    yield parts.join('')
    // 每 N 条让出一次事件循环。用 `setImmediate` 而不是 `Promise.resolve()`：
    // 后者只是微任务，后端 worker 仍然拿不到时间片（H8 那条「导出期间别的面板还查得到
    // 东西」正是栽在这个区别上）。一条动态的渲染是纯 CPU（htmlEscape + base64）。
    if ((i & (YIELD_EVERY_ITEMS - 1)) === YIELD_EVERY_ITEMS - 1) {
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    }
  }
  yield '</div></body></html>'
}
