// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CockpitSection } from './CockpitSection.tsx'

it('驾驶舱三个快捷入口可获焦，并进入各自面板', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const onGo = vi.fn()
  try {
    act(() => root.render(createElement(CockpitSection, { onGo })))
    const buttons = [...host.querySelectorAll('button')]
    expect(buttons.map((button) => button.textContent)).toEqual(['点此查看社交雷达', '前往任务中心', '查看知识库'])
    for (const button of buttons) {
      expect(button.type).toBe('button')
      button.focus()
      expect(document.activeElement).toBe(button)
      act(() => button.click())
    }
    expect(onGo.mock.calls).toEqual([['graph'], ['tasks'], ['kb']])
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
