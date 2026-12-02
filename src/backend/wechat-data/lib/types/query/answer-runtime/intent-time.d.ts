import type { AnswerIntentContext, AnswerTimeRange } from './intent-types.ts';
/**
 * 把问题里的时间表达解析成绝对范围。
 *
 * 旧 `resolveRelativeDate` 继续负责日期 / 周几 / 月日，保证行为兼容；
 * 这里补充裸「上周 / 上个月 / 最近 N 天」窗口，以及相对上一轮时间窗的递进。
 * @param text - 用户问题。
 * @param options.now - 当前时刻（可注入）。
 * @param options.previous - 上一轮时间范围；仅用于递进问法。
 * @returns 结构化时间范围；没有时间线索时返回 undefined。
 */
export declare function resolveAnswerTimeRange(text: string, options?: {
    now?: Date;
    previous?: AnswerTimeRange;
}): AnswerTimeRange | undefined;
export declare function asTimeRange(value: AnswerIntentContext['lastTimeRange']): AnswerTimeRange | undefined;
