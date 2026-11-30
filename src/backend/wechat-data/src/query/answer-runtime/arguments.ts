/**
 * 问答工具参数的统一归一化与校验。
 * 
 * 模型给出的工具参数不可信：可能是 `null`、数字、对象，日期可能是「上周」，
 * 枚举可能写成「按消息数」，会话参数可能填显示名而不是 username。
 * 这些错误如果直接交给工具，最常见的表现不是报错，而是**静默查空**。
 * 
 * 本模块只做纯逻辑：不读数据库、不调用模型。会话/联系人解析通过
 * `ArgumentNormalizationContext` 的目录或 resolver 注入，便于 runtime 装配。
 * 
 * ## 2026-11-29：拆成 4 份（M21 单文件 ≤1000 行）
 * 
 *   · `arguments-types`   对外形状 + 内部上下文
 *   · `arguments-tables`  数值策略 / 枚举别名两张表 + 读表入口 + 字符串整形
 *   · `arguments-fields`  每种 JSON Schema 类型的归一规则
 *   · 本文件              `normalizeToolArguments` / `repairToolArguments` 两个入口
 * 
 * @module query/answer-runtime/arguments
 */
import { allTools } from '../tools/registry.ts'
import { findTool } from '../tools/types.ts'
import type { ToolContext } from '../tools/types.ts'
import { normalizeDateInput } from './date-expression.ts'
import type {
  ArgumentEntity,
  ArgumentEntityKind,
  ArgumentFix,
  ArgumentNormalizationContext,
  ArgumentNormalizationResult,
  ArgumentValidationIssue,
  FieldNormalizationContext,
  DateState,
  NormalizeToolArgumentsOptions,
  RepairToolArgumentsOptions,
  ToolArgumentRepair,
} from './arguments-types.ts'
import {
  argumentSource,
  isPlainRecord,
  isRecord,
  finalizeDateArguments,
  normalizeArrayArgument,
  normalizeBooleanArgument,
  normalizeEnumArgument,
  normalizeMissingArgument,
  normalizeNumericArgument,
  normalizeStringArgument,
  preservedUnknownFields,
} from './arguments-fields.ts'
export { parseDateExpression, type ParsedDateExpression } from './date-expression.ts'
export type {
  ArgumentEntity,
  ArgumentEntityKind,
  ArgumentEntityResolution,
  ArgumentFix,
  ArgumentFixCode,
  ArgumentIssueCode,
  ArgumentNormalizationContext,
  ArgumentNormalizationFailure,
  ArgumentNormalizationResult,
  ArgumentNormalizationSuccess,
  ArgumentValidationIssue,
  NormalizeToolArgumentsOptions,
  NumericArgumentPolicy,
  RepairToolArgumentsOptions,
  ToolArgumentRepair,
} from './arguments-types.ts'

export function normalizeToolArguments(
  tool: { name: string; parameters: Record<string, unknown> },
  rawArgs: unknown,
  context: ToolContext,
  options: NormalizeToolArgumentsOptions = {},
): ArgumentNormalizationResult {
  const fixes: ArgumentFix[] = []
  const errors: ArgumentValidationIssue[] = []
  const now = normalizeDateInput(options.now ?? context.now)
  const source = argumentSource(rawArgs, fixes, errors)
  if (!source) {
    return { ok: false, args: {}, errors, fixes, preservedUnknownFields: [] }
  }

  const args: Record<string, unknown> = { ...source }
  const properties = isRecord(tool.parameters['properties'])
    ? tool.parameters['properties']
    : {}
  const requiredValues = Array.isArray(tool.parameters['required'])
    ? tool.parameters['required'].filter((x): x is string => typeof x === 'string')
    : []
  const required = new Set(requiredValues)
  const entityFields: Record<string, ArgumentEntityKind> = { ...(options.entityFields ?? {}) }
  const dateState: DateState = {}
  let sawDateField = false

  for (const [field, rawSchema] of Object.entries(properties)) {
    const schema = isRecord(rawSchema) ? rawSchema : {}
    const supplied = Object.prototype.hasOwnProperty.call(source, field)
    const value = supplied ? source[field] : undefined
    const input: FieldNormalizationContext = {
      args,
      field,
      schema,
      value,
      required: required.has(field),
      toolName: tool.name,
      options,
      context,
      now,
      fixes,
      errors,
      entityFields,
      dateState,
    }
    if (!supplied || value === undefined || value === null) {
      normalizeMissingArgument(input)
      continue
    }
    if (normalizeEnumArgument(input)) continue
    if (normalizeNumericArgument(input)) continue
    if (normalizeArrayArgument(input)) continue
    if (schema['type'] === 'string') {
      if (normalizeStringArgument(input)) sawDateField = true
      continue
    }
    if (normalizeBooleanArgument(input)) continue

    // 未知 schema 类型原样保留：这里不做猜测，工具自己会按契约处理。
    args[field] = value
  }

  if (sawDateField) finalizeDateArguments(args, fixes, dateState)
  const unknownFields = preservedUnknownFields(source, properties)

  if (errors.length > 0) {
    return { ok: false, args, errors, fixes, preservedUnknownFields: unknownFields }
  }
  return { ok: true, args, fixes, preservedUnknownFields: unknownFields }
}

function catalogFrom(values: readonly string[] | undefined): ArgumentEntity[] {
  if (!values) return []
  return values
    .filter(value => typeof value === 'string' && value.trim() !== '')
    .map(value => ({ username: value.trim(), name: value.trim() }))
}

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
export function repairToolArguments(
  name: string,
  raw: unknown,
  opts: RepairToolArgumentsOptions = {},
): ToolArgumentRepair {
  const tool = findTool(allTools, name)
  if (!tool) {
    return {
      ok: false,
      args: {},
      repairs: [],
      error: `没有这个工具：${name}`,
    }
  }

  const properties = isRecord(tool.parameters['properties'])
    ? tool.parameters['properties']
    : {}
  const forcedUsername = opts.forcedScope?.username?.trim() ?? ''
  let source = raw
  const preRepairs: string[] = []
  if (
    forcedUsername !== ''
    && Object.prototype.hasOwnProperty.call(properties, 'username')
  ) {
    const base = raw === null || raw === undefined
      ? {}
      : isPlainRecord(raw)
        ? raw
        : undefined
    if (!base) {
      return {
        ok: false,
        args: {},
        repairs: [],
        error: '工具参数必须是一个对象',
        field: '$',
      }
    }
    const previous = base['username']
    source = { ...base, username: forcedUsername }
    if (previous !== forcedUsername) {
      preRepairs.push(
        previous === undefined || previous === null || previous === ''
          ? `username: 已应用强制会话范围 ${forcedUsername}`
          : `username: 「${String(previous)}」已覆盖为强制会话 ${forcedUsername}`,
      )
    }
  }

  const sessionCatalog = opts.knownSessionCatalog && opts.knownSessionCatalog.length > 0
    ? [...opts.knownSessionCatalog]
    : catalogFrom(opts.knownSessions)
  const contactCatalog = catalogFrom(opts.knownContacts)
  const context: ArgumentNormalizationContext = {
    decryptedDir: '',
    ...(opts.now ? { now: opts.now } : {}),
    ...(forcedUsername === '' ? {} : { scope: { username: forcedUsername } }),
    ...(sessionCatalog.length > 0 ? { sessionCatalog } : {}),
    ...(contactCatalog.length > 0 ? { contactCatalog } : {}),
  }
  const normalized = normalizeToolArguments(
    { name: tool.name, parameters: tool.parameters },
    source,
    context,
    opts.now ? { now: opts.now } : {},
  )
  const repairs = [...preRepairs, ...normalized.fixes.map(fix => fix.message)]
  if (normalized.ok) {
    return { ok: true, args: normalized.args, repairs }
  }
  const first = normalized.errors[0]
  return {
    ok: false,
    args: normalized.args,
    repairs,
    ...(first ? { error: first.message, field: first.field } : { error: '参数校验失败' }),
  }
}

