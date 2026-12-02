/**
 * 参数归一的形状（原 `arguments.ts` 第 20–291 行）。
 *
 * 对外的 `ArgumentValidationIssue` / `ArgumentFix` / `ArgumentNormalizationResult` 是调用方要读的；
 * `FieldNormalizationContext` / `DateState` / `JsonSchema` 是内部规则用的。放在一起是因为
 * 「规则表」与「结果形状」必须同时改，分开就会漂。
 *
 * @module answer-runtime/arguments-types
 */
import type { ToolContext } from '../tools/types.ts';
/** 需要解析成 username 的实体类型。 */
export type ArgumentEntityKind = 'session' | 'contact';
/** 参数归一化失败的稳定分类。 */
export type ArgumentIssueCode = 'invalid_arguments_root' | 'missing_required' | 'invalid_type' | 'invalid_enum' | 'invalid_date' | 'invalid_format' | 'unresolved_entity' | 'ambiguous_entity';
/** 参数修复类型（用于过程展示与测试断言）。 */
export type ArgumentFixCode = 'arguments_coerced' | 'trimmed' | 'null_omitted' | 'array_normalized' | 'number_coerced' | 'integer_truncated' | 'range_clamped' | 'enum_alias' | 'date_normalized' | 'date_range_expanded' | 'date_swapped' | 'entity_resolved';
/** 一条结构化参数错误。 */
export interface ArgumentValidationIssue {
    code: ArgumentIssueCode;
    field: string;
    message: string;
    value?: unknown;
    expected?: string;
}
/** 一条可读的参数修复说明。 */
export interface ArgumentFix {
    code: ArgumentFixCode;
    field: string;
    message: string;
    from?: unknown;
    to?: unknown;
}
/** 会话或联系人目录项。 */
export interface ArgumentEntity {
    username: string;
    name?: string;
    aliases?: readonly string[];
}
/** 实体解析结果。 */
export type ArgumentEntityResolution = {
    status: 'resolved';
    entity: ArgumentEntity;
} | {
    status: 'ambiguous';
    candidates: readonly ArgumentEntity[];
} | {
    status: 'not_found';
};
/**
 * 参数归一化可用的扩展上下文。
 *
 * 这里不修改既有 `ToolContext`，而是用可选字段做结构化扩展；
 * 普通工具上下文传进来仍然合法。
 */
export interface ArgumentNormalizationContext extends ToolContext {
    sessionCatalog?: readonly ArgumentEntity[];
    contactCatalog?: readonly ArgumentEntity[];
    resolveArgumentEntity?: (value: string, kind: ArgumentEntityKind, context: ToolContext) => ArgumentEntityResolution | undefined;
}
/** 单个数值参数的安全范围。 */
export interface NumericArgumentPolicy {
    min?: number;
    max?: number;
    integer?: boolean;
}
/** 归一化入口的可选覆盖项（默认值来自工具名与 schema）。 */
export interface NormalizeToolArgumentsOptions {
    now?: Date;
    /** 显式指定某个字段解析成会话/联系人。 */
    entityFields?: Readonly<Record<string, ArgumentEntityKind>>;
    /** 覆盖工具默认的数值范围。 */
    numeric?: Readonly<Record<string, NumericArgumentPolicy>>;
    /** 覆盖工具默认的枚举别名。 */
    enumAliases?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}
/** 归一化成功结果。 */
export interface ArgumentNormalizationSuccess {
    ok: true;
    args: Record<string, unknown>;
    fixes: ArgumentFix[];
    preservedUnknownFields: string[];
}
/** 归一化失败结果；`args` 是已经成功修复的部分，调用方不要拿它直接执行。 */
export interface ArgumentNormalizationFailure {
    ok: false;
    args: Record<string, unknown>;
    errors: ArgumentValidationIssue[];
    fixes: ArgumentFix[];
    preservedUnknownFields: string[];
}
export type ArgumentNormalizationResult = ArgumentNormalizationSuccess | ArgumentNormalizationFailure;
/**
 * 主运行时直接使用的参数修复结果（保持字段名稳定）。
 */
export type ToolArgumentRepair = {
    ok: boolean;
    args: Record<string, unknown>;
    repairs: string[];
    error?: string;
    field?: string;
};
/** `repairToolArguments` 的选项。 */
export interface RepairToolArgumentsOptions {
    now?: Date;
    knownSessions?: string[];
    /** 结构化会话目录：把显示名/别名确定性解析成真实 username。 */
    knownSessionCatalog?: readonly ArgumentEntity[];
    knownContacts?: string[];
    /** 服务端强制范围；工具 schema 有 `username` 时无条件覆盖模型输入。 */
    forcedScope?: {
        username?: string;
    };
}
export type JsonSchema = Record<string, unknown>;
export interface DateState {
    from?: string;
    to?: string;
    haveFrom?: boolean;
    haveTo?: boolean;
    /** `from: 上周` 这类整段表达可用于补齐缺失的 to。 */
    fromExpandedTo?: string;
    /** `to: 上个月` 这类整段表达可用于补齐缺失的 from。 */
    toExpandedFrom?: string;
}
export interface EntityLookup {
    configured: boolean;
    resolution?: ArgumentEntityResolution;
}
export interface FieldNormalizationContext {
    args: Record<string, unknown>;
    field: string;
    schema: JsonSchema;
    value: unknown;
    required: boolean;
    toolName: string;
    options: NormalizeToolArgumentsOptions;
    context: ToolContext;
    now: Date;
    fixes: ArgumentFix[];
    errors: ArgumentValidationIssue[];
    entityFields: Readonly<Record<string, ArgumentEntityKind>>;
    dateState: DateState;
}
