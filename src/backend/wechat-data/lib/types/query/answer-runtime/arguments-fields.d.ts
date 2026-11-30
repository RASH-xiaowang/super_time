import type { ArgumentIssueCode, ArgumentFix, ArgumentValidationIssue, DateState, FieldNormalizationContext } from './arguments-types.ts';
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function isPlainRecord(value: unknown): value is Record<string, unknown>;
export declare function addIssue(errors: ArgumentValidationIssue[], code: ArgumentIssueCode, field: string, message: string, value: unknown, expected?: string): void;
/** 校验根参数形状，并把 null/undefined 归一为空对象。 */
export declare function argumentSource(rawArgs: unknown, fixes: ArgumentFix[], errors: ArgumentValidationIssue[]): Record<string, unknown> | undefined;
/** 处理未提供、undefined 或 null 的声明字段。 */
export declare function normalizeMissingArgument(input: FieldNormalizationContext): void;
/** 返回 true 表示该字段是枚举，已由本函数处理。 */
export declare function normalizeEnumArgument(input: FieldNormalizationContext): boolean;
/** 返回 true 表示该字段是数字或整数，已由本函数处理。 */
export declare function normalizeNumericArgument(input: FieldNormalizationContext): boolean;
/** 返回 true 表示该字段是数组，已由本函数处理。 */
export declare function normalizeArrayArgument(input: FieldNormalizationContext): boolean;
/** 返回 true 表示命中了日期字段，调用方需要执行日期范围收尾。 */
export declare function normalizeStringArgument(input: FieldNormalizationContext): boolean;
/** 返回 true 表示该字段是布尔值，已由本函数处理。 */
export declare function normalizeBooleanArgument(input: FieldNormalizationContext): boolean;
export declare function finalizeDateArguments(args: Record<string, unknown>, fixes: ArgumentFix[], dateState: DateState): void;
export declare function preservedUnknownFields(source: Record<string, unknown>, properties: Record<string, unknown>): string[];
