/**
 * `query/export.ts` 的「格式化器：文本/CSV/HTML/Markdown/SQL/JSON 与 xlsx 流式写出」部分（M21 拆分）。
 *
 * 从 `export.ts` 原样搬出，**行为逐字节不变**；`export.ts` 继续以 `export *` 转发
 * ⇒ 所有 `from './export.ts'` 的导入一行都不用改。
 *
 * @module export-format
 */

import { basename, dirname, join } from 'node:path'
import { ZipFileWriter, zipFiles, partialPath, reportProgress, throwIfCancelled } from './zip.ts'
import type { StreamControl } from './zip.ts'
import type { MomentItem, WechatMessage } from '../types.ts'
import { queryMessages } from './messages.ts'
import { writeZipAtomic } from './export-io.ts'
import type { ExportMediaEntry, ExportMediaLinks } from './export-media.ts'
import { paced } from './export-format-chunks.ts'

/** Format a unix timestamp as YYYY-MM-DD HH:MM. */
export function fmtFull(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 逐页取消息（**同步与流式两条入口共用同一个翻页口径**，否则两条路会导出不同内容）。
 * @param decryptedDir - 解密数据根。
 * @param username - 会话 username。
 * @param target - 要收集到的条数上限（`collectMessages` 已把 `count=0` 折成 5 万）。
 * @param ctrl - 取消令牌（每页检查一次）。
 */
function* messagePages(
  decryptedDir: string,
  username: string,
  target: number,
  ctrl?: StreamControl,
): Generator<{ rows: WechatMessage[]; newPage: boolean }> {
  /**
   * 每页条数。**从 100 提到 1000**（2026-09-29 第 78 轮，实测）。
   *
   * 为什么这是"整账号导出 11 秒"的主要成本：导出一个会话要把它**整段**收下来
   * （`target = 50000`），而每页只要 100 条 ⇒ 一个 3.9 万条的群要翻 **389 页**，
   * 每页都是一次完整的 `queryMessages`（打开分片、算签名、构造环境）。
   *
   * **A/B 实测**（`working/probe-page-size2.ts`，3 个大会话、共 42812 条）：
   *   每页 100  → **2346 ms / 429 页**
   *   每页 1000 → **871 ms / 44 页**   ⇒ **2.7×**
   * 且**内容完全一致**（按 `localId + sortSeq` 去重后两边都是 42812 条、0 重复）。
   *
   * ⚠️ 注意量的是"页数减少"带来的收益，**不是**单页读得更多：
   * 底层单次最多吐 1000 条（传 2000 实际拿到 1000），所以有效上限就是 1000。
   */
  const PAGE_SIZE = 1000
  /**
   * 每页内部**再切块**上报进度/检查取消。
   *
   * 为什么必须有（**改页大小当场踩到的回归**）：原先"一页 = 一次 `reportProgress` + 一次
   * `throwIfCancelled`"，而页大小 100 → 1000 之后，同一个会话的**回调次数掉了 10 倍**。
   * `export-progress-job.spec.ts` 立刻红了两条：
   *   · 「按 jobId 推出递增进度」实测事件数 **2（要求 ≥20）**；
   *   · 「导出中途取消」**不再 reject**（一页就跑完了，取消来不及生效）。
   * ⇒ 光放大页大小会**牺牲进度与取消的粒度**，那是用户能感知的（点取消要等一整页）。
   * 所以在页内按 `PROGRESS_CHUNK` 再报一次，把粒度补回来；调用次数仍然只有原来的 1/10。
   */
  const PROGRESS_CHUNK = 100
  let cursor: number | undefined
  let cursorLocalId: number | undefined
  let collected = 0
  let pages = 0
  const maxPages = Math.ceil(target / PAGE_SIZE) * 2 + 10
  while (collected < target && pages < maxPages) {
    // 分页收集是最长的同步循环之一，取消要在这里能生效。
    throwIfCancelled(ctrl?.signal)
    // 最后一页只取**还差多少条**：`count` 小于一页时若仍按 1000 条取最新页，
    // 循环会在页中间停下，留下的是最新页里最旧的那一段 —— 用户要的却是最新 N 条。
    const pageSize = Math.min(PAGE_SIZE, target - collected)
    // 传复合游标，避免 sort_seq 重复处分页丢消息（导出必须一条不漏）。
    const env = queryMessages(decryptedDir, username, pageSize, cursor, undefined, cursorLocalId)
    if (env.messages.length === 0) break
    pages += 1
    // 页内分块上报：既保持"总调用次数少"，又不让进度/取消的粒度变粗。
    // 每页第一块标记 `newPage`：`queryMessages` 已把单页排成 oldest→newest，
    // 但页与页之间是「越翻越旧」，调用方必须知道边界才能还原全局时间正序。
    let firstChunk = true
    for (let off = 0; off < env.messages.length; off += PROGRESS_CHUNK) {
      const chunk = env.messages.slice(off, off + PROGRESS_CHUNK)
      collected += chunk.length
      yield { rows: chunk, newPage: firstChunk }
      firstChunk = false
      // ⚠️ 必须在这里再看一次取消：一页有 1000 条、要分 10 块 yield，**每块都会触发一次
      // `reportProgress`**。而取消是在"页边界"检查的 ⇒ 用户在这 10 块之间按取消时，
      // 后面几块会继续 yield、继续报进度（那几块反正会被丢掉，纯属白干）。
      // 实测回归：`export-stream.spec.ts` 的「收集阶段可取消」fixture 只有 250 条，
      // 一次 abort 之后仍被回调了 3 次（`p.done` 100→200→250），断言 `cancels === 1` 就红了。
      // 这里提前跳出，语义回到"取消后不再有产出"。
      throwIfCancelled(ctrl?.signal)
      if (collected >= target) break
    }
    if (!env.hasMore) break
    cursor = env.cursor
    cursorLocalId = env.cursorLocalId
  }
}

/**
 * 让出一次事件循环。
 *
 * 为什么必须让：4 万条会话的收集要翻 400 页，**整段是一个同步循环**，后端 worker 在它跑完
 * 之前不会处理任何别的请求 —— 真机量过（`scripts/export-nonblocking-e2e.mjs`）：导出期间
 * 一次 `getSessions` 往返 **2573ms**，而同样的调用在空闲时是 **1ms**。H8 的验收项写的是
 * 「其他面板查询不被阻塞超过 1 秒」，此前那句「73ms」是查询层自己量的循环占用，
 * 不是用户那侧的往返。每 8 页让出一次 ⇒ 单段约 50ms，400 页也只多花几十毫秒。
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

/** 每收集这么多页就让出一次（8 页 ≈ 800 条 ≈ 50ms，见 `yieldToEventLoop` 的实测）。 */
const COLLECT_YIELD_EVERY_PAGES = 8

/**
 * Collect a conversation messages chronologically (oldest first).
 * @param decryptedDir - decrypted data root.
 * @param username - conversation username.
 * @param count - 0 = all (max 50000), else up to count.
 * @param ctrl - 可选的进度/取消（每页检查一次取消）。
 */
export function collectMessages(decryptedDir: string, username: string, count: number, ctrl?: StreamControl): WechatMessage[] {
  const target = count === 0 ? 50000 : Math.max(1, Math.min(count, 50000))
  const pages: WechatMessage[][] = []
  let page: WechatMessage[] = []
  let collected = 0
  for (const part of messagePages(decryptedDir, username, target, ctrl)) {
    if (part.newPage && page.length > 0) { pages.push(page); page = [] }
    page.push(...part.rows)
    collected += part.rows.length
    // count=0（导全部）时总量未知，报 0 让调用方显示不定量进度，而不是永远停在 0%（目标上限是 5 万）。
    reportProgress(ctrl, 'collect', collected, count === 0 ? 0 : target)
  }
  if (page.length > 0) pages.push(page)
  return chronologicalTail(pages, target)
}

/**
 * 把「新→旧排列的页、页内正序」还原成全局正序，并只保留**最新**的 `target` 条。
 *
 * 原先直接 `flat().slice(0, target).reverse()` 有两处错：
 *  ① 页序本身是新→旧，整体 reverse 只能把页内顺序翻反，跨页仍是倒的；
 *  ② 截断取的是 flat 数组的**开头**（最新页里最旧的一段），`count` 小于一页时会导出错误的一半。
 * @param pages - 按「最新页 → 更旧页」排列，每页内部 oldest→newest。
 * @param target - 要保留的最新条数上限。
 * @returns 全局 oldest→newest 的消息数组。
 */
function chronologicalTail(pages: WechatMessage[][], target: number): WechatMessage[] {
  const ordered = pages.reverse().flat()
  return ordered.length > target ? ordered.slice(ordered.length - target) : ordered
}

/**
 * `collectMessages` 的**让出版**：翻页口径完全相同，只是每 8 页让出一次事件循环。
 *
 * 只给异步入口用（`exportSessionMessagesStreamed` / `exportAllSessions`）—— 同步入口
 * `exportSessionMessages` 的 RPC 契约必须同步返回，改不了。
 * @param decryptedDir - decrypted data root.
 * @param username - conversation username.
 * @param count - 0 = all (max 50000), else up to count.
 * @param ctrl - 可选的进度/取消。
 */
export async function collectMessagesAsync(decryptedDir: string, username: string, count: number, ctrl?: StreamControl): Promise<WechatMessage[]> {
  const target = count === 0 ? 50000 : Math.max(1, Math.min(count, 50000))
  const pages: WechatMessage[][] = []
  let page: WechatMessage[] = []
  let collected = 0
  let sinceYield = 0
  for (const part of messagePages(decryptedDir, username, target, ctrl)) {
    if (part.newPage && page.length > 0) { pages.push(page); page = [] }
    page.push(...part.rows)
    collected += part.rows.length
    reportProgress(ctrl, 'collect', collected, count === 0 ? 0 : target)
    sinceYield += 1
    if (sinceYield >= COLLECT_YIELD_EVERY_PAGES) {
      sinceYield = 0
      throwIfCancelled(ctrl?.signal)
      await yieldToEventLoop()
    }
  }
  if (page.length > 0) pages.push(page)
  return chronologicalTail(pages, target)
}

/** Escape a CSV cell (wrap in quotes, double inner quotes). */
export function csvCell(v: string): string {
  return '"' + v.replace(/"/g, '""') + '"'
}

/**
 * UTF-8 BOM。**所有 CSV 都必须带上它**。
 *
 * 不带的后果（用户实测报障）：文件内容确实是 UTF-8，但 **Excel 在中文 Windows 上
 * 不会自动识别无 BOM 的 UTF-8**，会按系统 ANSI（GBK）去解码，于是中文整片乱码
 * （「用户名」变成「鐢ㄦ埛鍚」这类）。BOM 是 Office 认 UTF-8 的唯一可靠信号，
 * 也是官方推荐做法；记事本/VS Code/`Import-Csv` 都能正确跳过它。
 */
export const UTF8_BOM = '\uFEFF'

/**
 * 由「表头 + 数据行」构造 CSV 正文（带 UTF-8 BOM）。
 *
 * 所有 CSV 出口都走这里，避免再出现「某个出口忘了加 BOM」——此前 `formatCsv`
 * 与 `exportCsv` 各写一份、两份都没 BOM，就是这个问题的来源。
 *
 * @param header - 表头各列。
 * @param rows - 数据行（每行长度应与表头一致）。
 * @returns 可直接写盘的完整 CSV 文本（含 BOM）。
 */
export function buildCsv(header: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  return Array.from(csvChunks(header, rows)).join('')
}

/**
 * `buildCsv` 的**分块**版：块与块之间补 `'\r\n'`，拼起来与 `buildCsv` 逐字节相同。
 *
 * 为什么需要它：`buildCsv` 先把所有行 join 成一个整串（对 `rows` 的二次拷贝），
 * 几万行的联系人 CSV 会同时存在「所有行数组」+「整份字符串」。这里只留一块。
 *
 * @param header - 表头各列。
 * @param rows - 数据行源。
 */
export function* csvChunks(header: readonly string[], rows: Iterable<readonly string[]>): Generator<string> {
  yield UTF8_BOM + header.map(csvCell).join(',')
  let buf: string[] = []
  for (const r of rows) {
    buf.push(r.map(c => csvCell(c ?? '')).join(','))
    if (buf.length < TXT_CHUNK_MSGS) continue
    // CRLF：Excel 与 RFC 4180 的规范行结束符（LF 也能读，但 CRLF 兼容性最好）。
    yield '\r\n' + buf.join('\r\n')
    buf = []
  }
  if (buf.length > 0) yield '\r\n' + buf.join('\r\n')
  yield '\r\n'
}

/** HTML-escape a string. */
export function htmlEscape(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function mediaOf(mediaByMessage: ExportMediaLinks | undefined, localId: number): ExportMediaEntry[] {
  return mediaByMessage?.get(localId) ?? []
}

function contentMedia(mediaByMessage: ExportMediaLinks | undefined, localId: number): ExportMediaEntry[] {
  return mediaOf(mediaByMessage, localId).filter((entry) => entry.role !== 'cover')
}

function resourceText(entry: ExportMediaEntry): string {
  if (entry.status !== 'ok' || !entry.archivePath) {
    return entry.label + '未导出' + (entry.error ? '：' + entry.error : '')
  }
  return entry.label + '：' + entry.archivePath
}

function resourceJson(entry: ExportMediaEntry): Record<string, unknown> {
  return {
    id: entry.id,
    kind: entry.kind,
    status: entry.status,
    label: entry.label,
    ...(entry.archivePath ? { path: entry.archivePath } : {}),
    ...(entry.posterArchivePath ? { poster: entry.posterArchivePath } : {}),
    ...(entry.mime ? { mime: entry.mime } : {}),
    ...(entry.size !== undefined ? { size: entry.size } : {}),
    ...(entry.error ? { error: entry.error } : {}),
  }
}

function mediaHtml(entries: ExportMediaEntry[]): string {
  const parts: string[] = []
  for (const entry of entries) {
    if (entry.status !== 'ok' || !entry.archivePath) {
      parts.push('<div class="media-missing">' + htmlEscape(resourceText(entry)) + '</div>')
      continue
    }
    const src = htmlEscape(entry.archivePath)
    if (entry.kind === 'image') {
      parts.push('<a class="media-image" href="' + src + '" target="_blank"><img src="' + src + '" loading="lazy" alt="' + htmlEscape(entry.label) + '"></a>')
    } else if (entry.kind === 'sticker') {
      parts.push('<img class="media-sticker" src="' + src + '" loading="lazy" alt="' + htmlEscape(entry.label) + '">')
    } else if (entry.kind === 'video') {
      const poster = entry.posterArchivePath ? ' poster="' + htmlEscape(entry.posterArchivePath) + '"' : ''
      const type = entry.mime ? ' type="' + htmlEscape(entry.mime) + '"' : ''
      parts.push('<div class="media-video"><video controls preload="metadata"' + poster + '><source src="' + src + '"' + type + '></video><a href="' + src + '" download>下载视频</a></div>')
    } else if (entry.kind === 'voice') {
      parts.push('<div class="media-voice"><audio controls preload="metadata" src="' + src + '"></audio><a href="' + src + '" download>下载语音</a></div>')
    } else {
      parts.push('<a class="media-file" href="' + src + '" download><span aria-hidden="true">📎</span><span>' + htmlEscape(entry.label) + '</span></a>')
    }
  }
  return parts.length === 0 ? '' : '<div class="media-list">' + parts.join('') + '</div>'
}

function mediaStats(mediaByMessage: ExportMediaLinks | undefined): { ok: number; missing: number } {
  const seen = new Set<string>()
  let ok = 0
  let missing = 0
  if (!mediaByMessage) return { ok, missing }
  for (const entries of mediaByMessage.values()) {
    for (const entry of entries) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      if (entry.status === 'ok' && entry.archivePath) ok += 1
      else missing += 1
    }
  }
  return { ok, missing }
}

/** Render one message row to export columns. */
export function rowOf(m: WechatMessage, username: string): { time: string; sender: string; typeLabel: string; text: string } {
  const sender = m.isSender === 1 ? '我' : (m.sender || username)
  const typeLabel = m.type === 1 ? '文本' : (m.typeLabel || String(m.type))
  // 导出同样只信 displayText：原始内容对表情/图片/视频是 XML 或 base64，
  // 导成 CSV/TXT 只会得到一堆属性串（与聊天界面此前的显示问题同源）。
  return { time: fmtFull(m.createTime), sender, typeLabel, text: m.displayText || '' }
}

/** txt export body. */
export function formatTxt(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string {
  const lines = [`消息导出 (${msgs.length})`]
  lines.push('='.repeat(48))
  lines.push('')
  for (const m of msgs) {
    const r = rowOf(m, username)
    lines.push(r.time + ' ' + r.sender)
    lines.push(r.typeLabel + ': ' + r.text)
    for (const entry of contentMedia(mediaByMessage, m.localId)) lines.push(resourceText(entry))
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 每个输出块覆盖多少条消息（W2-8.1）。
 *
 * 200 条 × 3 行 ≈ 4~12KB 一块：既远小于「一整个会话」（5 万条时是几 MB 到几十 MB），
 * 又足够大到不会让块数本身成为开销。
 */
const TXT_CHUNK_MSGS = 200

/**
 * `formatTxt` 的**流式**版本：逐块产出，拼起来与 `formatTxt(...)` **逐字节相同**。
 *
 * ## 为什么需要（W2-8.1）
 *
 * `formatTxt` 先把整个会话拼成一个字符串，再交给 `ZipFileWriter.addFile` →
 * `deflateRawSync` —— 那是**一次同步压缩整块输入**。一个会话最多 5 万条消息，
 * 拼出来的串有几 MB 到几十 MB，这一次 `deflateRawSync` 能把后端 worker 独占几百毫秒：
 * 期间所有面板都动不了，而用户只看到「导出中」。
 *
 * H8 已经把**收集段**改成了让出版（每 8 页一次），也把 xlsx 的 sheet 改成了
 * `addStream`；AllSessions 的 txt 是剩下最后一条还走整块同步 deflate 的路径 —— 本条接上同一套。
 *
 * ## 两条不许退化的性质
 *
 * ① **逐字节相同**：块与块之间补一个 `'\n'`，第一个块不补 —— 拼接结果正好等于
 *    `lines.join('\n')``。改动导出内容的失败形态是「用户拿到一份不一样的归档」，
 *    而那不报错、也几乎不会被发现。
 * ② **块间让出**：`for await` 的续体只是微任务，微任务永远不让定时器与其它请求插进来
 *    （H8 那一轮实测过同一个坑），所以每块之后显式 `await yieldToEventLoop()`。
 *
 * @param msgs - 会话消息（与 `formatTxt` 同一个口径）。
 * @param username - 会话用户名（用于解析发送者）。
 * @param ctrl - 可选的进度/取消。
 * @returns 文本块序列。
 */
export async function* formatTxtChunksAsync(
  msgs: WechatMessage[],
  username: string,
  ctrl?: StreamControl,
  mediaByMessage?: ExportMediaLinks,
): AsyncGenerator<string> {
  let first = true
  /** 把一组行拼成一块；块间补的那个换行正是逐字节兼容的关键。 */
  const put = (lines: string[]): string => (first ? ((first = false), '') : '\n') + lines.join('\n')
  yield put([`消息导出 (${msgs.length})`, '='.repeat(48), ''])
  let buf: string[] = []
  let since = 0
  for (const m of msgs) {
    const r = rowOf(m, username)
    // ⚠️ 顺序必须与 `formatTxt` 完全一致：时间行 → 正文行 → 资源行 → 空行。
    // 这里原先把 `''` 提前 push 了（资源行落在空行**之后**），带媒体时与同步版不是同一个
    // 字节序列 —— `exportAllSessions` 不传媒体所以一直没暴露，`export-stream-equal.spec.ts`
    // 的「TXT（带媒体）」那条把它抓出来了。不传媒体时两种写法产物相同，故不改既有出口。
    buf.push(r.time + ' ' + r.sender, r.typeLabel + ': ' + r.text)
    for (const entry of contentMedia(mediaByMessage, m.localId)) buf.push(resourceText(entry))
    buf.push('')
    since += 1
    if (since >= TXT_CHUNK_MSGS) {
      since = 0
      yield put(buf)
      buf = []
      throwIfCancelled(ctrl?.signal)
      await yieldToEventLoop()
    }
  }
  if (buf.length > 0) yield put(buf)
  void ctrl
}

/** CSV 表头各列（同步/流式共用，两条路的列不许漂成两份）。 */
function csvHeaderCells(mediaByMessage?: ExportMediaLinks): string[] {
  return mediaByMessage ? ['时间', '发送者', '类型', '内容', '资源'] : ['时间', '发送者', '类型', '内容']
}

/** 一条消息 → CSV 的一行各列（未转义）。 */
function csvRowOf(m: WechatMessage, username: string, mediaByMessage?: ExportMediaLinks): string[] {
  const r = rowOf(m, username)
  return mediaByMessage
    ? [r.time, r.sender, r.typeLabel, r.text, contentMedia(mediaByMessage, m.localId).map(resourceText).join('\n')]
    : [r.time, r.sender, r.typeLabel, r.text]
}

/** 会话消息 → 行源（惰性，一条一条算；不先 `map` 出一整个 rows 数组）。 */
function* csvRowSource(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string[]> {
  for (const m of msgs) yield csvRowOf(m, username, mediaByMessage)
}

/** 会话消息 → CSV 的分块（同步源；流式版只是给它套上让出与取消）。 */
export function* csvMessageChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string> {
  yield* csvChunks(csvHeaderCells(mediaByMessage), csvRowSource(msgs, username, mediaByMessage))
}

/** csv export body. */
export function formatCsv(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string {
  return Array.from(csvMessageChunks(msgs, username, mediaByMessage)).join('')
}

/**
 * `formatCsv` 的**流式**版本：逐块产出，拼起来与 `formatCsv(...)` **逐字节相同**。
 *
 * 逐字节等价是结构性的：两边都是 `csvMessageChunks` 的消费者，只是这里多了块间让出与
 * 每块一次的取消检查（原先几万行是一整段同步循环，取消要等它跑完）。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表（决定列数与资源列）。
 */
export async function* formatCsvChunksAsync(
  msgs: WechatMessage[],
  username: string,
  ctrl?: StreamControl,
  mediaByMessage?: ExportMediaLinks,
): AsyncGenerator<string> {
  yield* paced(csvMessageChunks(msgs, username, mediaByMessage), ctrl)
}

/** 一条消息 → HTML 里的「日期分界线 + 气泡」。同步/流式两条路共用同一份拼装。 */
function htmlPartsOf(m: WechatMessage, username: string, lastDay: string, mediaByMessage?: ExportMediaLinks): {
  day: string
  divider: string
  bubble: string
} {
  const r = rowOf(m, username)
  const day = r.time.split(' ')[0] || ''
  const divider = day !== lastDay ? '\u003cdiv class="date-divider"\u003e\u003cspan\u003e' + htmlEscape(day) + '\u003c/span\u003e\u003c/div\u003e' : ''
  const side = m.isSender === 1 ? 'right' : 'left'
  const entries = contentMedia(mediaByMessage, m.localId)
  const content = m.type === 3 && entries.length === 0 ? '\u003cspan class="muted"\u003e[图片]\u003c/span\u003e' : htmlEscape(r.text)
  const bubble = '\u003cdiv class="row ' + side + '"\u003e\u003cdiv class="bubble"\u003e\u003cdiv class="sender"\u003e' + htmlEscape(r.sender) + '\u003c/div\u003e'
    + (content ? '\u003cdiv class="content"\u003e' + content + '\u003c/div\u003e' : '')
    + mediaHtml(entries)
    + '\u003cdiv class="time"\u003e' + htmlEscape(r.time) + '\u003c/div\u003e\u003c/div\u003e\u003c/div\u003e'
  return { day, divider, bubble }
}

/** HTML 的头部（`\u003cdiv class="wrap"\u003e` 之后、第一条消息之前）—— 两条路径必须拼出同一份。 */
function htmlHead(count: number, now: string, mediaByMessage?: ExportMediaLinks): string {
  const stats = mediaStats(mediaByMessage)
  const resourceLine = stats.ok + stats.missing > 0
    ? ' · 资源 ' + String(stats.ok) + ' 个' + (stats.missing > 0 ? '，缺失 ' + String(stats.missing) + ' 个' : '')
    : ''
  const style = 'body{font-family:system-ui,sans-serif;background:linear-gradient(180deg,#e9ece8 0%,#dfe3df 100%);margin:0;padding:24px 12px;color:#1f1f1f}'
    + '.wrap{max-width:820px;margin:0 auto}.hd{text-align:center;padding:16px 0 12px}.hd h1{font-size:20px;margin:0 0 6px}.hd p{font-size:12px;color:#70757a;margin:0}'
    + '.date-divider{text-align:center;margin:20px 0 10px}.date-divider span{background:rgba(80,88,84,.72);color:#fff;font-size:11px;padding:3px 13px;border-radius:999px}'
    + '.row{display:flex;margin:12px 0}.row.right{justify-content:flex-end}.bubble{max-width:min(78%,680px);padding:10px 12px;border-radius:10px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.09)}'
    + '.row.right .bubble{background:#95ec69}.sender{font-size:11px;color:#576b95;margin-bottom:4px}.content{font-size:14px;line-height:1.6;word-break:break-word;white-space:pre-wrap}'
    + '.time{font-size:10px;color:#999;margin-top:6px;text-align:right}.muted{color:#999;font-size:12px}.media-list{margin-top:8px;display:grid;gap:7px}'
    + '.media-image img{display:block;max-width:100%;max-height:420px;border-radius:7px}.media-sticker{max-width:180px;max-height:180px;object-fit:contain}'
    + '.media-video video{display:block;width:100%;max-width:520px;max-height:420px;border-radius:7px;background:#111}.media-video a,.media-voice a{display:inline-block;margin-top:4px;color:#576b95;font-size:12px;text-decoration:none}'
    + '.media-voice audio{width:min(100%,380px)}.media-file{display:flex;gap:7px;align-items:center;padding:9px 10px;border:1px solid #e1e5e2;border-radius:7px;background:#f8faf8;color:#245c8a;text-decoration:none;word-break:break-all}'
    + '.media-missing{padding:8px 10px;border-radius:7px;background:#fff5e8;color:#8a5a19;font-size:12px}'
    + '@media(max-width:560px){body{padding:12px 6px}.bubble{max-width:88%}.hd h1{font-size:17px}.media-video video{max-height:300px}}'
  return '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>微信聊天记录导出</title><style>'
    + style + '</style></head><body><div class="wrap"><div class="hd"><h1>微信聊天记录</h1><p>共 ' + String(count) + ' 条消息 · 导出时间 ' + htmlEscape(now) + resourceLine + '</p></div>'
}

/** HTML 的尾部。 */
const HTML_TAIL = '</div></body></html>'

/** 会话消息 → HTML 的分块（同步源）。 */
export function* htmlBodyChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string> {
  let lastDay = ''
  for (const m of msgs) {
    const part = htmlPartsOf(m, username, lastDay, mediaByMessage)
    lastDay = part.day
    if (part.divider) yield part.divider
    yield part.bubble
  }
}

/** html chat-log export body (date dividers + bubbles). */
export function formatHtml(msgs: WechatMessage[], username: string, now: string, mediaByMessage?: ExportMediaLinks): string {
  return htmlHead(msgs.length, now, mediaByMessage) + Array.from(htmlBodyChunks(msgs, username, mediaByMessage)).join('') + HTML_TAIL
}

/**
 * `formatHtml` 的**流式**版本：逐块产出，拼起来与 `formatHtml(...)` **逐字节相同**。
 *
 * 为什么需要：`formatHtml` 用 `body += ...` 把整个会话拼成一整份字符串（几万条时十几 MB）
 * 才交给写盘，峰值内存与消息数线性。这里只留一块。
 *
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param now - 导出时间（与 `formatHtml` 同一个字符串）。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表（决定资源行与附件块）。
 */
export async function* formatHtmlChunksAsync(
  msgs: WechatMessage[],
  username: string,
  now: string,
  ctrl?: StreamControl,
  mediaByMessage?: ExportMediaLinks,
): AsyncGenerator<string> {
  yield htmlHead(msgs.length, now, mediaByMessage)
  // 同步源已经把每条拆成「分界线 / 气泡」两个块，这里按块让出：
  // 一块 ≈ 200 条消息，与 CSV/TXT 的块大小同量级。
  let buf: string[] = []
  for await (const part of paced(htmlBodyChunks(msgs, username, mediaByMessage), ctrl, TXT_CHUNK_MSGS * 2)) {
    buf.push(part)
    if (buf.length < TXT_CHUNK_MSGS * 2) continue
    yield buf.join('')
    buf = []
  }
  if (buf.length > 0) yield buf.join('')
  yield HTML_TAIL
}

/** markdown chat-log export body (date dividers + bullets). */
export function formatMarkdown(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string {
  return Array.from(markdownLines(msgs, username, mediaByMessage)).join('\n')
}

/**
 * Markdown 的行序列（同步/流式两条路共用，逐字节兼容的关键）。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param mediaByMessage - 媒体链接表。
 */
export function* markdownLines(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string> {
  yield* ['# 微信聊天记录导出', '', '> 共 ' + String(msgs.length) + ' 条消息 · 导出时间 ' + new Date().toLocaleString(), '']
  let lastDay = ''
  for (const m of msgs) {
    const r = rowOf(m, username)
    const day = r.time.split(' ')[0] || ''
    if (day !== lastDay) {
      lastDay = day
      yield* ['## ' + day, '']
    }
    yield '**' + r.time + ' ' + r.sender + '**  '
    yield r.typeLabel + '：' + r.text.replace(/\r?\n/g, '  ')
    for (const entry of contentMedia(mediaByMessage, m.localId)) {
      if (entry.status !== 'ok' || !entry.archivePath) {
        yield '_' + resourceText(entry) + '_'
      } else if (entry.kind === 'image' || entry.kind === 'sticker') {
        yield '![' + entry.label + '](' + entry.archivePath + ')'
      } else {
        yield '[' + entry.label + '](' + entry.archivePath + ')'
      }
    }
    yield ''
  }
}

/**
 * `formatMarkdown` 的**流式**版本：逐块产出，拼起来与 `formatMarkdown(...)` **逐字节相同**。
 *
 * ⚠️ 导语里的 `new Date().toLocaleString()`：同步与流式各自取一次，跨秒可能不同
 * （请求级契约；spec 里用假时钟把两侧钉在同一毫秒）。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表。
 */
export async function* formatMarkdownChunksAsync(
  msgs: WechatMessage[],
  username: string,
  ctrl?: StreamControl,
  mediaByMessage?: ExportMediaLinks,
): AsyncGenerator<string> {
  let buf: string[] = []
  let first = true
  for await (const line of paced(markdownLines(msgs, username, mediaByMessage), ctrl, TXT_CHUNK_MSGS * 2)) {
    buf.push(first ? line : '\n' + line)
    first = false
    if (buf.length < TXT_CHUNK_MSGS * 2) continue
    yield buf.join('')
    buf = []
  }
  if (buf.length > 0) yield buf.join('')
}

/** SQL 的 CREATE TABLE 段（同步/流式共用）。 */
function sqlHead(mediaByMessage?: ExportMediaLinks): string {
  const lines = [
    'CREATE TABLE IF NOT EXISTS chat_messages (',
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
    '  chatroom TEXT NOT NULL,',
    '  create_time TEXT,',
    '  sender TEXT,',
    '  type_label TEXT,',
    '  content TEXT,',
    mediaByMessage ? '  local_id INTEGER,' : '  local_id INTEGER',
    ...(mediaByMessage ? ['  resources TEXT'] : []),
    ');',
    '',
  ]
  return lines.join('\n')
}

/** 一条消息 → 一条 INSERT（含转义）。 */
function sqlInsertOf(m: WechatMessage, username: string, mediaByMessage?: ExportMediaLinks): string {
  const q = (v: string): string => "'" + v.replace(/'/g, "''") + "'"
  const r = rowOf(m, username)
  const resources = contentMedia(mediaByMessage, m.localId).map(resourceText).join('\n')
  return mediaByMessage
    ? 'INSERT INTO chat_messages (chatroom, create_time, sender, type_label, content, local_id, resources) VALUES (' + q(username) + ', ' + q(r.time) + ', ' + q(r.sender) + ', ' + q(r.typeLabel) + ', ' + q(r.text) + ', ' + String(m.localId) + ', ' + q(resources) + ');'
    : 'INSERT INTO chat_messages (chatroom, create_time, sender, type_label, content, local_id) VALUES (' + q(username) + ', ' + q(r.time) + ', ' + q(r.sender) + ', ' + q(r.typeLabel) + ', ' + q(r.text) + ', ' + String(m.localId) + ');'
}

/** 会话消息 → SQL 的 INSERT 分块（同步源）。 */
export function* sqlInsertChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string> {
  for (const m of msgs) yield '\n' + sqlInsertOf(m, username, mediaByMessage)
}

/** SQL export body (CREATE TABLE + INSERTs). */
export function formatSql(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string {
  return sqlHead(mediaByMessage) + Array.from(sqlInsertChunks(msgs, username, mediaByMessage)).join('')
}

/**
 * `formatSql` 的**流式**版本：逐块产出，拼起来与 `formatSql(...)` **逐字节相同**。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表。
 */
export async function* formatSqlChunksAsync(
  msgs: WechatMessage[],
  username: string,
  ctrl?: StreamControl,
  mediaByMessage?: ExportMediaLinks,
): AsyncGenerator<string> {
  yield sqlHead(mediaByMessage)
  let buf: string[] = []
  for await (const insert of paced(sqlInsertChunks(msgs, username, mediaByMessage), ctrl)) {
    buf.push(insert)
    if (buf.length < TXT_CHUNK_MSGS) continue
    yield buf.join('')
    buf = []
  }
  if (buf.length > 0) yield buf.join('')
}

/** 一条消息 → JSON 导出的对象。 */
function jsonItemOf(m: WechatMessage, username: string, mediaByMessage?: ExportMediaLinks): Record<string, unknown> {
  const r = rowOf(m, username)
  const item: Record<string, unknown> = {
    localId: m.localId,
    sortSeq: m.sortSeq ?? 0,
    time: r.time,
    sender: r.sender,
    type: m.type,
    typeLabel: r.typeLabel,
    content: r.text,
  }
  if (m.rich) item.rich = m.rich
  const resources = contentMedia(mediaByMessage, m.localId).map(resourceJson)
  if (resources.length > 0) item.resources = resources
  return item
}

/** JSON export body. */
export function formatJson(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): string {
  if (msgs.length === 0) return '[]'
  return '[\n' + Array.from(jsonItemChunks(msgs, username, mediaByMessage)).join('') + '\n]'
}

/**
 * 一条消息的 JSON 片段（数组元素，缩进已按 `JSON.stringify(..., null, 2)` 的层级补好）。
 *
 * `JSON.stringify(items, null, 2)` 对数组元素的做法是「把对象各自缩进 2 空格、元素间 `,\n`」，
 * 所以这里可以逐条产出而**不**改变一个字节 —— 这正是流式化能保住逐字节等价的原因。
 * @param m - 一条消息。
 * @param username - 会话用户名。
 * @param mediaByMessage - 媒体链接表。
 */
export function jsonItemChunk(m: WechatMessage, username: string, mediaByMessage?: ExportMediaLinks): string {
  return '  ' + JSON.stringify(jsonItemOf(m, username, mediaByMessage), null, 2).replace(/\n/g, '\n  ')
}

/** 会话消息 → JSON 的分块（同步源）。 */
export function* jsonItemChunks(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string> {
  let first = true
  for (const m of msgs) {
    yield (first ? '' : ',\n') + jsonItemChunk(m, username, mediaByMessage)
    first = false
  }
}

/**
 * `formatJson` 的**流式**版本：逐块产出，拼起来与 `formatJson(...)` **逐字节相同**。
 * @param msgs - 会话消息。
 * @param username - 会话用户名。
 * @param ctrl - 可选的进度/取消。
 * @param mediaByMessage - 媒体链接表。
 */
export async function* formatJsonChunksAsync(
  msgs: WechatMessage[],
  username: string,
  ctrl?: StreamControl,
  mediaByMessage?: ExportMediaLinks,
): AsyncGenerator<string> {
  // 空数组也要与 `JSON.stringify([], null, 2)` 一致（就是 `[]`，没有内层换行）。
  if (msgs.length === 0) {
    yield '[]'
    return
  }
  yield '[\n'
  let buf: string[] = []
  for await (const item of paced(jsonItemChunks(msgs, username, mediaByMessage), ctrl)) {
    buf.push(item)
    if (buf.length < TXT_CHUNK_MSGS) continue
    yield buf.join('')
    buf = []
  }
  if (buf.length > 0) yield buf.join('')
  yield '\n]'
}

/** XML-escape a value for OOXML. */
export function xmlEsc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** sheet 的头部（`<sheetData>` 之前）—— 内存/流式两条路径必须拼出完全相同的字符串。 */
export const XLSX_SHEET_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
/** sheet 的尾部（`</sheetData>` 之后）。 */
export const XLSX_SHEET_TAIL = '</sheetData></worksheet>'

/**
 * 一块里放多少行。
 *
 * 块越大压缩率越好、内存上界越大：200 行 ≈ 24KB，10 万行的峰值也就几十 KB 级别，
 * 相对于「整份 sheet（10MB+）」差三个数量级。
 */
export const XLSX_CHUNK_ROWS = 200

/** xlsx 除 sheet1.xml 之外的固定部件（顺序与流式路径一致，避免两条路产物不同）。 */
export function xlsxStaticParts(): Array<{ name: string; data: string }> {
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="聊天记录" sheetId="1" r:id="rId1"/></sheets></workbook>'
  const wbRel = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
  const rootRel = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>'
  return [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRel },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRel },
  ]
}

/** 一行 `<row>` 的 XML（表格内容为空时也保持与改造前一致的结构）。 */
export function xlsxRowXml(row: string[]): string {
  return '<row>' + row.map(c => '<c t="inlineStr"><is><t>' + xmlEsc(c) + '</t></is></c>').join('') + '</row>'
}

/**
 * 分块规则：按 `XLSX_CHUNK_ROWS` 行攒一块。
 *
 * 抽出来是为了让「内存版」和「流式版」用同一套规则 —— 否则两条路的产物一旦漂移，
 * 同一份数据经过两个入口导出的 xlsx 就不同了。
 */
export function makeXlsxChunker(ctrl: StreamControl | undefined, total: number): {
  push: (row: string[]) => string | null
  finish: () => string[]
} {
  let buf = ''
  let done = 0
  return {
    push: (row) => {
      throwIfCancelled(ctrl?.signal)
      buf += xlsxRowXml(row)
      done += 1
      if (done % XLSX_CHUNK_ROWS !== 0) return null
      const out = buf
      buf = ''
      reportProgress(ctrl, 'format', done, total)
      return out
    },
    finish: () => {
      const out: string[] = []
      if (buf) out.push(buf)
      reportProgress(ctrl, 'format', done, total)
      out.push(XLSX_SHEET_TAIL)
      return out
    },
  }
}

/**
 * sheetData 的分块源（同步行源）：内存版走这条，逐块 join 出与改造前相同的字符串。
 * @param rows - 行源（含表头）。
 * @param ctrl - 进度/取消。
 * @param total - 已知总行数（未知传 0，只影响进度展示）。
 */
export function* xlsxSheetChunks(
  rows: Iterable<string[]>,
  ctrl?: StreamControl,
  total = 0,
): Generator<string> {
  yield XLSX_SHEET_HEAD
  const chunker = makeXlsxChunker(ctrl, total)
  for (const row of rows) {
    const chunk = chunker.push(row)
    if (chunk !== null) yield chunk
  }
  yield* chunker.finish()
}

/**
 * 每写出这么多行就让出一次事件循环。让的是 `setImmediate`（宏任务）而不是
 * 「`await` 异步生成器的下一跳」（微任务）—— 微任务永远不让定时器与其它请求插进来，
 * 而 H8 要保的正是「导出期间其它面板还查得到东西」。
 */
const WRITE_YIELD_EVERY_ROWS = 256

/**
 * sheetData 的分块源（同步/异步行源都可）：流式版走这条。
 *
 * 这是「xlsx 不再随行数涨内存」的关键——改造前是先把所有行变成 `rows` 数组、
 * 再由 `parts.join('')` 拼出整份 sheet，峰值与行数线性（10 万行时同时存在
 * 整份 XML 与所有行数组）。
 */
export async function* xlsxSheetChunksAsync(
  rows: Iterable<string[]> | AsyncIterable<string[]>,
  ctrl?: StreamControl,
  total = 0,
): AsyncGenerator<string> {
  yield XLSX_SHEET_HEAD
  const chunker = makeXlsxChunker(ctrl, total)
  let sinceYield = 0
  for await (const row of rows) {
    const chunk = chunker.push(row)
    if (chunk !== null) yield chunk
    sinceYield += 1
    if (sinceYield >= WRITE_YIELD_EVERY_ROWS) {
      sinceYield = 0
      throwIfCancelled(ctrl?.signal)
      await yieldToEventLoop()
    }
  }
  for (const chunk of chunker.finish()) yield chunk
}

/** 消息 → xlsx 行（含表头）。 */
export function* messageRows(msgs: WechatMessage[], username: string, mediaByMessage?: ExportMediaLinks): Generator<string[]> {
  yield mediaByMessage
    ? ['时间', '发送者', '类型', '内容', 'localId', '资源']
    : ['时间', '发送者', '类型', '内容', 'localId']
  for (const m of msgs) {
    const r = rowOf(m, username)
    const resources = contentMedia(mediaByMessage, m.localId).map(resourceText).join('\n')
    yield mediaByMessage
      ? [r.time, r.sender, r.typeLabel, r.text, String(m.localId), resources]
      : [r.time, r.sender, r.typeLabel, r.text, String(m.localId)]
  }
}

/** 内存版 sheet XML（与流式路径同一套分块规则，保证解出来的字节一致）。 */
export function xlsxSheetXml(rows: Iterable<string[]>, ctrl?: StreamControl): string {
  return Array.from(xlsxSheetChunks(rows, ctrl)).join('')
}

/**
 * Minimal real .xlsx (OOXML single sheet, no deps) —— 内存版，保持既有调用点行为不变。
 *
 * 行数不可控（整账号/大会话）时走 `writeXlsxStream`：那才是峰值与行数无关的路径。
 */
export function formatXlsx(msgs: WechatMessage[], username: string, ctrl?: StreamControl, mediaByMessage?: ExportMediaLinks): Uint8Array {
  return zipFiles([
    ...xlsxStaticParts(),
    { name: 'xl/worksheets/sheet1.xml', data: xlsxSheetXml(messageRows(msgs, username, mediaByMessage), ctrl) },
  ])
}

/**
 * 把「一行一条记录」的流写成 .xlsx 文件（流式，峰值与行数无关）。
 *
 * 供大数据量导出使用：sheet XML 逐块产出 → `ZipFileWriter.addStream` 流式 deflate
 * → temp + rename 原子落地。取消/失败都不留半成品。
 *
 * @param filePath - 目标路径。
 * @param rows - 行源（含表头；同步或异步迭代器）。
 * @param ctrl - 可选的进度/取消。
 */
export async function writeXlsxStream(
  filePath: string,
  rows: Iterable<string[]> | AsyncIterable<string[]>,
  ctrl?: StreamControl,
  /** 行数总量（已知就传）：不传则 'format' 阶段报 total=0，界面只能显示不定量进度。 */
  total = 0,
): Promise<void> {
  await writeZipAtomic(filePath, async (zip) => {
    for (const part of xlsxStaticParts()) await zip.addFile(part.name, part.data)
    await zip.addStream('xl/worksheets/sheet1.xml', xlsxSheetChunksAsync(rows, ctrl, total), ctrl)
  })
}
