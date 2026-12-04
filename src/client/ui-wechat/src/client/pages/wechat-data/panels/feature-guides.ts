/**
 * 功能操作引导的目录。
 *
 * 每一步都指向页面上真实的 `data-guide`。点中目标进入下一步；
 * 填写类步骤不靠点击推进，避免用户一点输入框引导就跑掉。
 */

import type { WechatTab } from '../nav-config.ts'
import { MORE_FEATURE_GUIDES } from './feature-guide-catalog.ts'

export interface GuideStep {
  id: string
  title: string
  body: string
  /** 空字符串表示这一步没有可高亮的控件。 */
  target: string
  /** 目标还没出现时给用户的说明。 */
  missing?: string
  tab?: WechatTab
  /**
   * 点中会话行时跳到的步骤。用在「先看列表、也可以直接点开一条」的入口。
   */
  skipRowTo?: string
  /** click = 点中目标进入下一步；next = 只靠卡片上的「下一步」。 */
  advance: 'click' | 'next'
  /** 目标还没出现时，「下一步」不能把这一步跳过。 */
  waitForTarget?: boolean
}

export interface FeatureGuide {
  id: string
  title: string
  summary: string
  steps: readonly GuideStep[]
}

export const AI_REPLY_GUIDE_ID = 'ai-reply'

export const FEATURE_GUIDES: readonly FeatureGuide[] = [
  {
    id: AI_REPLY_GUIDE_ID,
    title: '开启 AI 回复',
    summary: '从聊天会话打开一条对话，填好性格和发送地址，再去发送规则和发送记录核对。',
    steps: [
      {
        id: 'nav-chats',
        title: '打开聊天会话',
        body: '先点主界面侧栏的「聊天会话」。',
        target: '[data-guide="nav-chats"]',
        tab: 'chats',
        advance: 'click',
      },
      {
        id: 'open-messages',
        title: '进入会话消息',
        body: '左侧是会话列表，也就是消息入口。直接点开一条单聊或群聊；点到空白处时，下一步会请你再选一次。',
        target: '[data-guide="chat-sessions"]',
        missing: '还在别的页面。先点侧栏「聊天会话」。',
        tab: 'chats',
        skipRowTo: 'enable',
        advance: 'click',
      },
      {
        id: 'pick-session',
        title: '选择对话窗口',
        body: '点开要开启 AI 回复的那条单聊或群聊。公众号、服务号和客服没有这个开关。',
        target: '[data-guide="chat-session-row"]',
        missing: '会话列表还是空的，先等聊天同步出来。',
        tab: 'chats',
        advance: 'click',
      },
      {
        id: 'enable',
        title: '开启 AI 回复',
        body: '在对话窗口顶部点「AI回复」，直到按钮变成「AI回复中」。已经开着就不要再点，直接点「下一步」，再点一次会关掉。',
        target: '[data-guide="ai-reply-toggle"]',
        missing: '这个对话没有 AI 回复开关。请换一条单聊或群聊。',
        tab: 'chats',
        advance: 'click',
      },
      {
        id: 'open-settings',
        title: '打开 AI 回复设置',
        body: '等旁边出现「AI回复设置」后再点它。开关刚打开时，这个按钮会晚一拍才出来。',
        target: '[data-guide="ai-reply-settings"]',
        missing: '还没有「AI回复设置」。请先把「AI回复」点成「AI回复中」，这一步会一直等到按钮出现。',
        tab: 'chats',
        advance: 'click',
        waitForTarget: true,
      },
      {
        id: 'persona',
        title: '填写性格和知识库',
        body: '可以选一个预设人格，或自己写名称和回复风格。需要查资料时勾选「知识库参与回复」并选中一个库。填好后点「下一步」，这里还不会保存。',
        target: '[data-guide="ai-reply-persona"]',
        missing: '设置窗口还没打开。请先点「AI回复设置」。',
        tab: 'chats',
        advance: 'next',
      },
      {
        id: 'address',
        title: '选择 Webhook 或托管应用',
        body: '两种选一种。手填完整的 Webhook 地址，或在「托管应用环境」里选一个正在运行的席位。选席位后，上面的地址会换成它现在的端口。',
        target: '[data-guide="ai-reply-webhook"]',
        missing: '设置窗口还没打开。请回到上一步打开「AI回复设置」。',
        tab: 'chats',
        advance: 'next',
      },
      {
        id: 'save-webhook',
        title: '保存 Webhook',
        body: '点「保存 Webhook」。状态变成「已配置」后，再点引导里的「下一步」。只改输入框、不点保存，发送规则里不会有这条地址。',
        target: '[data-guide="ai-reply-save-webhook"]',
        missing: '保存按钮还没出现。请先打开设置里的 Webhook 区域。',
        tab: 'chats',
        advance: 'next',
      },
      {
        id: 'save-settings',
        title: '保存设置',
        body: '点窗口底部的「保存设置」。如果提示要选择知识库，先选一个库再保存。窗口关掉后，再点引导里的「下一步」。',
        target: '[data-guide="ai-reply-save-settings"]',
        missing: '窗口已经关掉的话，直接点「下一步」。还开着就点底部「保存设置」。',
        tab: 'chats',
        advance: 'next',
      },
      {
        id: 'check-rules',
        title: '打开发送规则',
        body: '点侧栏「发送规则」。',
        target: '[data-guide="nav-msgrules"]',
        tab: 'msgrules',
        advance: 'click',
      },
      {
        id: 'rules-list',
        title: '核对规则是否生效',
        body: '在列表里找刚才那条会话。规则要处于启用，新消息才会按这个地址发出。找不到时，回到设置里再保存一次 Webhook。',
        target: '[data-guide="send-rules"]',
        missing: '规则页还在加载。稍等，或点「下一步」再看。',
        tab: 'msgrules',
        advance: 'next',
      },
      {
        id: 'check-records',
        title: '打开发送记录',
        body: '执行记录不在发送规则里。点侧栏「发送记录」。',
        target: '[data-guide="nav-messagelist"]',
        tab: 'messagelist',
        advance: 'click',
      },
      {
        id: 'records-list',
        title: '查看消息执行记录',
        body: '这里看有没有写出待发送或已发送的内容。刚开启、对方还没再发消息时，列表可以是空的，这不表示失败。',
        target: '[data-guide="send-records"]',
        missing: '记录页还在加载。稍等后再看列表。',
        tab: 'messagelist',
        advance: 'next',
      },
    ],
  },
  ...MORE_FEATURE_GUIDES,
]

export function guideById(id: string): FeatureGuide | undefined {
  return FEATURE_GUIDES.find((guide) => guide.id === id)
}

/**
 * 点中当前目标时返回下一步下标。
 *
 * 在会话列表里直接点开一条对话，会跳过「再选一次」。
 * 已经开着的 AI 回复开关再点会关掉，这种情况不推进。
 */
export function nextIndexAfterClick(
  steps: readonly GuideStep[],
  index: number,
  node: Element | null,
): number | null {
  const step = steps[index]
  if (step === undefined || step.advance !== 'click' || step.target === '' || node === null) return null
  if (step.skipRowTo !== undefined && node.closest('[data-guide="chat-session-row"]') !== null) {
    const jumped = steps.findIndex((item) => item.id === step.skipRowTo)
    return jumped < 0 ? null : jumped
  }
  const hit = node.closest(step.target)
  if (hit === null) return null
  if (step.id === 'enable' && hit.getAttribute('aria-pressed') === 'true') return null
  return index + 1
}
