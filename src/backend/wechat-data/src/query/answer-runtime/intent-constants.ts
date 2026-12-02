/**
 * 统一意图的合法取值（原 `intent.ts` 第 44–54 行的运行期常量）。
 *
 * 与 `intent-types.ts` 分开是因为它是**值**：类型文件只放 `type`/`interface`，
 * 混合会让「只想拿类型」的模块把运行期依赖也拖进来（反之亦然）。
 *
 * @module answer-runtime/intent-constants
 */
import type { AnswerIntentKind } from './intent-types.ts'

export const ANSWER_INTENT_KINDS: readonly AnswerIntentKind[] = [
  'lookup',
  'aggregate',
  'relation',
  'timeline',
  'content_media',
  'open_qa',
  'clarify',
]

/** 媒体类型。 */

