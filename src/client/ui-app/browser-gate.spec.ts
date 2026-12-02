// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserSession } from './browser-gate.tsx'
import { hasSession, startHttpEventRelay } from './http-remote.ts'

vi.mock('./http-remote.ts', () => ({
  SESSION_LOST_EVENT: 'fixture-session-lost',
  REMOTE_UNREACHABLE_EVENT: 'fixture-unreachable',
  authenticate: vi.fn(),
  hasSession: vi.fn(),
  startHttpEventRelay: vi.fn(),
  stripTokenFromUrl: vi.fn(),
  tokenFromUrl: () => '',
}))

let root: Root
let container: HTMLDivElement
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

describe('浏览器令牌门', () => {
  it('探测中与未授权时都不挂载应用，也不开事件流', async () => {
    let answer!: (value: boolean) => void
    vi.mocked(hasSession).mockReturnValue(new Promise<boolean>((resolve) => { answer = resolve }))
    const child = vi.fn(() => createElement('div', null, 'protected fixture'))
    await act(async () => { root.render(createElement(BrowserSession, { children: createElement(child) })) })
    expect(container.textContent).toContain('正在连接')
    expect(child).not.toHaveBeenCalled()
    expect(startHttpEventRelay).not.toHaveBeenCalled()
    await act(async () => { answer(false) })
    expect(container.querySelector('input[type=password]')).not.toBeNull()
    expect(child).not.toHaveBeenCalled()
    expect(startHttpEventRelay).not.toHaveBeenCalled()
  })
})
