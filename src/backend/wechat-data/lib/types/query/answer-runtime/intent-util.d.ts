import type { AnswerAggregationDimension } from './intent-types.ts';
export declare function unique(values: readonly string[]): string[];
/**
 * 当前单聊本身是否足以确定「他/她/对方」是谁。
 *
 * 群聊不能把群名当成某位成员；公众号、服务号等也不是第三人称联系人。
 * 单聊则相反：用户已经选中某个人，问题里的第三人称默认就是这位联系人。
 * @param input - 当前会话 username、显示名与可选类型。
 * @returns 可用于代词消解的联系人显示名；非单聊返回 undefined。
 */
export declare function resolvePrivateSessionContact(input: {
    username?: string;
    displayName?: string;
    kind?: 'private' | 'group';
}): string | undefined;
export declare function uniqueDimensions(values: readonly AnswerAggregationDimension[]): AnswerAggregationDimension[];
export declare function clamp(value: number): number;
