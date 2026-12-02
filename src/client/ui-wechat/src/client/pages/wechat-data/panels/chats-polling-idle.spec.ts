// @vitest-environment jsdom
/**
 * 「没有新消息的拍子不许写状态栏」的守卫（W7-FR1）。
 *
 * ## 为什么值得单独一份
 *
 * 定时器是 1s 一拍，而保持打开的会话里**绝大多数拍子没有新消息**。状态栏文案带
 * `toLocaleTimeString()` ⇒ 只要在判空之前写一次 state，每一拍都是**新字符串**，
 * React 每次都真的 commit：整个聊天面板（含常驻的几十个消息行）每秒重建一遍。
 * 全仓客户端 `React.memo` 用量本来就是 0，`renderMsgItem` 还是普通函数 ——
 * 这条不变量破了不会有任何报错，只表现为「面板一直很烫、滚动手感发涩」。
 *
 * ## 判据为什么数 dispatch 次数，而不是读源码形状
 *
 * 「不写 state」在 React 里唯一直接可观测的形式就是**那个 setter 没被调用**：
 * 传同一个字符串给 `useState` 的 setter 时 React 会 bail out，可这里的时间戳
 * 每拍都不同，一旦调用必然真 commit。所以夹具把 `setPollStatus` 记成计数，
 * 并配一条「有新消息时确实写一次」的正例 —— 否则「0 次」也可能是判据根本没接上。
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WechatMessage, WechatSession } from '@deepseek-ai/dsh-wechat-data/types'

const mocks = vi.hoisted(() => ({
  apiGetNewMessages: vi.fn(),
  apiGetMessages: vi.fn(),
  apiGetDataRevision: vi.fn(),
  readRenderCache: vi.fn(),
  writeRenderCache: vi.fn(),
  SNAPSHOT_REFRESHED_EVENT: 'dsh-snapshot-refreshed',
}))
vi.mock('../api.ts', () => mocks)

const { useChatsPolling } = await import('./chats-polling.ts')

const CUR = { username: 'wxid_idle', displayName: '空拍夹具', type: 'private' } as WechatSession

/** `setPollStatus` 的调用记录：长度就是「这一拍写了多少次 state」。 */
let statusWrites: string[] = []
let api: { pollNew: () => Promise<number> } | null = null
let host: HTMLDivElement
let root: Root

const msg = (localId: number): WechatMessage =>
  ({ localId, createTime: 1700000000 + localId, type: 1, isSender: 0, content: `消息 ${String(localId)}`, sortSeq: localId }) as WechatMessage

function Harness(): React.JSX.Element {
  api = useChatsPolling({
    curSession: CUR,
    inFlightRef: { current: false },
    // 没有滚动容器时 `isNearBottom` 按「在底部」处理，新消息走「钉到底」分支，
    // 与本用例关心的状态栏写入无关。
    msgScrollRef: { current: null },
    messagesLen: 0,
    sessionAlive: () => true,
    sessionEpochRef: { current: 7 },
    setMessages: () => { /* 本用例只看状态栏 */ },
    setPollStatus: (u) => { statusWrites.push(typeof u === 'function' ? u('') : u) },
    setWatermarkFrom: () => { /* 水位不参与判据 */ },
    // 水位非 0：否则 pollNew 会在第一道闸门就返回，状态栏分支永远走不到（判据会假绿）。
    watermarkRef: { current: 1 },
    watermarkLocalIdRef: { current: 1 },
  })
  return createElement('div')
}

/** 跑一段异步并让 React 把 act 队列排干。 */
async function poll(): Promise<void> {
  await act(async () => { await api?.pollNew() })
}

beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.apiGetNewMessages.mockReset().mockResolvedValue({ messages: [] })
  statusWrites = []
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => { root.render(createElement(Harness)) })
})

afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
  api = null
  vi.useRealTimers()
})

describe('空闲拍子不写状态栏', () => {
  it('连续三拍 0 条新消息 ⇒ setPollStatus 一次都没被调用（否则整面板每秒 commit）', async () => {
    for (let i = 0; i < 3; i += 1) await poll()
    expect(mocks.apiGetNewMessages, '轮询根本没跑起来 ⇒ 这条断言是假绿').toHaveBeenCalledTimes(3)
    expect(statusWrites, `0 条新消息仍写了状态栏：${statusWrites.join(' | ')}`).toEqual([])
  })

  it('正例对照：真来了 2 条 ⇒ 只写一次，且文案是这条会话的成功态', async () => {
    mocks.apiGetNewMessages.mockResolvedValue({ messages: [msg(2), msg(3)] })
    await poll()
    expect(statusWrites).toHaveLength(1)
    expect(statusWrites[0]).toMatch(/^✓ .*\b2 条新消息$/)
  })

  it('同一秒内重复到达同一批（文案一字不差）⇒ 第二次不再 dispatch', async () => {
    // 只假 Date：文案里的时间戳被钉住，两拍的 `toLocaleTimeString()` 才会相同。
    // 不假 setInterval / rAF —— 那会把整份钩子的异步时序一起冻住。
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 1, 10, 0, 0))
    mocks.apiGetNewMessages.mockResolvedValue({ messages: [msg(2), msg(3)] })
    await poll()
    await poll()
    expect(mocks.apiGetNewMessages).toHaveBeenCalledTimes(2)
    expect(statusWrites, '文案没变就不该再写一次 state').toHaveLength(1)
  })
})
