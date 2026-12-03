import { describe, expect, it, vi } from 'vitest'
import type { MessageListRule } from '@deepseek-ai/dsh-wechat-data/types'
import { applyRuleBatch } from './message-list-rule-batch.ts'

function rule(id: number, extra: Partial<MessageListRule> = {}): MessageListRule {
  return {
    id,
    chatName: 'a呀',
    targetName: 'a呀',
    webhookUrl: 'http://127.0.0.1:57315/webhook/***',
    greetingText: '你好',
    note: '',
    enabled: true,
    appInstanceId: 'inst-old',
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

describe('规则批量修改', () => {
  it('只改启用状态时保留原来的地址和托管实例', async () => {
    const saveRule = vi.fn(async () => ({ ok: true }))
    const saveInstanceRule = vi.fn(async () => ({ ok: true }))
    const result = await applyRuleBatch([rule(1), rule(2, { enabled: false })], {
      address: { kind: 'keep' },
      enabled: 'off',
    }, { saveRule, saveInstanceRule })
    expect(result.failed).toBe(0)
    expect(saveInstanceRule).not.toHaveBeenCalled()
    expect(saveRule).toHaveBeenCalledTimes(2)
    expect(saveRule.mock.calls[0]?.[0]).toMatchObject({
      id: 1,
      webhookUrl: 'http://127.0.0.1:57315/webhook/***',
      appInstanceId: 'inst-old',
      enabled: false,
      keepManagedBy: true,
    })
  })

  it('改用托管应用时按实例保存，不把脱敏地址当真实地址提交', async () => {
    const saveRule = vi.fn(async () => ({ ok: true }))
    const saveInstanceRule = vi.fn(async () => ({ ok: true }))
    await applyRuleBatch([rule(7)], {
      address: { kind: 'instance', appInstanceId: 'inst-1' },
      enabled: 'keep',
    }, { saveRule, saveInstanceRule })
    expect(saveRule).not.toHaveBeenCalled()
    expect(saveInstanceRule).toHaveBeenCalledWith('inst-1', expect.objectContaining({
      id: 7,
      chatName: 'a呀',
      enabled: true,
    }))
    expect(saveInstanceRule.mock.calls[0]?.[1]).not.toHaveProperty('webhookUrl')
  })

  it('手填地址会解除原来的托管实例', async () => {
    const saveRule = vi.fn(async () => ({ ok: true }))
    await applyRuleBatch([rule(3)], {
      address: { kind: 'manual', webhookUrl: 'https://example.test/hook' },
      enabled: 'on',
    }, { saveRule, saveInstanceRule: vi.fn() })
    expect(saveRule.mock.calls[0]?.[0]).toMatchObject({
      webhookUrl: 'https://example.test/hook',
      appInstanceId: '',
      enabled: true,
    })
  })

  it('一项都没改时不写库', async () => {
    const saveRule = vi.fn(async () => ({ ok: true }))
    const result = await applyRuleBatch([rule(1)], {
      address: { kind: 'keep' },
      enabled: 'keep',
    }, { saveRule, saveInstanceRule: vi.fn() })
    expect(result.ok).toBe(0)
    expect(result.message).toContain('至少改一项')
    expect(saveRule).not.toHaveBeenCalled()
  })
})
