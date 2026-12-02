/**
 * 工具 schema 的整形（原 `tool-loop.ts` 第 76–172 行）。
 *
 * @module answer-runtime/tool-loop-schemas
 */
import type { ContentBlock, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  filterToolsForProfile,
  filterToolsForScope,
  getAnswerProfile,
  type AnswerProfile,
} from '../tools/profiles.ts'
import { allTools } from '../tools/registry.ts'
import { findTool } from '../tools/types.ts'
import { toToolSchemas } from '../tools/types.ts'
import type { ToolLoopInput } from './types.ts'

export function buildToolLoopSchemas(
  input: Pick<ToolLoopInput, 'profile' | 'profileTools' | 'tools' | 'toolContext'>,
): ToolSchema[] {
  const profile = getAnswerProfile(
    typeof input.profile === 'string' ? input.profile : input.profile.id,
  )
  const allowed = new Set<string>(
    filterToolsForScope(profile, input.profileTools, input.toolContext).map(t => String(t.name)),
  )
  const schemas = input.tools ?? toToolSchemas(input.profileTools)
  const lockedUsername = input.toolContext.scope?.username?.trim() ?? ''
  return schemas
    .filter(schema => allowed.has(schema.name))
    .map(schema => schemaForProfile(
      schemaWithLockedUsername(schema, lockedUsername),
      profile,
    ))
}

/**
 * 按 profile 的允许模式收窄 schema。
 *
 * 会话内问答只允许 `mode=messages`，但 schema 仍暴露 auto/kb：模型一旦显式
 * 选 kb，就会在执行守卫被判 scope_violation，整轮证据被 blocked。让模型根本
 * 看不到越界选项，比事后报错更可靠。
 */
/** 与 `tool-loop.ts` 同名同义：schema 整形不该反过来依赖主循环。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function schemaForProfile(schema: ToolSchema, profile: AnswerProfile): ToolSchema {
  if (schema.name !== 'search_hybrid' || profile.hybridModes === undefined
    || profile.hybridModes.length === 0) {
    return schema
  }
  const properties = isRecord(schema.parameters['properties'])
    ? schema.parameters['properties']
    : undefined
  const mode = properties && isRecord(properties['mode']) ? properties['mode'] : undefined
  if (!properties || !mode) return schema
  return {
    ...schema,
    parameters: {
      ...schema.parameters,
      properties: {
        ...properties,
        mode: {
          ...mode,
          enum: [...profile.hybridModes],
          ...(profile.hybridModes.length === 1 ? { default: profile.hybridModes[0] } : {}),
        },
      },
    },
  }
}

/**
 * 会话已锁定时，模型不需要先查联系人再拿到 username。
 *
 * 执行守卫会注入锁定会话，因此把 schema 里的 username 从 required 移除；
 * 否则模型看到必填项后容易先调用 search_contacts/list_sessions，白白多一轮。
 */
export function schemaWithLockedUsername(schema: ToolSchema, lockedUsername: string): ToolSchema {
  if (lockedUsername === '') return schema
  const properties = isRecord(schema.parameters['properties'])
    ? schema.parameters['properties']
    : undefined
  if (!properties || !Object.prototype.hasOwnProperty.call(properties, 'username')) return schema
  const required = Array.isArray(schema.parameters['required'])
    ? schema.parameters['required'].filter(
      (field): field is string => typeof field === 'string' && field !== 'username',
    )
    : []
  const usernameSchema = isRecord(properties['username']) ? properties['username'] : {}
  return {
    ...schema,
    parameters: {
      ...schema.parameters,
      properties: {
        ...properties,
        username: {
          ...usernameSchema,
          description: '会话标识；当前已锁定会话，可不填，由服务端自动注入',
        },
      },
      required,
    },
  }
}

export function replayBlocks(blocks: readonly ContentBlock[]): ContentBlock[] {
  return blocks.filter(
    (block): block is Extract<ContentBlock, { type: 'text' | 'tool-call' }> =>
      block.type === 'text' || block.type === 'tool-call',
  )
}

export function toolCallsOf(blocks: readonly ContentBlock[]): ToolCallBlock[] {
  return blocks.filter((block): block is ToolCallBlock => block.type === 'tool-call')
}

