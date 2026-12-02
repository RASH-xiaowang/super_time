/**
 * 小工具：去重、夹取、联系人判定（原 `intent.ts` 第 313–358 行）。
 *
 * 零依赖（只读类型），所以 `intent-scope` 与 `intent-classify` 都能引它。
 *
 * @module answer-runtime/intent-util
 */
import { NON_CONTACT_SESSION_RE } from './intent-patterns.ts'
import type { AnswerAggregationDimension, AnswerMediaType } from './intent-types.ts'

export function unique(values: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const value = String(raw ?? '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/**
 * 当前单聊本身是否足以确定「他/她/对方」是谁。
 *
 * 群聊不能把群名当成某位成员；公众号、服务号等也不是第三人称联系人。
 * 单聊则相反：用户已经选中某个人，问题里的第三人称默认就是这位联系人。
 * @param input - 当前会话 username、显示名与可选类型。
 * @returns 可用于代词消解的联系人显示名；非单聊返回 undefined。
 */
export function resolvePrivateSessionContact(input: {
  username?: string
  displayName?: string
  kind?: 'private' | 'group'
}): string | undefined {
  const username = String(input.username ?? '').trim()
  if (username === '') return undefined
  const kind = input.kind ?? (/@chatroom$/i.test(username) ? 'group' : 'private')
  if (kind !== 'private' || /@chatroom$/i.test(username) || NON_CONTACT_SESSION_RE.test(username)) {
    return undefined
  }
  const displayName = String(input.displayName ?? '').trim()
  return displayName !== '' ? displayName : username
}

function uniqueMedia(values: readonly AnswerMediaType[]): AnswerMediaType[] {
  const out: AnswerMediaType[] = []
  for (const value of values) if (!out.includes(value)) out.push(value)
  return out
}

export function uniqueDimensions(values: readonly AnswerAggregationDimension[]): AnswerAggregationDimension[] {
  const out: AnswerAggregationDimension[] = []
  for (const value of values) if (!out.includes(value)) out.push(value)
  return out
}

export function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0.5
  return Math.max(0, Math.min(0.99, Math.round(value * 100) / 100))
}
