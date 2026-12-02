/**
 * 规则表与小工具（原 `arguments.ts` 第 292–472 行）。
 * 
 * `TOOL_NUMERIC_POLICIES` / `TOOL_ENUM_ALIASES` 是**数据**，改它们不用动逻辑；
 * 下面几个 `lookup*` / `*For` 是读这两张表的唯一入口。`trimString` / `normalizeStringArray`
 * 这类字符串整形也放这里 —— 它们被字段规则与入口两头共用。
 * 
 * @module answer-runtime/arguments-tables
 */
import { allTools } from '../tools/registry.ts'
import { findTool } from '../tools/types.ts'
import type { ToolContext } from '../tools/types.ts'
import type {
  ArgumentEntity,
  ArgumentEntityKind,
  ArgumentEntityResolution,
  ArgumentNormalizationContext,
  ArgumentFix,
  ArgumentValidationIssue,
  EntityLookup,
  FieldNormalizationContext,
  JsonSchema,
  NormalizeToolArgumentsOptions,
  NumericArgumentPolicy,
} from './arguments-types.ts'

export const DATE_FIELDS = new Set(['from', 'to'])
export const ARRAY_STRING_MAX = 6

/**
 * 已知工具的数值策略。
 *
 * schema 里目前只写了文字描述，没有 `minimum` / `maximum`，所以把范围放在这里，
 * 避免「模型填 1000 条」直接把上下文撑爆。
 */
export const TOOL_NUMERIC_POLICIES: Readonly<Record<string, Readonly<Record<string, NumericArgumentPolicy>>>> = {
  search_messages: { limit: { min: 1, max: 60, integer: true } },
  get_session_messages: { limit: { min: 1, max: 200, integer: true } },
  get_message_context: {
    spanMinutes: { min: 1, max: 120, integer: true },
    maxMessages: { min: 1, max: 60, integer: true },
  },
  list_sessions: { limit: { min: 1, max: 100, integer: true } },
  search_contacts: { limit: { min: 1, max: 100, integer: true } },
  search_moments: { limit: { min: 1, max: 12, integer: true } },
  search_favorites: { limit: { min: 1, max: 12, integer: true } },
  search_files: { limit: { min: 1, max: 12, integer: true } },
  search_records: { limit: { min: 1, max: 12, integer: true } },
  search_kb: { limit: { min: 1, max: 60, integer: true } },
  search_semantic: { limit: { min: 1, max: 60, integer: true } },
  search_hybrid: { limit: { min: 1, max: 60, integer: true } },
}

export const TOOL_ENUM_ALIASES: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>> = {
  get_session_messages: {
    order: {
      '最新': 'desc',
      '最新优先': 'desc',
      '最近': 'desc',
      '倒序': 'desc',
      '时间倒序': 'desc',
      'descending': 'desc',
      'newest': 'desc',
      '最早': 'asc',
      '正序': 'asc',
      '时间正序': 'asc',
      'ascending': 'asc',
      'oldest': 'asc',
    },
  },
  list_sessions: {
    orderBy: {
      '消息数': 'count',
      '按消息数': 'count',
      '数量': 'count',
      '数量最多': 'count',
      '最多': 'count',
      'msgcount': 'count',
      'bycount': 'count',
      '最近': 'recent',
      '最近活跃': 'recent',
      '时间': 'recent',
      '最新': 'recent',
      'recently': 'recent',
      'latest': 'recent',
    },
    kind: {
      '全部': 'all',
      '所有': 'all',
      '全部会话': 'all',
      '群聊': 'group',
      '群': 'group',
      '群组': 'group',
      'groups': 'group',
      'groupchat': 'group',
      '单聊': 'single',
      '私聊': 'single',
      '私信': 'single',
      '好友': 'single',
      'singlechat': 'single',
      'private': 'single',
    },
  },
  aggregate_messages: {
    dimension: {
      '关键词': 'keyword',
      '关键字': 'keyword',
      '按关键词': 'keyword',
      '按关键字': 'keyword',
      '条数': 'keyword',
      '数量': 'keyword',
      '会话': 'session',
      '按会话': 'session',
      '群': 'session',
      '排名': 'session',
      '排行': 'session',
      '日期': 'day',
      '按天': 'day',
      '按日': 'day',
      '天': 'day',
      '去重': 'distinct',
      '去重人数': 'distinct',
      '人数': 'distinct',
      '多少人': 'distinct',
    },
  },
}



export function normalizeEnumKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_-]+/g, '')
}

export function enumAliasesFor(
  toolName: string,
  field: string,
  options: NormalizeToolArgumentsOptions,
): Readonly<Record<string, string>> {
  const base = TOOL_ENUM_ALIASES[toolName]?.[field] ?? {}
  const override = options.enumAliases?.[field] ?? {}
  return { ...base, ...override }
}

export function numericPolicyFor(
  toolName: string,
  field: string,
  schema: JsonSchema,
  options: NormalizeToolArgumentsOptions,
): NumericArgumentPolicy {
  const base = TOOL_NUMERIC_POLICIES[toolName]?.[field] ?? {}
  const override = options.numeric?.[field] ?? {}
  const minimum = typeof schema['minimum'] === 'number' ? schema['minimum'] : undefined
  const maximum = typeof schema['maximum'] === 'number' ? schema['maximum'] : undefined
  return {
    ...base,
    ...(minimum === undefined ? {} : { min: minimum }),
    ...(maximum === undefined ? {} : { max: maximum }),
    ...(schema['type'] === 'integer' ? { integer: true } : {}),
    ...override,
  }
}

export function defaultEntityKind(toolName: string, field: string): ArgumentEntityKind | undefined {
  if (field !== 'username') return undefined
  return toolName === 'get_contact_detail' ? 'contact' : 'session'
}

export function lookupCatalog(
  value: string,
  catalog: readonly ArgumentEntity[],
): ArgumentEntityResolution {
  const exactUsername = catalog.find(item => item.username === value)
  if (exactUsername) return { status: 'resolved', entity: exactUsername }

  const lookup = value.toLowerCase()
  const candidates = catalog.filter((item) => {
    const names = [item.name ?? '', ...(item.aliases ?? [])]
    return names.some(name => name.trim().toLowerCase() === lookup)
  })
  const usernames = new Set(candidates.map(item => item.username))
  if (usernames.size === 1) {
    const entity = candidates[0]
    return entity ? { status: 'resolved', entity } : { status: 'not_found' }
  }
  if (usernames.size > 1) {
    return { status: 'ambiguous', candidates }
  }
  return { status: 'not_found' }
}

export function lookupEntity(
  value: string,
  kind: ArgumentEntityKind,
  context: ToolContext,
): EntityLookup {
  const extended = context as ArgumentNormalizationContext
  const catalog = kind === 'session' ? extended.sessionCatalog : extended.contactCatalog
  const resolver = extended.resolveArgumentEntity
  if ((!catalog || catalog.length === 0) && !resolver) return { configured: false }

  if (catalog && catalog.length > 0) {
    const fromCatalog = lookupCatalog(value, catalog)
    if (fromCatalog.status !== 'not_found') {
      return { configured: true, resolution: fromCatalog }
    }
  }
  if (resolver) {
    try {
      const resolved = resolver(value, kind, context)
      if (resolved) return { configured: true, resolution: resolved }
    } catch {
      return {
        configured: true,
        resolution: {
          status: 'not_found',
        },
      }
    }
  }
  return { configured: true, resolution: { status: 'not_found' } }
}

export function looksLikeUsername(value: string): boolean {
  return /^(?:wxid_[A-Za-z0-9_-]+|gh_[A-Za-z0-9_-]+|[A-Za-z0-9._-]+@chatroom|[A-Za-z][A-Za-z0-9._-]{4,})$/.test(value)
}

export function trimString(
  field: string,
  value: string,
  fixes: ArgumentFix[],
): string {
  const trimmed = value.trim()
  if (trimmed !== value) {
    fixes.push({
      code: 'trimmed',
      field,
      message: `${field}: 已去除首尾空白`,
      from: value,
      to: trimmed,
    })
  }
  return trimmed
}

export function normalizeStringArray(
  field: string,
  value: unknown,
  maxItems: number,
  fixes: ArgumentFix[],
): string[] | undefined {
  let rows: unknown[] | undefined
  if (typeof value === 'string') {
    rows = value.split(/[,，、;；\s]+/)
    fixes.push({
      code: 'array_normalized',
      field,
      message: `${field}: 字符串已拆成关键词数组`,
      from: value,
    })
  } else if (Array.isArray(value)) {
    rows = value
  } else {
    return undefined
  }

  const out: string[] = []
  const seen = new Set<string>()
  let dropped = 0
  for (const row of rows) {
    if (typeof row !== 'string') {
      dropped += 1
      continue
    }
    const item = row.trim()
    if (item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  if (dropped > 0) {
    fixes.push({
      code: 'array_normalized',
      field,
      message: `${field}: 已忽略 ${dropped} 个非字符串项`,
      from: value,
    })
  }
  if (out.length > maxItems) {
    const clipped = out.slice(0, maxItems)
    fixes.push({
      code: 'array_normalized',
      field,
      message: `${field}: 数组已截断到 ${maxItems} 项`,
      from: value,
      to: clipped,
    })
    return clipped
  }
  return out
}
