// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphRail, type GraphRailProps } from './GraphRail.tsx'
import { DEFAULT_GRAPH_SETTINGS, GRAPH_FORCE_CONTROLS, formatGraphForceMultiplier, type GNode, type GraphForceKey } from './graph-model.ts'

const note: GNode = {
  id: 'note:1', label: '假设笔记甲', kind: 'note', weight: 1, radius: 1, community: -1,
  x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null,
}
const otherNote: GNode = { ...note, id: 'note:2', label: '假设笔记乙' }
const noop = (): void => {}
const defaults: GraphRailProps = {
  graph: { nodes: [note, otherNote], edges: [], communityCount: 0, kindCounts: { note: 2 } },
  isKnowledgeMode: true, knowledge: null, selfUsername: '', selected: null, detailRequest: 0,
  selAvatar: '', selectedGroupNames: [], selectedClass: null, selectedConnections: [],
  communities: [], focusCommunity: null, topFriends: [], topSuggestions: { inactive: [], important: [] }, topNotes: [],
  settings: { ...DEFAULT_GRAPH_SETTINGS, mode: 'knowledge' }, isDefaultSettings: true, pinned: new Set(),
  patch: noop, setMode: noop, selectNode: noop, clearSelection: noop, focusNode: noop, togglePin: noop,
  setFocusCommunity: noop, setHoverCommunity: noop, openNoteEditor: noop, removeNote: noop,
  newNote: noop, relayout: noop, clearPinned: noop, restoreDefaults: noop, runAnimation: noop, onClose: noop,
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
})

function show(overrides: Partial<GraphRailProps> = {}): void {
  act(() => { root.render(createElement(GraphRail, { ...defaults, ...overrides })) })
}

const tabLabel = { params: '图谱参数', detail: '节点详情' }
type View = keyof typeof tabLabel

function tab(view: View): HTMLButtonElement {
  const button = [...host.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')]
    .find(el => el.textContent?.startsWith(tabLabel[view]))
  if (!button) throw new Error(`找不到页签：${tabLabel[view]}`)
  return button
}

function expectView(view: View): void {
  expect(tab('params').getAttribute('aria-selected')).toBe(String(view === 'params'))
  expect(tab('detail').getAttribute('aria-selected')).toBe(String(view === 'detail'))
  expect(host.querySelector('aside')?.firstElementChild?.textContent).toContain(tabLabel[view])
  expect(Boolean(host.querySelector('input[type="range"]'))).toBe(view === 'params')
  expect(Boolean(host.querySelector('[aria-label="关闭详情"]'))).toBe(view === 'detail')
}

function clickTab(view: View): void {
  act(() => { tab(view).click() })
}

describe('图谱侧栏：参数与节点详情分栏', () => {
  it('选中节点自动显示详情；清除选中自动回参数并禁用详情页签', () => {
    show()
    expectView('params')
    expect(tab('detail').disabled).toBe(true)
    expect(tab('detail').textContent).toContain('未选中')

    show({ selected: note })
    expectView('detail')
    expect(tab('detail').disabled).toBe(false)
    expect(host.textContent).toContain(note.label)

    show({ selected: null })
    expectView('params')
    expect(tab('detail').disabled).toBe(true)
    expect(host.textContent).not.toContain(note.label)
  })

  it('已有选中节点时打开抽屉，直接显示节点详情', () => {
    show({ selected: note })
    expectView('detail')
  })

  it('允许手动切页；同一节点刷新不抢页签，换选节点时才切回详情', () => {
    show({ selected: note })
    clickTab('params')
    expectView('params')

    show({ selected: { ...note, label: '更新后的笔记甲' } })
    expectView('params')
    clickTab('detail')
    expectView('detail')
    expect(host.textContent).toContain('更新后的笔记甲')

    clickTab('params')
    show({ selected: otherNote })
    expectView('detail')
    expect(host.textContent).toContain(otherNote.label)
  })

  it('对同一节点再次请求查看详情也会切页；无选中时请求不打开空详情', () => {
    show({ selected: note })
    clickTab('params')
    show({ selected: note, detailRequest: 1 })
    expectView('detail')

    clickTab('params')
    show({ selected: note, detailRequest: 1 })
    expectView('params')
    show({ selected: note, detailRequest: 2 })
    expectView('detail')

    show({ selected: null, detailRequest: 3 })
    expectView('params')
    expect(tab('detail').disabled).toBe(true)
  })
})

const forceLabels: Record<GraphForceKey, string> = {
  nodeGap: '节点间距', communitySeparation: '圈子分离度', forceCentripetal: '图谱向心力',
  forceRepulsion: '节点间的排斥力', forceAttraction: '相连节点的吸引力', forceEdgeLength: '连线长度',
}

it('六个力度滑杆使用共享范围与倍率文案；两次 input 都实时传出，锁定时禁用', () => {
  const patch = vi.fn()
  show({ patch })
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (!valueSetter) throw new Error('找不到 input value setter')

  for (const key of Object.keys(forceLabels) as GraphForceKey[]) {
    const label = [...host.querySelectorAll('label')].find(el => el.textContent?.startsWith(forceLabels[key]))
    const slider = label?.control
    if (!(slider instanceof HTMLInputElement)) throw new Error(`找不到力度滑杆：${forceLabels[key]}`)
    const { min, max, step } = GRAPH_FORCE_CONTROLS[key]
    expect([slider.min, slider.max, slider.step].map(Number)).toEqual([min, max, step])
    expect(slider.getAttribute('aria-valuetext')).toBe(formatGraphForceMultiplier(key, defaults.settings[key]))
    expect(slider.disabled).toBe(false)

    patch.mockClear()
    for (const value of [min, max]) {
      act(() => {
        valueSetter.call(slider, String(value))
        slider.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    expect(patch.mock.calls).toEqual([[{ [key]: min }], [{ [key]: max }]])
  }

  show({ settings: { ...defaults.settings, lockLayout: true } })
  expect(host.querySelectorAll('input[type="range"]:disabled')).toHaveLength(Object.keys(forceLabels).length)
})
