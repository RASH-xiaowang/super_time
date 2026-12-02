// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskMutationResult, WechatMessage } from '@deepseek-ai/dsh-wechat-data/types'
import { apiAddTask } from '../api.ts'
import { BusinessActionPanel } from './BusinessActionPanel.tsx'

vi.mock('../api.ts', () => ({ apiAddTask: vi.fn() }))
const addTask = vi.mocked(apiAddTask)
const message: WechatMessage = { localId: 42, type: 1, isSender: 0, createTime: 1, displayText: '合成跟进消息' }

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  addTask.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function mount(input = message): HTMLButtonElement {
  act(() => root.render(createElement(BusinessActionPanel, { message: input })))
  return host.querySelector('button')!
}

const status = (): string | null | undefined => host.querySelector('[role="status"]')?.textContent
const alert = (): string | null | undefined => host.querySelector('[role="alert"]')?.textContent

describe('商机任务捕获', () => {
  it('写入未完成时防止重复提交，成功后给出回执', async () => {
    let resolve!: (result: TaskMutationResult) => void
    const pending = new Promise<TaskMutationResult>((done) => { resolve = done })
    addTask.mockReturnValueOnce(pending)
    const button = mount()

    act(() => button.click())
    expect(button.disabled).toBe(true)
    expect(button.textContent).toContain('捕获中')
    expect(status()).toBe('')
    act(() => button.click())
    expect(addTask).toHaveBeenCalledExactlyOnceWith({ title: '跟进：合成跟进消息...' })

    await act(async () => { resolve({ ok: true, id: 1 }); await pending })
    expect(status()).toBe('已添加到待办日程')
    expect(alert()).toBe('')
    expect(button.disabled).toBe(false)
  })

  it('业务拒绝不会报成功，重试后清掉上次错误', async () => {
    addTask.mockResolvedValueOnce({ ok: false, error: '已存在同名待办' }).mockResolvedValueOnce({ ok: true, id: 2 })
    const button = mount()

    await act(async () => { button.click() })
    expect(status()).toBe('')
    expect(alert()).toBe('捕获失败：已存在同名待办')
    expect(button.disabled).toBe(false)

    await act(async () => { button.click() })
    expect(alert()).toBe('')
    expect(status()).toBe('已添加到待办日程')
  })

  it('调用异常时显示原因并恢复按钮', async () => {
    addTask.mockRejectedValueOnce(new Error('待办库暂不可用'))
    const button = mount()

    await act(async () => { button.click() })
    expect(alert()).toBe('捕获失败：待办库暂不可用')
    expect(status()).toBe('')
    expect(button.disabled).toBe(false)
  })

  it('切换消息后不把上一次捕获的回执显示给另一条消息', async () => {
    let resolve!: (result: TaskMutationResult) => void
    const pending = new Promise<TaskMutationResult>((done) => { resolve = done })
    addTask.mockReturnValueOnce(pending)
    const button = mount()
    act(() => button.click())
    const nextButton = mount({ ...message, localId: 43, displayText: '另一条合成消息' })

    await act(async () => { resolve({ ok: true, id: 1 }); await pending })
    expect(status()).toBe('')
    expect(alert()).toBe('')
    expect(nextButton.disabled).toBe(false)
  })

  it('没有展示文本的消息仍可用消息类型作为任务摘要', async () => {
    addTask.mockResolvedValueOnce({ ok: true, id: 3 })
    const button = mount({ localId: 43, type: 3, isSender: 0, createTime: 2, typeLabel: '图片' })

    await act(async () => { button.click() })
    expect(addTask).toHaveBeenCalledExactlyOnceWith({ title: '跟进：图片 #43...' })
    expect(status()).toBe('已添加到待办日程')
  })
})
