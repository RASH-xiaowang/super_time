import type { ToolContext } from '../tools/types.ts';
import type { ArgumentEntity, ArgumentEntityKind, ArgumentEntityResolution, ArgumentFix, EntityLookup, JsonSchema, NormalizeToolArgumentsOptions, NumericArgumentPolicy } from './arguments-types.ts';
export declare const DATE_FIELDS: Set<string>;
export declare const ARRAY_STRING_MAX = 6;
/**
 * 已知工具的数值策略。
 *
 * schema 里目前只写了文字描述，没有 `minimum` / `maximum`，所以把范围放在这里，
 * 避免「模型填 1000 条」直接把上下文撑爆。
 */
export declare const TOOL_NUMERIC_POLICIES: Readonly<Record<string, Readonly<Record<string, NumericArgumentPolicy>>>>;
export declare const TOOL_ENUM_ALIASES: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>>;
export declare function normalizeEnumKey(value: string): string;
export declare function enumAliasesFor(toolName: string, field: string, options: NormalizeToolArgumentsOptions): Readonly<Record<string, string>>;
export declare function numericPolicyFor(toolName: string, field: string, schema: JsonSchema, options: NormalizeToolArgumentsOptions): NumericArgumentPolicy;
export declare function defaultEntityKind(toolName: string, field: string): ArgumentEntityKind | undefined;
export declare function lookupCatalog(value: string, catalog: readonly ArgumentEntity[]): ArgumentEntityResolution;
export declare function lookupEntity(value: string, kind: ArgumentEntityKind, context: ToolContext): EntityLookup;
export declare function looksLikeUsername(value: string): boolean;
export declare function trimString(field: string, value: string, fixes: ArgumentFix[]): string;
export declare function normalizeStringArray(field: string, value: unknown, maxItems: number, fixes: ArgumentFix[]): string[] | undefined;
