// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupAiReplyMemberRules } from './chat-ai-reply-member-rules.tsx'
import {
  applyGroupMemberRulePlan,
  planGroupMemberRuleEnables,
  type MemberRuleRef,
} from './chat-ai-reply-member-rules.ts'

const groupInfo = vi.hoisted(() => vi.fn())
const listRules = vi.hoisted(() => vi.fn())
const saveRule = vi.hoisted(() => vi.fn())
const saveInstance = vi.hoisted(() => vi.fn())

vi.mock('../api-search.ts', () => ({ apiGetGroupInfo: groupInfo }))
vi.mock('../api-message-list.ts', () => ({
  apiListMessageListRules: listRules,
  apiSaveMessageListRule: saveRule,
}))
vi.mock('../api-apps.ts', () => ({ apiAppsSaveRule: saveInstance }))
vi.mock('../message-list-events.ts', () => ({ notifyMessageListUpdated: vi.fn() }))

const donor: MemberRuleRef = {
  id: 7,
  chatName: '项目群',
  targetName: '项目群',
  webhookUrl: 'https://example.test/webhook/token',
  greetingText: '你好',
  note: '默认',
  enabled: true,
  appInstanceId: '',
}

describe('群成员规则计划', () => {
  it('没有选择时不写规则', () => {
    expect(planGroupMemberRuleEnables({
      chatName: '项目群',
      people: [],
      rules: [],
      webhookText: '',
      instanceId: '',
    })).toEqual({ ok: false, error: '请先选择要开启规则的群成员' })
  })

  it('手填地址会为每个显示名准备一条新规则，同名只留一条', () => {
    const plan = planGroupMemberRuleEnables({
      chatName: '项目群',
      people: [
        { username: 'wxid_a', name: '张三' },
        { username: 'wxid_b', name: '李四' },
        { username: 'wxid_c', name: '张三' },
      ],
      rules: [],
      webhookText: ' https://example.test/webhook/abc ',
      instanceId: '',
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.actions.map((action) => action.name)).toEqual(['张三', '李四'])
    expect(plan.actions[0]).toMatchObject({
      kind: 'enable',
      address: { useInstance: false, webhookUrl: 'https://example.test/webhook/abc' },
    })
  })

  it('脱敏地址改用本群已有规则上的真实地址', () => {
    const plan = planGroupMemberRuleEnables({
      chatName: '项目群',
      people: [{ username: 'wxid_a', name: '张三' }],
      rules: [donor],
      webhookText: 'https://example.test/webhook/***',
      instanceId: '',
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.actions[0]).toMatchObject({
      kind: 'enable',
      address: { webhookUrl: 'https://example.test/webhook/token' },
    })
  })

  it('已启用的人不再改写，停用但有地址的人只重新启用', () => {
    const plan = planGroupMemberRuleEnables({
      chatName: '项目群',
      people: [
        { username: 'wxid_a', name: '张三' },
        { username: 'wxid_b', name: '李四' },
      ],
      rules: [
        { ...donor, id: 1, targetName: '张三', enabled: true },
        { ...donor, id: 2, targetName: '李四', enabled: false, webhookUrl: 'https://example.test/webhook/lisi', note: '手工' },
      ],
      webhookText: '',
      instanceId: '',
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.actions[0]).toMatchObject({ kind: 'ready', name: '张三', ruleId: 1 })
    expect(plan.actions[1]).toMatchObject({
      kind: 'enable',
      name: '李四',
      ruleId: 2,
      note: '手工',
      address: { webhookUrl: 'https://example.test/webhook/lisi' },
    })
  })

  it('没有可用地址时要求先保存 Webhook', () => {
    expect(planGroupMemberRuleEnables({
      chatName: '项目群',
      people: [{ username: 'wxid_a', name: '张三' }],
      rules: [],
      webhookText: '***',
      instanceId: '',
    })).toEqual({
      ok: false,
      error: '请先在下方保存当前会话的默认 Webhook，或选择一个托管应用',
    })
  })

  it('选了托管应用时用实例保存，不把脱敏地址写进规则', () => {
    const plan = planGroupMemberRuleEnables({
      chatName: '项目群',
      people: [{ username: 'wxid_a', name: '张三' }],
      rules: [],
      webhookText: 'https://127.0.0.1/webhook/***',
      instanceId: 'inst-1',
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.actions[0]).toMatchObject({
      kind: 'enable',
      address: { useInstance: true, instanceId: 'inst-1' },
    })
  })

  it('写入时跳过已就绪的人，并留下失败的人', async () => {
    const saveManual = vi.fn(async (input: { targetName: string }) => (
      input.targetName === '李四'
        ? { ok: false, error: '地址无效' }
        : { ok: true }
    ))
    const applied = await applyGroupMemberRulePlan('项目群', [
      { kind: 'ready', username: 'wxid_a', name: '张三', ruleId: 1 },
      {
        kind: 'enable',
        username: 'wxid_b',
        name: '李四',
        greetingText: '你好',
        note: '随群聊 AI 回复批量开启',
        address: { useInstance: false, instanceId: '', webhookUrl: 'https://example.test/webhook/abc', appInstanceId: '' },
      },
    ], {
      saveManual,
      saveInstance: vi.fn(),
    })
    expect(saveManual).toHaveBeenCalledTimes(1)
    expect(applied).toEqual({
      enabled: 0,
      already: 1,
      disabled: 0,
      failed: [{ name: '李四', error: '地址无效' }],
    })
  })
})

describe('群成员规则选择', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    groupInfo.mockReset().mockResolvedValue({
      group: {
        members: [
          { username: 'wxid_self', name: '我', isSelf: true },
          { username: 'wxid_a', name: '张三' },
          { username: 'wxid_b', name: '李四' },
          { username: 'wxid_c', name: '王国宁', enterpriseName: 'ST_Wechat', head: 'file:///avatar.png' },
        ],
      },
    })
    listRules.mockReset().mockResolvedValue({ items: [] })
    saveRule.mockReset().mockResolvedValue({ ok: true })
    saveInstance.mockReset()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => { root.unmount() })
    host.remove()
  })

  it('勾选成员后按本群已有地址开启，不包含自己', async () => {
    listRules.mockResolvedValue({ items: [donor] })
    await act(async () => {
      root.render(createElement(GroupAiReplyMemberRules, {
        chatUsername: 'room@chatroom',
        chatName: '项目群',
        webhookText: 'https://example.test/webhook/***',
        instanceId: '',
        disabled: false,
      }))
    })
    await act(async () => { await Promise.resolve() })
    expect(document.body.textContent).toContain('张三')
    expect(document.body.textContent).toContain('王国宁（企业：ST_Wechat）')
    expect(document.body.textContent).toContain('wxid_c')
    expect(document.querySelector('img[src="file:///avatar.png"]')).not.toBeNull()
    expect(document.body.textContent).not.toContain('wxid_self')

    const zhang = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('张三'))
    const all = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('全选当前'))
    expect(zhang).toBeInstanceOf(HTMLButtonElement)
    await act(async () => { zhang?.click() })
    await act(async () => { all?.click() })
    const open = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('开启规则'))
    await act(async () => { open?.click() })
    await act(async () => { await Promise.resolve() })
    expect(saveRule).toHaveBeenCalledTimes(4)
    const calls = saveRule.mock.calls.map((call) => call[0] as { targetName: string, enabled?: boolean })
    const enabled = calls.filter((item) => item.enabled !== false).map((item) => item.targetName)
    const disabled = calls.filter((item) => item.enabled === false).map((item) => item.targetName)
    expect(enabled.sort()).toEqual(['张三', '李四', '王国宁'])
    expect(disabled).toEqual(['项目群'])
    expect(document.body.textContent).toContain('已开启 3 人')
    expect(document.body.textContent).toContain('已停用 1 条')
  })
})
