import type { ToolContext } from '../tools/types.ts';
import type { ArgumentNormalizationResult, NormalizeToolArgumentsOptions, RepairToolArgumentsOptions, ToolArgumentRepair } from './arguments-types.ts';
export { parseDateExpression, type ParsedDateExpression } from './date-expression.ts';
export type { ArgumentEntity, ArgumentEntityKind, ArgumentEntityResolution, ArgumentFix, ArgumentFixCode, ArgumentIssueCode, ArgumentNormalizationContext, ArgumentNormalizationFailure, ArgumentNormalizationResult, ArgumentNormalizationSuccess, ArgumentValidationIssue, NormalizeToolArgumentsOptions, NumericArgumentPolicy, RepairToolArgumentsOptions, ToolArgumentRepair, } from './arguments-types.ts';
export declare function normalizeToolArguments(tool: {
    name: string;
    parameters: Record<string, unknown>;
}, rawArgs: unknown, context: ToolContext, options?: NormalizeToolArgumentsOptions): ArgumentNormalizationResult;
/**
 * 主运行时入口：按工具名修复参数。
 *
 * 与 {@link normalizeToolArguments} 的关系：
 *   · 本函数负责查找注册表中的工具 schema、注入已知会话/联系人并应用强制范围；
 *   · 具体校验仍走同一套归一化实现，避免两条路径行为分叉。
 *
 * @param name - 工具名。
 * @param raw - 模型给出的不可信参数。
 * @param opts - 当前时刻、已知实体、强制范围。
 * @returns 可直接给工具执行的参数与可读修复说明。
 */
export declare function repairToolArguments(name: string, raw: unknown, opts?: RepairToolArgumentsOptions): ToolArgumentRepair;
