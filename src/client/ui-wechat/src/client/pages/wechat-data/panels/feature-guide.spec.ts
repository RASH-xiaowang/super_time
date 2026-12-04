/**
 * @vitest-environment jsdom
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FeatureGuideHost, requestFeatureGuides } from './feature-guide.tsx'
import { AI_REPLY_GUIDE_ID, FEATURE_GUIDES, guideById, nextIndexAfterClick } from './feature-guides.ts'
import { placeGuideCard } from './feature-guide-place.ts'

describe('AI 回复操作引导', () => {
  it('按真实页面排好 11 步，执行记录指向发送记录', () => {
    const guide = guideById(AI_REPLY_GUIDE_ID)
    expect(guide?.steps.map((step) => step.id)).toEqual([
      'nav-chats',
      'open-messages',
      'pick-session',
      'enable',
      'open-settings',
      'persona',
      'address',
      'save-webhook',
      'save-settings',
      'check-rules',
      'rules-list',
      'check-records',
      'records-list',
    ])
    expect(guide?.steps[10]?.target).toBe('[data-guide="send-rules"]')
    expect(guide?.steps[12]?.target).toBe('[data-guide="send-records"]')
    expect(guide?.steps[7]?.advance).toBe('next')
    expect(guide?.steps[8]?.advance).toBe('next')
    const ids = FEATURE_GUIDES.map((item) => item.id)
    expect(ids).toEqual([
      'ai-reply',
      'trigger-task',
      'schedule-send',
      'http-tool',
      'host-app',
      'ask-chats',
      'send-rule',
      'knowledge',
    ])
  })

  it('点开会话就跳到开启开关；已经开着的开关再点不推进', () => {
    const guide = guideById(AI_REPLY_GUIDE_ID)
    if (guide === undefined) throw new Error('引导缺失')
    const host = document.createElement('div')
    host.innerHTML = '<div data-guide="chat-sessions"><button data-guide="chat-session-row">对话</button></div>'
      + '<button data-guide="ai-reply-toggle" aria-pressed="true">AI回复中</button>'
    const row = host.querySelector('[data-guide="chat-session-row"]')
    const toggle = host.querySelector('[data-guide="ai-reply-toggle"]')
    expect(nextIndexAfterClick(guide.steps, 1, row)).toBe(3)
    expect(nextIndexAfterClick(guide.steps, 3, toggle)).toBeNull()
    toggle?.setAttribute('aria-pressed', 'false')
    expect(nextIndexAfterClick(guide.steps, 3, toggle)).toBe(4)
  })

  it('卡片优先放在目标下面，放不下就收到视口里', () => {
    expect(placeGuideCard({ top: 20, left: 20, width: 40, height: 20 }, 800, 600).top).toBe(52)
    expect(placeGuideCard({ top: 500, left: 900, width: 40, height: 40 }, 400, 500).left).toBeLessThan(400)
  })
})

describe('操作引导入口', () => {
  let root: Root
  let host: HTMLDivElement

  afterEach(() => {
    act(() => { root.unmount() })
    host.remove()
  })

  it('从侧栏事件打开目录，并在下一步时切到对应页签', () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    const onNavigate = vi.fn()
    act(() => {
      root.render(createElement(FeatureGuideHost, { onNavigate }))
    })
    act(() => { requestFeatureGuides() })
    const start = [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('开启 AI 回复'))
    expect(start, '目录里要有 AI 回复').toBeTruthy()
    act(() => { start?.click() })
    expect(host.textContent).toContain('打开聊天会话')
    const next = [...host.querySelectorAll('button')].find((button) => button.textContent === '下一步')
    act(() => { next?.click() })
    expect(onNavigate).toHaveBeenCalledWith('chats')
    expect(host.textContent).toContain('进入会话消息')
  })
})
