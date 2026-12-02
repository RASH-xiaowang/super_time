/**
 * 旧检索意图 ⇄ 统一意图的映射（原 `intent.ts` 第 218–266 行）。
 *
 * 单独成文件的原因：{@link classifyAnswerIntent} 用它做兼容归一，口子那一侧也要导出它；
 * 放在 kind 或 classify 里都会让两者互相 import。
 *
 * @module answer-runtime/intent-legacy
 */
import type { IntentKind } from '../retrieval/types.ts'
import { ANSWER_INTENT_KINDS } from './intent-constants.ts'
import type { AnswerIntentKind } from './intent-types.ts'

export const LEGACY_TO_ANSWER: Record<IntentKind, AnswerIntentKind> = {
  recency_lookup: 'lookup',
  entity_lookup: 'lookup',
  time_range: 'timeline',
  aggregation: 'aggregate',
  comparison: 'relation',
  open_qa: 'open_qa',
}

/**
 * 旧意图 -> 统一意图。
 * @param kind - 旧检索意图。
 * @returns 统一意图。
 */
export function mapLegacyIntent(kind: IntentKind): AnswerIntentKind {
  return LEGACY_TO_ANSWER[kind] ?? 'open_qa'
}

/**
 * 统一意图 -> 旧检索意图。
 * @param kind - 统一意图。
 * @param options - lookup 是否带「最近 / 最新」排序语义。
 * @returns 旧检索意图。
 */
export function toLegacyIntent(
  kind: AnswerIntentKind,
  options: { recency?: boolean; comparison?: boolean } = {},
): IntentKind {
  switch (kind) {
    case 'lookup':
      return options.recency === true ? 'recency_lookup' : 'entity_lookup'
    case 'aggregate':
      return 'aggregation'
    case 'relation':
      return options.comparison === true ? 'comparison' : 'entity_lookup'
    case 'timeline':
      return 'time_range'
    case 'content_media':
      return 'entity_lookup'
    case 'open_qa':
    case 'clarify':
      return 'open_qa'
  }
}

/** 判断一个值是否是统一意图。 */
export function isAnswerIntentKind(value: unknown): value is AnswerIntentKind {
  return typeof value === 'string' && (ANSWER_INTENT_KINDS as readonly string[]).includes(value)
}

