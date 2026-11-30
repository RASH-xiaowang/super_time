/**
 * 范围线索：媒体类型、聚合维度、消息序号与联系人推断（原 `intent.ts`
 * 第 690–833 行）。
 *
 * 这一族全部是「文本 → 字段」的纯推断，不决定意图种类；种类判断在 `intent-kind`。
 *
 * @module answer-runtime/intent-scope
 */
import { ENTITY_ATTR_RE } from './intent-tool-hints.ts'
import {
  MEDIA_PATTERNS,
  MEDIA_DEICTIC_RE,
  AGG_COUNT_RE,
  AGG_RANK_RE,
  AGG_SUM_RE,
  AGG_AVG_RE,
  AGG_DISTINCT_RE,
  AGG_TIME_GROUP_RE,
  AGG_SESSION_GROUP_RE,
  AGG_CONTACT_GROUP_RE,
  COMPARE_RE,
  DEICTIC_SESSION_RE,
  PERSON_PRONOUN_RE,
  GENERIC_REFERENCE_RE,
  NON_CONTACT_SESSION_RE,
  ORDINAL_MESSAGE_RE,
  LATEST_MESSAGE_RE,
  PREVIOUS_MESSAGE_RE,
  CONTEXTUAL_MESSAGE_RE,
} from './intent-patterns.ts'
import { uniqueDimensions } from './intent-util.ts'
import type {
  AnswerAggregationDimension,
  AnswerHistoryMessage,
  AnswerIntentContext,
  AnswerMediaType,
  AnswerMessageReference,
  AnswerScopeHints,
} from './intent-types.ts'

export function inferMediaTypes(text: string): AnswerMediaType[] {
  const q = String(text ?? '')
  const out: AnswerMediaType[] = []
  for (const [kind, re] of MEDIA_PATTERNS) {
    re.lastIndex = 0
    if (re.test(q) && !out.includes(kind)) out.push(kind)
  }
  return out
}

/**
 * 从文本推断媒体类型（也用于把历史 / trace 里的 `[图片]`、文件名归一化）。
 * @param text - 原始文本。
 * @returns 去重后的媒体类型。
 */
export function inferMediaTypesFromText(text: string): AnswerMediaType[] {
  return inferMediaTypes(text)
}

export function inferAggregationDimensions(q: string): AnswerAggregationDimension[] {
  const out: AnswerAggregationDimension[] = []
  if (AGG_COUNT_RE.test(q)) out.push('count')
  if (AGG_SUM_RE.test(q)) out.push('sum')
  if (AGG_AVG_RE.test(q)) out.push('average')
  if (AGG_RANK_RE.test(q)) out.push('ranking')
  if (AGG_DISTINCT_RE.test(q)) out.push('distinct')
  if (AGG_TIME_GROUP_RE.test(q)) out.push('group_by_time')
  if (AGG_SESSION_GROUP_RE.test(q)) out.push('group_by_session')
  if (AGG_CONTACT_GROUP_RE.test(q)) out.push('group_by_contact')
  if (COMPARE_RE.test(q)) out.push('compare')
  return uniqueDimensions(out)
}

function parseChineseOrdinal(value: string): number | undefined {
  const raw = String(value ?? '').trim()
  if (/^\d+$/.test(raw)) {
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  const digits: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  }
  if (raw === '十') return 10
  if (raw === '百') return 100
  if (raw.length === 1) return digits[raw]
  if (raw.length === 2) {
    const first = digits[raw[0] ?? '']
    const second = digits[raw[1] ?? '']
    if (raw[1] === '十' && first) return first * 10
    if (raw[0] === '十' && second) return 10 + second
  }
  if (raw.length === 3) {
    const first = digits[raw[0] ?? '']
    const second = digits[raw[2] ?? '']
    if (raw[1] === '十' && first && second) return first * 10 + second
  }
  return undefined
}

export function detectMessageReference(
  q: string,
  mediaTypes: readonly AnswerMediaType[],
  session?: string,
): AnswerMessageReference | undefined {
  const ordinal = ORDINAL_MESSAGE_RE.exec(q)
  if (ordinal) {
    const number = parseChineseOrdinal(ordinal[2] ?? '')
    if (number) {
      return {
        kind: 'ordinal',
        ordinal: number,
        fromEnd: Boolean(ordinal[1]),
        ...(session ? { session } : {}),
        explicit: true,
        reason: `${ordinal[1] ? '倒数' : ''}第 ${String(number)} 条消息`,
      }
    }
  }
  if (mediaTypes.length > 0 && (MEDIA_DEICTIC_RE.test(q) || /刚才那个|刚刚那个|那个东西/.test(q))) {
    return {
      kind: 'media',
      ...(session ? { session } : {}),
      mediaTypes: [...mediaTypes],
      explicit: true,
      reason: `媒体指代：${mediaTypes.join('/')}`,
    }
  }
  if (LATEST_MESSAGE_RE.test(q)) {
    return { kind: 'latest', ...(session ? { session } : {}), explicit: true, reason: '指代最新一条消息' }
  }
  if (PREVIOUS_MESSAGE_RE.test(q)) {
    return { kind: 'previous', ...(session ? { session } : {}), explicit: true, reason: '指代上一条消息' }
  }
  if (CONTEXTUAL_MESSAGE_RE.test(q)) {
    return { kind: 'contextual', ...(session ? { session } : {}), explicit: true, reason: '指代对话中的某条消息' }
  }
  return undefined
}

export function findKnownEntity(q: string, values: readonly string[]): string | undefined {
  let hit: string | undefined
  for (const raw of values) {
    const value = String(raw ?? '').trim()
    if (value.length < 2 || !q.includes(value)) continue
    if (!hit || value.length > hit.length) hit = value
  }
  return hit
}

export function extractQuotedSession(q: string): string | undefined {
  const m = /(?:会话|群聊|群|聊天)[：:\s]*[“"「『]([^”"」』]{1,30})[”"」』]/.exec(q)
  if (m?.[1]) return m[1].trim()
  const named = /(?:在|打开)\s*[“"「『]([^”"」』]{1,30})[”"」』]/.exec(q)
  if (named?.[1]) return named[1].trim()
  // 「最近和「z_卖酒」聊了什么」：和/跟/与 + 引号名 是明确的会话线索。
  // 不把任意引号短语都当会话，避免把字段名、文件名误识别成聊天对象。
  const withTarget = /(?:和|跟|与)\s*[“"「『]([^”"」』]{1,30})[”"」』]/.exec(q)
  return withTarget?.[1]?.trim()
}

export function extractContactFromHistory(
  history: readonly AnswerHistoryMessage[],
  knownEntities: readonly string[],
): string | undefined {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i]
    if (!m || m.role !== 'user') continue
    const hit = findKnownEntity(m.content, knownEntities)
    if (hit) return hit
    const named = /(?:和|跟|与)\s*([\u4e00-\u9fa5A-Za-z0-9_-]{2,20})\s*(?:的)?(?:聊天|对话|聊|说|联系)/.exec(m.content)
    if (named?.[1]) return named[1]
  }
  return undefined
}

export function historyHasReferenceContext(history: readonly AnswerHistoryMessage[]): boolean {
  if (history.length === 0) return false
  return history.some(m =>
    /\[(图片|视频|文件|语音|链接|表情)\]|\.(?:jpe?g|png|gif|webp|mp4|mov|pdf|docx?|xlsx?|zip|mp3|wav)\b/i.test(m.content)
    || CONTEXTUAL_MESSAGE_RE.test(m.content)
    || PREVIOUS_MESSAGE_RE.test(m.content)
    || LATEST_MESSAGE_RE.test(m.content),
  )
}
