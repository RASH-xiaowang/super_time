/**
 * 旧检索意图 ⇄ 统一意图的映射（原 `intent.ts` 第 218–266 行）。
 *
 * 单独成文件的原因：{@link classifyAnswerIntent} 用它做兼容归一，口子那一侧也要导出它；
 * 放在 kind 或 classify 里都会让两者互相 import。
 *
 * @module answer-runtime/intent-legacy
 */
import type { IntentKind } from '../retrieval/types.ts';
import type { AnswerIntentKind } from './intent-types.ts';
export declare const LEGACY_TO_ANSWER: Record<IntentKind, AnswerIntentKind>;
/**
 * 旧意图 -> 统一意图。
 * @param kind - 旧检索意图。
 * @returns 统一意图。
 */
export declare function mapLegacyIntent(kind: IntentKind): AnswerIntentKind;
/**
 * 统一意图 -> 旧检索意图。
 * @param kind - 统一意图。
 * @param options - lookup 是否带「最近 / 最新」排序语义。
 * @returns 旧检索意图。
 */
export declare function toLegacyIntent(kind: AnswerIntentKind, options?: {
    recency?: boolean;
    comparison?: boolean;
}): IntentKind;
/** 判断一个值是否是统一意图。 */
export declare function isAnswerIntentKind(value: unknown): value is AnswerIntentKind;
