/** 规则批量修改的弹窗状态。保存逻辑在 `message-list-rule-batch.ts`。 */
import { useState } from 'react'
import type { MessageListRule } from '@deepseek-ai/dsh-wechat-data/types'
import { apiSaveMessageListRule } from '../api.ts'
import { apiAppsSaveRule } from '../api-apps.ts'
import { applyRuleBatch, type RuleBatchPatch } from './message-list-rule-batch.ts'
import type { Notice } from './message-list-view.ts'

export function useMessageListRuleBatch(input: {
  refreshRules: () => Promise<void>
  refreshRecords: (options?: { silent?: boolean }) => Promise<void>
  setNotice: (notice: Notice) => void
}) {
  const [rules, setRules] = useState<MessageListRule[] | null>(null)
  const [saving, setSaving] = useState(false)

  const submit = async (patch: RuleBatchPatch): Promise<void> => {
    if (rules === null || rules.length === 0) return
    setSaving(true)
    try {
      const result = await applyRuleBatch(rules, patch, {
        saveRule: apiSaveMessageListRule,
        saveInstanceRule: (instanceId, rule) => apiAppsSaveRule(instanceId, rule),
      })
      input.setNotice({ kind: result.failed === 0 ? 'ok' : 'err', text: result.message })
      if (result.ok > 0) {
        setRules(null)
        void input.refreshRules()
        void input.refreshRecords({ silent: true })
      }
    } catch (e) {
      input.setNotice({ kind: 'err', text: '批量修改失败：' + (e as Error).message })
    } finally {
      setSaving(false)
    }
  }

  return {
    rules,
    saving,
    open: (next: MessageListRule[]) => { setRules(next) },
    close: () => { if (!saving) setRules(null) },
    submit,
  }
}
