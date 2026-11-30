/**
 * 意图识别的全部正则表（原 `intent.ts` 第 263–311 行）。
 *
 * 零依赖：只导出常量，不引用任何类型或函数。调参就改这里，改完跑
 * `answer-runtime-intent.spec.ts`（那组用例逐条钉住了每个问法的归类）。
 *
 * @module answer-runtime/intent-patterns
 */
import type { AnswerMediaType } from './intent-types.ts';
export declare const MEDIA_PATTERNS: ReadonlyArray<readonly [AnswerMediaType, RegExp]>;
export declare const MEDIA_DEICTIC_RE: RegExp;
export declare const AGG_COUNT_RE: RegExp;
export declare const AGG_RANK_RE: RegExp;
export declare const AGG_SUM_RE: RegExp;
export declare const AGG_AVG_RE: RegExp;
export declare const AGG_DISTINCT_RE: RegExp;
export declare const AGG_TIME_GROUP_RE: RegExp;
export declare const AGG_SESSION_GROUP_RE: RegExp;
export declare const AGG_CONTACT_GROUP_RE: RegExp;
export declare const COMPARE_RE: RegExp;
export declare const RELATION_RE: RegExp;
export declare const TIMELINE_RE: RegExp;
export declare const WHO_RE: RegExp;
export declare const LOOKUP_VERB_RE: RegExp;
export declare const OPEN_ANALYSIS_RE: RegExp;
export declare const CHITCHAT_RE: RegExp;
export declare const CAPABILITY_RE: RegExp;
export declare const DEICTIC_SESSION_RE: RegExp;
export declare const PERSON_PRONOUN_RE: RegExp;
export declare const GENERIC_REFERENCE_RE: RegExp;
export declare const NON_CONTACT_SESSION_RE: RegExp;
export declare const ORDINAL_MESSAGE_RE: RegExp;
export declare const LATEST_MESSAGE_RE: RegExp;
export declare const PREVIOUS_MESSAGE_RE: RegExp;
export declare const CONTEXTUAL_MESSAGE_RE: RegExp;
export declare const SORT_ONLY_RECENCY_RE: RegExp;
