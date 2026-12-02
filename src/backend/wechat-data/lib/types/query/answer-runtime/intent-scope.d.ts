import type { AnswerAggregationDimension, AnswerHistoryMessage, AnswerMediaType, AnswerMessageReference } from './intent-types.ts';
export declare function inferMediaTypes(text: string): AnswerMediaType[];
/**
 * 从文本推断媒体类型（也用于把历史 / trace 里的 `[图片]`、文件名归一化）。
 * @param text - 原始文本。
 * @returns 去重后的媒体类型。
 */
export declare function inferMediaTypesFromText(text: string): AnswerMediaType[];
export declare function inferAggregationDimensions(q: string): AnswerAggregationDimension[];
export declare function detectMessageReference(q: string, mediaTypes: readonly AnswerMediaType[], session?: string): AnswerMessageReference | undefined;
export declare function findKnownEntity(q: string, values: readonly string[]): string | undefined;
export declare function extractQuotedSession(q: string): string | undefined;
export declare function extractContactFromHistory(history: readonly AnswerHistoryMessage[], knownEntities: readonly string[]): string | undefined;
export declare function historyHasReferenceContext(history: readonly AnswerHistoryMessage[]): boolean;
