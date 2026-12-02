/**
 * AI 回复的分段规划与 sourceRef 编码。
 *
 * 模型只调用一次。换行先并成一段，避免气泡中间空一行。
 * 一句大约 20 个字（这组聊天里一句的常见长度）；写到这个长度就可以在句末分成下一条。
 * 短于这个长度的回复不切开。单段仍不得超过通道上限。
 */
import { FEATHER_MESSAGE_MAX_UTF16 } from '../message-list-store-shared.ts'

/**
 * 允许分成下一条的最小长度，取这组对话里一句话的常见字数。
 * 可见的完整句子大约 16–24 个字，平均接近 20。
 */
export const CHAT_AI_REPLY_SEGMENT_MAX_UTF16 = 20
/** @deprecated 与 {@link CHAT_AI_REPLY_SEGMENT_MAX_UTF16} 相同，保留给旧调用。 */
export const CHAT_AI_REPLY_PRIVATE_SEGMENT_MAX_UTF16 = 20
export const CHAT_AI_REPLY_TEXT_MAX = 4000
export const CHAT_AI_REPLY_MAX_SEGMENTS = 50

/**
 * 按会话取分段上限。
 * @param _chatUsername - 保留参数，群聊不再使用更短的切段长度。
 * @returns 大约一句的字数；超过后可以在句末分成下一条。
 */
export function segmentLimitForChat(_chatUsername: string): number {
  return CHAT_AI_REPLY_SEGMENT_MAX_UTF16
}

export interface ChatAiReplySourceRefParts {
  accountKey: string
  chatUsername: string
  createTime: number
  localId: number
  /** 第一条为 1；后续分段从 2 开始。 */
  segmentIndex: number
  /** 去掉可选 `:segment:<n>` 后的基础幂等键。 */
  baseSourceRef: string
}

const AI_REPLY_SOURCE_REF_RE =
  /^ai-reply:([^:]+):([^:]+):(\d+):(\d+)(?::segment:(\d+))?$/

const DISALLOWED_SEGMENT_END_RE = /[。，、；：,.…;:]$/

export function parseChatAiReplySourceRef(
  value: string | undefined,
): ChatAiReplySourceRefParts | null {
  if (value === undefined || value === '') return null
  const match = AI_REPLY_SOURCE_REF_RE.exec(value)
  if (match === null) return null
  const accountKey = match[1] ?? ''
  const chatUsername = match[2] ?? ''
  const createTime = Number(match[3] ?? '')
  const localId = Number(match[4] ?? '')
  const segmentIndex = match[5] === undefined ? 1 : Number(match[5])
  if (
    accountKey === ''
    || chatUsername === ''
    || !Number.isSafeInteger(createTime)
    || createTime < 0
    || !Number.isSafeInteger(localId)
    || localId <= 0
    || !Number.isSafeInteger(segmentIndex)
    || segmentIndex <= 0
  ) {
    return null
  }
  return {
    accountKey,
    chatUsername,
    createTime,
    localId,
    segmentIndex,
    baseSourceRef: 'ai-reply:' + accountKey + ':' + chatUsername
      + ':' + String(createTime) + ':' + String(localId),
  }
}

export function chatAiReplySegmentSourceRef(baseSourceRef: string, segmentIndex: number): string {
  const index = Math.trunc(segmentIndex)
  if (index <= 1) return baseSourceRef
  return baseSourceRef + ':segment:' + String(index)
}

/**
 * 换行、空行都并成一条再发送。没超过 cap 不切开；
 * 超过时才按句末标点切开，仍超长再硬切。不会拆开 emoji 的代理对。
 */
export function splitChatAiReplyText(
  text: string,
  limit = CHAT_AI_REPLY_SEGMENT_MAX_UTF16,
): string[] {
  const trimmed = joinReplyLines(text)
  if (trimmed === '') return []
  const cap = Math.min(
    FEATHER_MESSAGE_MAX_UTF16,
    Math.max(1, Math.trunc(limit) || CHAT_AI_REPLY_SEGMENT_MAX_UTF16),
  )
  if (trimmed.length <= cap) return nonEmptySegments([trimmed])

  const out: string[] = []
  let buffer = ''
  for (const sentence of trimmed.split(/(?<=[。！？；!?;])/)) {
    const next = sentence.trim()
    if (next === '') continue
    if (buffer !== '' && buffer.length + next.length > cap) {
      out.push(buffer)
      buffer = ''
    }
    if (next.length > cap) {
      if (buffer !== '') {
        out.push(buffer)
        buffer = ''
      }
      out.push(...hardSplit(next, cap))
      continue
    }
    buffer += next
  }
  if (buffer !== '') out.push(buffer)
  const normalized = nonEmptySegments(out)
  return normalized.length > 0 ? normalized : nonEmptySegments([trimmed])
}

/** 把模型插入的换行并回同一段。上一行已有句末标点就直接接上，否则补一个逗号。 */
function joinReplyLines(text: string): string {
  const parts = text.trim().split(/\n+/).map((part) => part.trim()).filter((part) => part !== '')
  if (parts.length === 0) return ''
  let out = parts[0] ?? ''
  for (let i = 1; i < parts.length; i += 1) {
    const next = parts[i] ?? ''
    if (next === '') continue
    out += /[。！？!?…，、；：,;:]$/.test(out) ? next : '，' + next
  }
  return out
}

/**
 * 消息气泡结尾只保留问号/感叹号；逗号、句号、分号等仅作为句中分隔。
 * 仅清洗分段末尾，不影响正文内部标点。
 */
function cleanSegmentEnd(value: string): string {
  let text = value.trimEnd()
  while (DISALLOWED_SEGMENT_END_RE.test(text)) {
    text = text.slice(0, -1).trimEnd()
  }
  return text
}

function nonEmptySegments(values: string[]): string[] {
  return values
    .map(cleanSegmentEnd)
    .filter((value) => value !== '')
}

function hardSplit(value: string, cap: number): string[] {
  const out: string[] = []
  let rest = value
  while (rest.length > cap) {
    const safeLimit = utf16SafeCutIndex(rest, cap)
    const window = rest.slice(0, Math.max(1, safeLimit))
    const secondary = /[，、：；,;:][^，、：；,;:]*$/.exec(window)
    const secondaryCut = secondary !== null
      && secondary.index + 1 >= Math.floor(cap / 2)
      ? secondary.index + 1
      : -1
    const cut = secondaryCut > 0 ? Math.min(secondaryCut, safeLimit) : safeLimit
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest !== '') out.push(rest)
  return out.filter((part) => part !== '')
}

function utf16SafeCutIndex(value: string, maxUnits: number): number {
  let units = 0
  let index = 0
  for (const character of value) {
    if (units + character.length > maxUnits) break
    units += character.length
    index += character.length
  }
  if (index > 0) return index
  // 单码点本身已超过上限时宁可让该段略长，也不能留下孤立代理项。
  return Array.from(value)[0]?.length ?? 1
}
