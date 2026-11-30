/**
 * 字段级归一规则（原 `arguments.ts` 第 473–1009 行）。
 * 
 * 每个 `normalize*Argument` 只负责一种 JSON Schema 类型；共同点是**先判再改**：
 * 判不出来就记一条 issue，绝不猜一个默认值塞进去（猜错就是静默查空）。
 * 
 * @module answer-runtime/arguments-fields
 */
import { normalizeDateInput, parseDateExpression } from './date-expression.ts'
import type { ToolContext } from '../tools/types.ts'
import type {
  ArgumentEntityKind,
  ArgumentIssueCode,
  ArgumentFix,
  ArgumentValidationIssue,
  NormalizeToolArgumentsOptions,
  NumericArgumentPolicy,
  DateState,
  EntityLookup,
  FieldNormalizationContext,
  JsonSchema,
} from './arguments-types.ts'
import {
  ARRAY_STRING_MAX,
  DATE_FIELDS,
  defaultEntityKind,
  enumAliasesFor,
  lookupCatalog,
  lookupEntity,
  looksLikeUsername,
  normalizeStringArray,
  normalizeEnumKey,
  numericPolicyFor,
  trimString,
} from './arguments-tables.ts'


export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}


function normalizeDateField(
  field: 'from' | 'to',
  value: string,
  now: Date,
  fixes: ArgumentFix[],
  errors: ArgumentValidationIssue[],
  state: DateState,
): void {
  const parsed = parseDateExpression(value, now)
  if (!parsed) {
    errors.push({
      code: 'invalid_date',
      field,
      message: `${field}: 无法识别日期「${value}」`,
      value,
      expected: '今天/昨天/本周/上周/上个月/YYYY-MM-DD/中文日期',
    })
    return
  }
  if (parsed.from !== value) {
    fixes.push({
      code: 'date_normalized',
      field,
      message: `${field}: 「${value}」→ ${parsed.from}${parsed.to !== parsed.from ? ` ~ ${parsed.to}` : ''}`,
      from: value,
      to: parsed.relative ? { from: parsed.from, to: parsed.to } : parsed.from,
    })
  }
  if (parsed.relative) {
    if (field === 'from') {
      state.from = parsed.from
      state.haveFrom = true
      if (parsed.startOnly) {
        state.to = parsed.to
      } else if (parsed.from === parsed.to) {
        // 「昨天」这类单日相对表达同时充当起止日，避免只传 from 后把时间窗无限放大。
        state.to = parsed.to
      } else if (parsed.from !== parsed.to) {
        state.fromExpandedTo = parsed.to
      }
    } else {
      state.to = parsed.to
      state.haveTo = true
      if (parsed.endOnly || parsed.from === '') {
        // 「截至本周」只给出结束日，起始日保持不限。
      } else if (parsed.from !== parsed.to) {
        state.toExpandedFrom = parsed.from
      }
    }
    if (parsed.from !== parsed.to) {
      fixes.push({
        code: 'date_range_expanded',
        field,
        message: `${field}: 相对日期「${value}」展开为 ${parsed.from} ~ ${parsed.to}`,
        from: value,
        to: { from: parsed.from, to: parsed.to },
      })
    }
    return
  }
  if (field === 'from') {
    state.from = parsed.from
    state.haveFrom = true
  } else {
    state.to = parsed.to
    state.haveTo = true
  }
}

export function addIssue(
  errors: ArgumentValidationIssue[],
  code: ArgumentIssueCode,
  field: string,
  message: string,
  value: unknown,
  expected?: string,
): void {
  errors.push({
    code,
    field,
    message,
    ...(value === undefined ? {} : { value }),
    ...(expected === undefined ? {} : { expected }),
  })
}

/** 校验根参数形状，并把 null/undefined 归一为空对象。 */
export function argumentSource(
  rawArgs: unknown,
  fixes: ArgumentFix[],
  errors: ArgumentValidationIssue[],
): Record<string, unknown> | undefined {
  if (rawArgs !== null && rawArgs !== undefined && !isPlainRecord(rawArgs)) {
    addIssue(
      errors,
      'invalid_arguments_root',
      '$',
      '工具参数必须是一个对象',
      rawArgs,
      'object',
    )
    return undefined
  }
  if (rawArgs === null || rawArgs === undefined) {
    fixes.push({
      code: 'arguments_coerced',
      field: '$',
      message: '未提供参数，已按空对象处理',
      from: rawArgs,
      to: {},
    })
  }
  return rawArgs ?? {}
}

/** 处理未提供、undefined 或 null 的声明字段。 */
export function normalizeMissingArgument(input: FieldNormalizationContext): void {
  const { args, field, schema, value, required, fixes, errors } = input
  delete args[field]
  if (required) {
    addIssue(
      errors,
      'missing_required',
      field,
      `缺少必填参数 ${field}`,
      value,
      String(schema['type'] ?? 'value'),
    )
  } else if (value === null) {
    fixes.push({
      code: 'null_omitted',
      field,
      message: `${field}: null 已按未提供处理`,
      from: null,
    })
  }
}

/** 返回 true 表示该字段是枚举，已由本函数处理。 */
export function normalizeEnumArgument(input: FieldNormalizationContext): boolean {
  const { args, field, schema, value, toolName, options, fixes, errors } = input
  const enumValues = Array.isArray(schema['enum'])
    ? schema['enum'].filter((x): x is string => typeof x === 'string')
    : []
  if (enumValues.length === 0) return false

  if (typeof value !== 'string') {
    delete args[field]
    addIssue(
      errors,
      'invalid_type',
      field,
      `${field}: 枚举参数必须是字符串`,
      value,
      enumValues.join(' | '),
    )
    return true
  }
  const cleaned = trimString(field, value, fixes)
  const key = normalizeEnumKey(cleaned)
  const canonical = enumValues.find(item => normalizeEnumKey(item) === key)
  const aliases = enumAliasesFor(toolName, field, options)
  const alias = Object.entries(aliases).find(([from]) => normalizeEnumKey(from) === key)?.[1]
  const target = canonical ?? (alias && enumValues.includes(alias) ? alias : undefined)
  if (!target) {
    delete args[field]
    addIssue(
      errors,
      'invalid_enum',
      field,
      `${field}: 不支持「${cleaned}」`,
      value,
      enumValues.join(' | '),
    )
    return true
  }
  if (target !== cleaned) {
    fixes.push({
      code: 'enum_alias',
      field,
      message: `${field}: 「${cleaned}」→ ${target}`,
      from: value,
      to: target,
    })
  }
  args[field] = target
  return true
}

/** 返回 true 表示该字段是数字或整数，已由本函数处理。 */
export function normalizeNumericArgument(input: FieldNormalizationContext): boolean {
  const { args, field, schema, value, toolName, options, fixes, errors } = input
  const schemaType = schema['type']
  if (schemaType !== 'number' && schemaType !== 'integer') return false

  if (typeof value !== 'number' && typeof value !== 'string') {
    delete args[field]
    addIssue(
      errors,
      'invalid_type',
      field,
      `${field}: 必须是数字`,
      value,
      'number',
    )
    return true
  }
  const text = typeof value === 'string' ? value.trim() : ''
  const parsed = typeof value === 'number' ? value : (text === '' ? Number.NaN : Number(text))
  if (!Number.isFinite(parsed)) {
    delete args[field]
    addIssue(
      errors,
      'invalid_type',
      field,
      `${field}: 不是有效数字`,
      value,
      'number',
    )
    return true
  }
  if (typeof value === 'string') {
    fixes.push({
      code: 'number_coerced',
      field,
      message: `${field}: 数字字符串「${value}」→ ${parsed}`,
      from: value,
      to: parsed,
    })
  }
  const policy = numericPolicyFor(toolName, field, schema, options)
  let next = parsed
  if (policy.integer === true && !Number.isInteger(next)) {
    const truncated = Math.trunc(next)
    fixes.push({
      code: 'integer_truncated',
      field,
      message: `${field}: 小数 ${next} 已取整为 ${truncated}`,
      from: next,
      to: truncated,
    })
    next = truncated
  }
  const min = policy.min
  const max = policy.max
  if (min !== undefined && next < min) {
    fixes.push({
      code: 'range_clamped',
      field,
      message: `${field}: ${next} 小于下限，已钳制为 ${min}`,
      from: next,
      to: min,
    })
    next = min
  }
  if (max !== undefined && next > max) {
    fixes.push({
      code: 'range_clamped',
      field,
      message: `${field}: ${next} 超过上限，已钳制为 ${max}`,
      from: next,
      to: max,
    })
    next = max
  }
  args[field] = next
  return true
}

/** 返回 true 表示该字段是数组，已由本函数处理。 */
export function normalizeArrayArgument(input: FieldNormalizationContext): boolean {
  const { args, field, schema, value, required, fixes, errors } = input
  if (schema['type'] !== 'array') return false

  const maxItems = typeof schema['maxItems'] === 'number'
    ? Math.max(1, Math.trunc(schema['maxItems']))
    : ARRAY_STRING_MAX
  const normalized = normalizeStringArray(field, value, maxItems, fixes)
  if (!normalized) {
    delete args[field]
    addIssue(
      errors,
      'invalid_type',
      field,
      `${field}: 必须是字符串数组`,
      value,
      'string[]',
    )
    return true
  }
  if (normalized.length === 0) {
    delete args[field]
    if (required) {
      addIssue(
        errors,
        'missing_required',
        field,
        `缺少必填参数 ${field}`,
        value,
        'string[]',
      )
    }
    return true
  }
  args[field] = normalized
  return true
}

function resolveEntityArgument(
  field: string,
  value: string,
  kind: ArgumentEntityKind,
  context: ToolContext,
  fixes: ArgumentFix[],
  errors: ArgumentValidationIssue[],
): string | undefined {
  // 模型常把显示名连同引号一起填进 username（例如「z_卖酒」）。
  // 先剥掉包裹引号再查目录；只在整串被一对引号包裹时处理，避免误伤正文。
  const unquoted = value.length >= 2
    && /^[“"「『']/.test(value)
    && /[”"」』']$/.test(value)
    ? value.slice(1, -1).trim()
    : value
  const lookupValue = unquoted === '' ? value : unquoted
  if (lookupValue !== value) {
    fixes.push({
      code: 'trimmed',
      field,
      message: `${field}: 已去除包裹引号`,
      from: value,
      to: lookupValue,
    })
  }
  const lookup = lookupEntity(lookupValue, kind, context)
  if (!lookup.configured || !lookup.resolution) return lookupValue

  if (lookup.resolution.status === 'ambiguous') {
    const names = lookup.resolution.candidates.map(item => item.name || item.username)
    addIssue(
      errors,
      'ambiguous_entity',
      field,
      `${field}: 「${value}」匹配到多个${kind === 'session' ? '会话' : '联系人'}${names.length > 0 ? `：${names.join('、')}` : ''}`,
      value,
      '更完整的 username',
    )
    return undefined
  }
  if (lookup.resolution.status === 'resolved') {
    const next = lookup.resolution.entity.username
    if (next !== lookupValue) {
      fixes.push({
        code: 'entity_resolved',
        field,
        message: `${field}: ${kind === 'session' ? '会话' : '联系人'}名「${lookupValue}」→ ${next}`,
        from: lookupValue,
        to: next,
      })
    }
    return next
  }
  if (!looksLikeUsername(lookupValue)) {
    addIssue(
      errors,
      'unresolved_entity',
      field,
      `${field}: 找不到${kind === 'session' ? '会话' : '联系人'}「${lookupValue}」`,
      lookupValue,
      'username 或可解析的显示名',
    )
    return undefined
  }
  return lookupValue
}

/** 返回 true 表示命中了日期字段，调用方需要执行日期范围收尾。 */
export function normalizeStringArgument(input: FieldNormalizationContext): boolean {
  const {
    args,
    field,
    value,
    required,
    toolName,
    context,
    now,
    fixes,
    errors,
    entityFields,
    dateState,
  } = input
  if (typeof value !== 'string') {
    delete args[field]
    addIssue(
      errors,
      'invalid_type',
      field,
      `${field}: 必须是字符串`,
      value,
      'string',
    )
    return false
  }
  const cleaned = trimString(field, value, fixes)
  if (cleaned === '') {
    delete args[field]
    if (required) {
      addIssue(
        errors,
        'missing_required',
        field,
        `缺少必填参数 ${field}`,
        value,
        'string',
      )
    }
    return false
  }
  if (DATE_FIELDS.has(field)) {
    normalizeDateField(field as 'from' | 'to', cleaned, now, fixes, errors, dateState)
    return true
  }
  if (toolName === 'get_message_context' && field === 'key') {
    const keyMatch = /^(.+):(\d+)$/.exec(cleaned)
    if (!keyMatch) {
      delete args[field]
      addIssue(
        errors,
        'invalid_format',
        field,
        'key: 形状应为 username:local_id',
        value,
        'username:local_id',
      )
      return false
    }
  }

  const kind = entityFields[field] ?? defaultEntityKind(toolName, field)
  if (kind) {
    const next = resolveEntityArgument(field, cleaned, kind, context, fixes, errors)
    if (next === undefined) {
      delete args[field]
      return false
    }
    args[field] = next
    return false
  }
  args[field] = cleaned
  return false
}

/** 返回 true 表示该字段是布尔值，已由本函数处理。 */
export function normalizeBooleanArgument(input: FieldNormalizationContext): boolean {
  const { args, field, schema, value, errors } = input
  if (schema['type'] !== 'boolean') return false
  if (typeof value !== 'boolean') {
    delete args[field]
    addIssue(
      errors,
      'invalid_type',
      field,
      `${field}: 必须是布尔值`,
      value,
      'boolean',
    )
    return true
  }
  args[field] = value
  return true
}

export function finalizeDateArguments(
  args: Record<string, unknown>,
  fixes: ArgumentFix[],
  dateState: DateState,
): void {
  const hasFrom = Boolean(dateState.from)
  const hasTo = Boolean(dateState.to)
  if (hasFrom && !hasTo && dateState.fromExpandedTo) {
    dateState.to = dateState.fromExpandedTo
    fixes.push({
      code: 'date_range_expanded',
      field: 'to',
      message: `to: 未提供，按相对日期范围补齐为 ${dateState.to}`,
      to: dateState.to,
    })
  }
  if (hasTo && !hasFrom && dateState.toExpandedFrom) {
    dateState.from = dateState.toExpandedFrom
    fixes.push({
      code: 'date_range_expanded',
      field: 'from',
      message: `from: 未提供，按相对日期范围补齐为 ${dateState.from}`,
      to: dateState.from,
    })
  }
  if (dateState.from && dateState.to && dateState.from > dateState.to) {
    const from = dateState.from
    const to = dateState.to
    dateState.from = to
    dateState.to = from
    fixes.push({
      code: 'date_swapped',
      field: 'from/to',
      message: `日期范围起止颠倒，已交换为 ${to} ~ ${from}`,
      from: { from, to },
      to: { from: to, to: from },
    })
  }
  if (dateState.from) args['from'] = dateState.from
  else delete args['from']
  if (dateState.to) args['to'] = dateState.to
  else delete args['to']
}

export function preservedUnknownFields(
  source: Record<string, unknown>,
  properties: Record<string, unknown>,
): string[] {
  return Object.keys(source)
    .filter(field => !Object.prototype.hasOwnProperty.call(properties, field))
    .sort()
}
