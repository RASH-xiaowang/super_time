// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessagesSnapshot, WechatMessage, WechatSession } from '@deepseek-ai/dsh-wechat-data/types'
import { AskPanel } from './Ask.tsx'
import { SessionAsk } from './SessionAsk.tsx'
import type { AskTurn, UseAskSessionResult } from './use-ask.ts'
import { loadMessageContext } from './use-cite-detail.ts'
import type { CiteItem } from './cite-target.ts'

const api = vi.hoisted(() => ({
  apiGetMessages: vi.fn(),
  apiGetNewMessages: vi.fn(),
  apiGetSelfProfile: vi.fn(),
  apiGetAvatarBatched: vi.fn(),
  apiGetSessions: vi.fn(),
  apiGetKbs: vi.fn(),
  apiGetLlmConfig: vi.fn(),
}))
vi.mock('../api.ts', async (importOriginal) => ({ ...await importOriginal<typeof import('../api.ts')>(), ...api }))
vi.mock('./use-ask.ts', () => ({ useAskSession: () => askResult }))

const ROOM = '12345@chatroom'
const PEER = 'wxid_fixture_peer'
const SELF = 'wxid_fixture_self'
const UNKNOWN = 'wxid_fixture_unknown'
const TIME = '2026-11-25 18:05'
const citation: CiteItem = { username: ROOM, name: '项目讨论群', local_id: 2, time: TIME, snippet: '[表情]' }
const turns: AskTurn[] = [
  { role: 'user', text: '刚才说了什么？' },
  { role: 'assistant', text: '请看原文[1]。', status: 'ok', citations: [citation] },
]
const askResult: UseAskSessionResult = {
  turns, asking: false, streamText: '', streamReasoning: '', streamReasoningSegments: [],
  streamStages: [], runStartedAt: 0, runId: '', error: null,
  ask: vi.fn(), retry: vi.fn(), cancel: vi.fn(), reset: vi.fn(), resetAndCancel: vi.fn(), patchTurn: vi.fn(), clearError: vi.fn(),
}
function message(localId: number, fields: Partial<WechatMessage> = {}): WechatMessage {
  return {
    localId, type: 1, isSender: 0, createTime: new Date(2026, 10, 25, 18, 5, localId).getTime() / 1000,
    displayText: `消息 ${localId}`, ...fields,
  }
}
function snapshot(messages: WechatMessage[], fields: Partial<MessagesSnapshot> = {}): MessagesSnapshot {
  return { messages, total: messages.length, ...fields }
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.resetAllMocks()
  api.apiGetKbs.mockResolvedValue({ items: [], total: 0 })
  api.apiGetSessions.mockResolvedValue({ sessions: [], total: 0 })
  api.apiGetLlmConfig.mockResolvedValue({ provider: 'fixture', model: 'fixture' })
  api.apiGetAvatarBatched.mockResolvedValue({ kind: 'none' })
  api.apiGetMessages.mockResolvedValue(snapshot([]))
  api.apiGetNewMessages.mockResolvedValue(snapshot([]))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
})

function clickButton(selector: string): void {
  const button = host.querySelector<HTMLButtonElement>(selector)
  expect(button).not.toBeNull()
  button?.click()
}

const target = { username: ROOM, type: 'group', displayName: '项目讨论群' } as WechatSession
const entries = [
  {
    name: '微信问答',
    element: (jump: (username: string, localId?: number) => void) =>
      createElement<NonNullable<Parameters<typeof AskPanel>[0]>>(AskPanel, { onOpenChat: jump }),
  },
  {
    name: 'AI 问答',
    element: (jump: (username: string, localId?: number) => void) => createElement(SessionAsk, {
      target, onClose: vi.fn(), full: false, onToggleFull: vi.fn(), onOpenMessage: jump,
    }),
  },
]

describe('问答引用：上下文显示当前消息发送者，而不是微信内部账号', () => {
  it.each(entries)('$name 点开角标后显示昵称、本人标记和可定位的原文', async ({ element }) => {
    const peer = message(1, { sender: PEER, senderName: '山岚', senderEnterpriseName: '示例公司' })
    const own = message(2, { sender: SELF, senderName: '松风', isSender: 1, displayText: '[表情]' })
    const unknown = message(3, { sender: UNKNOWN, senderName: UNKNOWN })
    api.apiGetMessages.mockResolvedValue(snapshot([peer, own], { selfWxid: SELF }))
    api.apiGetNewMessages.mockResolvedValue(snapshot([{ ...peer, senderName: PEER }, own, unknown], { selfWxid: SELF }))
    const jump = vi.fn()
    await act(async () => { root.render(element(jump)) })
    expect(api.apiGetMessages).not.toHaveBeenCalled()
    await act(async () => { clickButton('[aria-label="查看第 1 条来源"]') })

    const detail = host.querySelector('aside[aria-label="第 1 条来源详情"]')
    expect(detail?.textContent).toContain('山岚（企业：示例公司）')
    expect(detail?.textContent).toContain('未知成员')
    expect(detail?.textContent).not.toMatch(/wxid_/i)
    const focused = detail?.querySelector('[data-focus="true"]')
    expect(focused?.textContent).toContain('松风（我）')
    expect(focused?.textContent).toContain('[表情]')
    expect(detail?.querySelectorAll('[class*="citeDetailCtxRow"]')).toHaveLength(3)
    expect(api.apiGetAvatarBatched).toHaveBeenCalledWith({ username: PEER, nickname: '山岚' })
    expect(api.apiGetAvatarBatched).toHaveBeenCalledWith({ username: SELF, nickname: '松风' })
    expect(api.apiGetSelfProfile).not.toHaveBeenCalled()

    const open = [...(detail?.querySelectorAll('button') ?? [])].find(btn => btn.textContent === '打开会话原文')
    expect(open).toBeDefined()
    act(() => { open?.click() })
    expect(jump).toHaveBeenCalledWith(ROOM, 2)
  })

  it('单聊用本人资料补齐发出方网名，只给接收方用会话昵称', async () => {
    api.apiGetMessages.mockResolvedValue(snapshot([
      message(1, { isSender: 1, displayText: '我发出的转账' }),
      message(2, { sender: PEER, senderName: '对方', displayText: '我收到的转账' }),
    ], { selfWxid: SELF, canonicalUsername: PEER, chatDisplayName: '山岚', chatType: 'private' }))
    api.apiGetSelfProfile.mockResolvedValue({ username: SELF, name: '松风' })

    const rows = await loadMessageContext({ ...citation, username: PEER, name: PEER, localId: 1 })
    expect(rows).toMatchObject([
      { sender: '松风', senderUsername: SELF, isSelf: true, text: '我发出的转账', focus: true },
      { sender: '山岚', senderUsername: PEER, text: '我收到的转账', focus: false },
    ])
    expect(api.apiGetSelfProfile).toHaveBeenCalledTimes(1)
  })

  it('换账号后迟到的本人资料、仅有微信号的档案和资料失败均只显示「我」', async () => {
    api.apiGetMessages.mockResolvedValue(snapshot([message(1, { isSender: 1 })], { selfWxid: SELF }))
    api.apiGetSelfProfile.mockResolvedValueOnce({ username: 'wxid_other_account', name: '别的账户' })
      .mockResolvedValueOnce({ username: SELF, name: 'public_alias', alias: 'public_alias' })
      .mockRejectedValueOnce(new Error('资料暂不可用'))
    const target = { ...citation, username: PEER, localId: 1 }
    for (let i = 0; i < 3; i += 1) {
      await expect(loadMessageContext(target)).resolves.toMatchObject([{ sender: '我', isSelf: true }])
    }
  })

  it('原始发送方向和旧发送者字段冲突时，不会用对方的名字、头像或企业署名为本人', async () => {
    api.apiGetMessages.mockResolvedValue(snapshot([
      message(1, { sender: PEER, senderName: '山岚', senderEnterpriseName: '对方的公司', isSender: 1 }),
      message(2, { sender: PEER, senderName: '山岚' }),
      message(3, { sender: SELF, senderName: '松风', isSender: 0 }),
    ], { selfWxid: SELF }))
    api.apiGetSelfProfile.mockResolvedValue({ username: SELF, name: '松风' })

    const rows = await loadMessageContext({ ...citation, localId: 1 })
    expect(rows).toMatchObject([
      { sender: '松风', senderUsername: SELF, isSelf: true, focus: true },
      { sender: '山岚', senderUsername: PEER },
      { sender: '未知成员' },
    ])
    expect(rows[0]).not.toHaveProperty('enterpriseName')
    expect(rows[2]).not.toHaveProperty('senderUsername')
    expect(rows[2]).not.toHaveProperty('isSelf')
  })

  it('前后两批消息来自不同微信账号时不拼接上下文', async () => {
    api.apiGetMessages.mockResolvedValue(snapshot([message(1, { isSender: 1 })], { selfWxid: SELF }))
    api.apiGetNewMessages.mockResolvedValue(snapshot([message(2, { isSender: 1 })], { selfWxid: 'wxid_other_account' }))
    await expect(loadMessageContext({ ...citation, localId: 1 })).rejects.toThrow('读取期间切换了微信账号')
    expect(api.apiGetSelfProfile).not.toHaveBeenCalled()
  })

  it('缺少原文时只信引用自己的发送者，不把群名或单聊对端当成作者', async () => {
    const original = { ...citation, time: '', localId: 9, sender: UNKNOWN, enterpriseName: '会话的公司' }
    await expect(loadMessageContext(original)).resolves.toEqual([
      { key: 'focus:9', sender: '发送者未知', time: '', text: '[表情]', focus: true },
    ])
    expect(api.apiGetMessages).not.toHaveBeenCalled()

    api.apiGetMessages.mockResolvedValue(snapshot([message(1, { sender: PEER, senderName: '山岚' })]))
    const rows = await loadMessageContext({ ...original, username: PEER, time: TIME, name: '山岚' })
    expect(rows.find(r => r.focus)).toMatchObject({ sender: '发送者未知' })
    expect(rows.find(r => r.focus)).not.toHaveProperty('senderUsername')
    const known = await loadMessageContext({ ...original, sender: '松风', senderEnterpriseName: '发送者的公司' })
    expect(known[0]).toMatchObject({ sender: '松风', enterpriseName: '发送者的公司' })
  })
})
