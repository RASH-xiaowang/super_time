/**
 * 规则批量修改：同一份地址、托管应用或启用状态写到多条规则上。
 * 会话名和触发对象保持原样，避免批量把匹配范围改乱。
 */
import type { MessageListRule, MessageListRuleInput } from '@deepseek-ai/dsh-wechat-data/types'

export type RuleBatchAddress =
  | { kind: 'keep' }
  | { kind: 'manual'; webhookUrl: string }
  | { kind: 'instance'; appInstanceId: string }

export type RuleBatchEnabled = 'keep' | 'on' | 'off'

export interface RuleBatchPatch {
  address: RuleBatchAddress
  enabled: RuleBatchEnabled
}

export interface RuleBatchResult {
  ok: number
  failed: number
  message: string
}

interface SaveResult {
  ok: boolean
  error?: string
}

/** 还没改任何一项时不提交，避免把选中的规则原样重写一遍。 */
export function ruleBatchError(patch: RuleBatchPatch): string {
  if (patch.address.kind === 'keep' && patch.enabled === 'keep') return '请至少改一项：地址、托管应用或启用状态'
  if (patch.address.kind === 'manual' && !/^https?:\/\/\S+$/i.test(patch.address.webhookUrl.trim())) {
    return 'Webhook 地址必须是 http 或 https'
  }
  if (patch.address.kind === 'instance' && patch.address.appInstanceId.trim() === '') return '请选择一个托管应用'
  return ''
}

function enabledOf(rule: MessageListRule, patch: RuleBatchPatch): boolean {
  if (patch.enabled === 'on') return true
  if (patch.enabled === 'off') return false
  return rule.enabled
}

export async function applyRuleBatch(
  rules: readonly MessageListRule[],
  patch: RuleBatchPatch,
  deps: {
    saveRule: (input: MessageListRuleInput) => Promise<SaveResult>
    saveInstanceRule: (instanceId: string, rule: Record<string, unknown>) => Promise<SaveResult>
  },
): Promise<RuleBatchResult> {
  const error = ruleBatchError(patch)
  if (error !== '') return { ok: 0, failed: rules.length, message: error }
  let ok = 0
  let failed = 0
  let firstError = ''
  for (const rule of rules) {
    const enabled = enabledOf(rule, patch)
    const shared = {
      id: rule.id,
      chatName: rule.chatName,
      targetName: rule.targetName,
      greetingText: rule.greetingText,
      note: rule.note,
      enabled,
    }
    const result = patch.address.kind === 'instance'
      ? await deps.saveInstanceRule(patch.address.appInstanceId, shared)
      : await deps.saveRule(patch.address.kind === 'manual'
        ? { ...shared, webhookUrl: patch.address.webhookUrl.trim(), appInstanceId: '' }
        : {
            ...shared,
            webhookUrl: rule.webhookUrl,
            appInstanceId: rule.appInstanceId,
            keepManagedBy: true,
          })
    if (result.ok) ok += 1
    else {
      failed += 1
      if (firstError === '') firstError = result.error ?? '规则更新失败'
    }
  }
  const message = failed === 0
    ? '已更新 ' + String(ok) + ' 条规则'
    : '更新了 ' + String(ok) + ' 条，' + String(failed) + ' 条失败：' + firstError
  return { ok, failed, message }
}
