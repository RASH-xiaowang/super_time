/**
 * 消息类型归一化与内容解码（原 `messages.ts` 第 40–238 行）。
 *
 * 这一族是**纯函数**：只吃 Buffer / 字符串，不碰数据库 ⇒ 谁引它都不会成环，也最适合单测。
 *
 * @module query/messages-decode
 */
import { decompress } from 'fzstd'
import type { MessageRich } from '../types.ts'
import { RENDER_LABEL, classifyRender, richPlaceholder } from './parse.ts'
import { enterpriseNameFor, withChatlogEnterprise, type EnterpriseDisplayIndex } from './enterprise-display.ts'

/** zstd magic bytes (WCDB compressed blobs). */
const ZSTD_MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD])

/**
 * Normalize a wechat local_type.
 *
 * `local_type` 的高 32 位是 **appmsg 子类型 / 属性标志**，低 32 位才是类型。
 * 归一化必须取低 32 位：`25769803825 = 0x6_00000031`（文件）、
 * `8589934592049 = 0x7d0_00000031`（转账）、`244813135921 = 0x39_00000031`
 * （引用）都靠这一步落回 49。
 *
 * 旧实现写的是 `localType > 0x100000000 ? localType % 0x100000000 : localType`，
 * 对负值/恰好等于边界的值语义不明确；这里统一成 `& 0xFFFFFFFF` 语义，
 * 与 SQL 侧的 `(local_type & 4294967295)` 完全一致（此前两处口径不同）。
 * @param localType - raw local_type value from the DB.
 * @returns the normalized (low 32 bit) type value.
 */
export function normalizeMsgType(localType: number): number {
  if (!Number.isFinite(localType)) return 0
  const MOD = 0x100000000
  const v = Math.trunc(localType)
  // 正数取模即低 32 位（本机最大 8.6e12 < 2^53，整数精确）；负数按无符号回绕。
  return v >= 0 ? v % MOD : ((v % MOD) + MOD) % MOD
}

/**
 * Human label for a normalized message type (mirror st_control).
 *
 * 标签取值依据本机 138,604 条消息的 local_type 低 32 位普查：
 *   1×92865 文本 / 3×25987 图片 / 49×8740 应用消息 / 43×6646 视频 /
 *   10000×1955 系统消息 / 47×1466 表情 / 34×696 语音 / 50×135 通话 /
 *   48×92 位置 / 11000×13 无内容 / 42×5 名片 / 66×4 企业微信名片
 *
 * 两处经实测纠正、容易想当然的地方：
 *  - 49 不是"链接"：它只是 appmsg 容器。8,740 条里真正的链接只有约 506 条，
 *    其余是文件(6)/引用(57)/小程序(33)/接龙(53)/转账(2000)/合并转发(19)等，
 *    具体种类由 XML 的 <appmsg><type> 决定（见 parseAppmsg）。故通用标签用
 *    "应用消息"，精确种类由 rich 解析给出。
 *  - 10000 不是"撤回消息"：1,955 条中 revokemsg 仅 31 条，
 *    sysmsgtemplate 1,172 条、无 type 属性的纯文本系统消息 752 条。
 *    故通用标签保持"系统消息"，撤回只是其子类型。
 *
 * @param localType - raw local_type value from the DB.
 * @returns the Chinese display label for the type.
 */
export function msgTypeLabel(localType: number): string {
  switch (normalizeMsgType(localType)) {
    case 1: return '文本'
    case 3: return '图片'
    case 34: return '语音'
    case 42: return '名片'
    case 43: return '视频'
    case 47: return '表情'
    case 48: return '位置'
    case 49: return '应用消息'
    // 通话：Xml 里的 <room_type> 到底是语音还是视频**未经验证**（本机 135 条全在
    // 单聊会话，0×39 / 1×96），所以标签不再断言「语音」。
    case 50: return '通话'
    case 66: return '企业微信名片'
    case 244: case 246: return '文件'
    case 10000: return '系统消息'
    case 10002: return '撤回消息'
    case 11000: return '无内容消息'
    case 859832288: case 922746960: return '拍一拍'
    case 244135593199: return '小程序'
    default: return '未知消息'
  }
}

/** Decode raw column bytes: zstd-decompress when the magic matches. */
function tryDecompress(data: Buffer): Buffer | null {
  if (data.length >= 4 && data.subarray(0, 4).equals(ZSTD_MAGIC)) {
    try { return Buffer.from(decompress(data)) } catch { return null }
  }
  return null
}

/**
 * Decode a DB cell (TEXT or BLOB) to UTF-8 text, handling zstd + GBK.
 *
 * 2026-09-29 导出：撤回原文归档（`revoke-retain.ts`）也要用它 —— 微信的 `message_content`
 * 对**文本**也可能存成 zstd 压缩块（magic `28 B5 2F FD`），不先解码就会存进一堆乱码字节。
 */
export function decodeBlobText(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' || typeof v === 'symbol') return String(v)
  const raw = Buffer.from(v instanceof Uint8Array ? v : [])
  const decompressed = tryDecompress(raw)
  const bytes = decompressed ?? raw
  // UTF-8 first; GBK fallback for legacy-encoded fields.
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return new TextDecoder('gbk', { fatal: false }).decode(bytes)
  }
}

/** Read a TEXT-or-BLOB column as raw bytes (rusqlite get_bytes equivalent). */
export function cellBytes(v: unknown): Buffer {
  if (v instanceof Uint8Array) return Buffer.from(v)
  if (typeof v === 'string') return Buffer.from(v, 'utf8')
  return Buffer.alloc(0)
}

/**
 * Resolve wechat system-message placeholders: `$wxid_xxx$` to the contact’s
 * display name. System messages (type 10000) reference a sender by id and
 * must render as the contact name (e.g. the red-packet notice).
 * @param text - raw display text.
 * @param contactNames - username -> display-name map.
 * @returns text with resolved names (unknown ids stay as-is).
 */
export function resolveSysRefs(text: string, contactNames: Map<string, string>): string {
  const D = String.fromCharCode(36)
  let out = ''
  let rest = text
  for (;;) {
    const s = rest.indexOf(D)
    if (s < 0) { out += rest; break }
    const e = rest.indexOf(D, s + 1)
    if (e < 0) { out += rest; break }
    const id = rest.slice(s + 1, e)
    if (/^[A-Za-z0-9_.@-]{3,64}$/.test(id) && contactNames.has(id)) {
      out += rest.slice(0, s) + ' ' + (contactNames.get(id) ?? id) + ' '
      rest = rest.slice(e + 1)
    } else {
      out += rest.slice(0, e + 1)
      rest = rest.slice(e + 1)
    }
  }
  return out
}

/**
 * Strip XML/二进制噪声，得到一句可读的正文预览。
 *
 * 旧实现是「删掉所有 `<...>` 再截断」，这在**标签未闭合或属性特别多**时会翻车：
 * 正则匹配不到 `>`，于是整串属性被当成正文 —— 实测 207 条表情、5,604 条视频消息
 * 由此渲染出 `fromusername = "wxid_..." md5 = "626ac..." …` 这样的属性汤。
 * 现在对 XML 只取**文本节点与 CDATA**（属性一律丢弃）；非 XML（含 base64 头）走原样。
 * @param content - raw message content.
 * @returns a plain-text preview (max 200 chars).
 */
export function msgText(content: string): string {
  if (!content) return ''
  let raw = content.replace(/^\s+/, '')
  // 群消息的原始内容是 `wxid_xxx:\n<sysmsg …>` 这种「发送者前缀 + 载荷」。
  // 不先剥掉前缀，下面「是不是 XML」的判断就会落空，整段 XML 被当普通文本原样返回
  // —— 实测群里的系统消息（10000）就是这样把 <sysmsg …> 直接显示出来的。
  const prefix = raw.match(/^[A-Za-z0-9_@.\-]{3,64}:\s/)
  if (prefix) raw = raw.slice(prefix[0].length).replace(/^\s+/, '')
  if (!raw.startsWith('<')) {
    // 非 XML：图片消息的 content 常是一段 base64 文件头，那不是给人看的内容。
    if (/^[A-Za-z0-9+/=]{40,}$/.test(raw.replace(/\s+/g, ''))) return ''
    return raw.replace(/\s+/g, ' ').trim().slice(0, 200)
  }
  const parts: string[] = []
  for (const m of raw.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>|>([^<]+)</g)) {
    const v = (m[1] ?? m[2] ?? '').trim()
    if (v) parts.push(v)
    if (parts.join(' ').length > 200) break
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

/**
 * rich 描述 → 一句可读占位。
 *
 * 实现已迁到 `parse.ts`（`richPlaceholder`）以便与 `renderType` 分类同源；
 * 这里保留同名导出，避免其它模块的 import 断掉。
 */
export { richPlaceholder }

/**
 * 消息内容里是否可能带 @ 提及。
 *
 * 结构化 @ 列表在 `source` 列（`<msgsource><atuserlist>`），只有群消息才有；
 * 私聊/系统消息直接跳过，省掉每条的 XML 正则开销。
 */
export function needsAtUsers(talker: string, type: number, content: string): boolean {
  if (!talker.endsWith('@chatroom')) return false
  if (type !== 1 && type !== 49) return false
  return content.includes('@')
}

/** Attach WeCom display metadata to a parsed rich card without changing storage. */
export function withRichEnterprise(rich: MessageRich, index: EnterpriseDisplayIndex): MessageRich {
  let next = rich
  if (rich.type === 'contact') {
    const enterpriseName = enterpriseNameFor(index, rich.username)
    if (enterpriseName !== undefined) next = { ...next, enterpriseName }
  }
  if (rich.records !== undefined && rich.records.length > 0) {
    next = { ...next, records: withChatlogEnterprise(rich.records, index) }
  }
  return next
}

