/**
 * 工具参数的修复与范围锁定（原 `tool-loop.ts` 第 481–617 行）。
 *
 * 顺序不可换：先 `repairToolArguments` 把形状救回来，再套强制范围（它会**覆盖**模型给的
 * username），最后补运行时默认值。任何一步提前，都会让「服务端锁定的范围」被模型的输入顶掉。
 *
 * @module answer-runtime/tool-loop-args
 */
import { normalizeToolArguments, repairToolArguments, type ToolArgumentRepair } from './arguments.ts'
import { withForcedScope } from './forced-scope.ts'
import { enforceProfileScope } from '../tools/profiles.ts'
import { allTools } from '../tools/registry.ts'
import { findTool } from '../tools/types.ts'
import type { ToolLoopInput } from './types.ts'
import { isRecord } from './tool-loop-util.ts'


export function repairArguments(
  name: string,
  raw: unknown,
  loop: ToolLoopInput,
): ToolArgumentRepair {
  const registered = findTool(allTools, name)
  if (registered) {
    const seeded = withForcedScope(
      name,
      registered.parameters,
      raw,
      forcedScopeOf(loop).forcedScope?.username,
    )
    const repaired = repairToolArguments(name, seeded, {
      ...(loop.now ? { now: loop.now } : {}),
      ...(loop.knownSessions ? { knownSessions: loop.knownSessions } : {}),
      ...(loop.knownSessionCatalog ? { knownSessionCatalog: loop.knownSessionCatalog } : {}),
      ...(loop.knownContacts ?? loop.toolContext.knownEntities
        ? { knownContacts: loop.knownContacts ?? loop.toolContext.knownEntities }
        : {}),
      ...forcedScopeForArguments(seeded, loop),
    })
    return repaired.ok
      ? {
        ...repaired,
        args: withRuntimeArgumentDefaults(name, repaired.args, loop),
      }
      : repaired
  }
  const tool = findTool(loop.profileTools, name)
  if (!tool) {
    return { ok: false, args: {}, repairs: [], error: `没有这个工具：${name}` }
  }
  const normalized = normalizeToolArguments(
    { name: tool.name, parameters: tool.parameters },
    withForcedScope(name, tool.parameters, raw, forcedScopeOf(loop).forcedScope?.username),
    {
      decryptedDir: loop.toolContext.decryptedDir,
      ...(loop.now ? { now: loop.now } : {}),
      ...(loop.toolContext.scope ? { scope: loop.toolContext.scope } : {}),
    },
    {
      ...(loop.now ? { now: loop.now } : {}),
    },
  )
  const forced = forcedScopeForArguments(raw, loop).forcedScope?.username
  const repairs = [
    ...(forced === undefined ? [] : [
      `username: 已应用强制会话范围 ${forced}`,
    ]),
    ...normalized.fixes.map(fix => fix.message),
  ]
  if (normalized.ok) {
    return {
      ok: true,
      args: withRuntimeArgumentDefaults(name, normalized.args, loop),
      repairs,
    }
  }
  const first = normalized.errors[0]
  return {
    ok: false,
    args: normalized.args,
    repairs,
    ...(first ? { error: first.message, field: first.field } : { error: '参数校验失败' }),
  }
}

/**
 * 只在模型没给 username 时注入锁定会话。
 *
 * 显式填写了**别的**会话时必须保留原值，让执行守卫返回 `scope_violation`；
 * 静默改成当前会话会让用户以为查了目标会话，实际上查的是另一个。
 */
export function forcedScopeForArguments(
  raw: unknown,
  loop: ToolLoopInput,
): { forcedScope?: { username?: string } } {
  const forced = forcedScopeOf(loop)
  const username = forced.forcedScope?.username
  if (username === undefined) return {}
  if (isRecord(raw) && raw['username'] !== undefined && raw['username'] !== null && raw['username'] !== '') {
    return String(raw['username']).trim() === username ? forced : {}
  }
  return forced
}

/**
 * 会话内问答的锁定范围要在 schema 必填校验之前注入。
 *
 * 否则模型漏填 `get_session_messages.username` 时会先报「缺少必填参数」，
 * 根本走不到 `enforceProfileScope` 的自动补齐逻辑。
 */
export function forcedScopeOf(loop: ToolLoopInput): { forcedScope?: { username?: string } } {
  const username = loop.toolContext.scope?.username?.trim()
  return username ? { forcedScope: { username } } : {}
}

/**
 * 缓存键使用「范围归一后」的参数。
 *
 * 固定会话与固定日期都必须先收敛再算键：模型围绕同一个锁定范围写出不同
 * 日期参数时，实际执行的是同一次查询，不能因为原始参数不同而重复跑工具。
 * 真正的越权参数不会被这里静默改写；`enforceProfileScope` 失败时保留原参数，
 * 继续交给执行守卫返回明确错误。
 */
export function scopeNormalizedArgs(
  name: string,
  args: Record<string, unknown>,
  loop: ToolLoopInput,
): Record<string, unknown> {
  const decision = enforceProfileScope(loop.profile, name, args, loop.toolContext)
  if (!decision.ok) return args
  return withRuntimeArgumentDefaults(name, decision.args, loop)
}

/** 把问题里的确定性排序语义落到工具参数，不依赖模型是否记得传 order。 */
export function withRuntimeArgumentDefaults(
  name: string,
  args: Record<string, unknown>,
  loop: ToolLoopInput,
): Record<string, unknown> {
  const next = { ...args }
  /*
   * 统计工具需要原问题才能识别方向词（收到/付出）与「哪个群最多」这类自动维度。
   * schema 里虽然声明了 `question`，但模型经常不填；运行时在这里统一注入，
   * 保证「收到多少笔转账」不会退化成「包含转账的全部条数」。
   */
  if (name === 'aggregate_messages') {
    const supplied = typeof next['question'] === 'string' ? next['question'].trim() : ''
    if (supplied === '' && loop.question.trim() !== '') next['question'] = loop.question.trim()
  }
  if (name === 'get_session_messages' && loop.recency === true && next['order'] === undefined) {
    next['order'] = 'desc'
  }
  return next
}
