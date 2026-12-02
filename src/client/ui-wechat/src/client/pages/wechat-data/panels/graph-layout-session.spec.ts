// @vitest-environment jsdom
import { act, createElement, StrictMode, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LayoutResult } from './graph-layout.ts'
import { graphFixture } from './graph-layout-fixture.test-helper.ts'
import type { LayoutRequest, LayoutTaskResult } from './graph-layout-kernel.ts'
import { useGraphLayoutSession } from './graph-layout-session.ts'
import { DEFAULT_GRAPH_SETTINGS } from './graph-model.ts'
import { KeepAliveActiveProvider } from './keep-alive.tsx'
import { createRestartableTimer, type RestartableTimer } from './timers.ts'

vi.mock('./graph-layout-worker-entry.ts?worker&inline', () => ({ default: FakeWorker }))
class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage: ((event: MessageEvent<LayoutTaskResult>) => void) | null = null
  request?: LayoutRequest
  terminate = vi.fn()
  constructor() { FakeWorker.instances.push(this) }
  postMessage(request: LayoutRequest): void { this.request = request }
}

const graph = graphFixture(201)
const reply = (worker: FakeWorker): void => {
  const request = worker.request!
  worker.onmessage?.(new MessageEvent('message', { data: { id: request.id, points: request.task.nodes } }))
}

const outcomes: LayoutResult['engine'][] = []
let root: Root | null = null
let session: ReturnType<typeof useGraphLayoutSession>
let timer: RestartableTimer

function Harness(): null {
  const timerRef = useRef<RestartableTimer | null>(null)
  const frame = useRef(0)
  session = useGraphLayoutSession(timerRef, frame)
  const state = session
  useEffect(() => {
    timerRef.current ??= createRestartableTimer({
      delayMs: 90,
      run: () => {
        void state.runner.run({ graph, settings: DEFAULT_GRAPH_SETTINGS, iterations: 4, fresh: state.fresh }).then(result => {
          outcomes.push(result.engine)
          if (result.engine !== 'cancelled') state.dirty = false
        })
      },
    })
    timer = timerRef.current
    state.dirty = true
    if (state.visible) timer.restart()
  }, [state])
  return null
}

function show(active: boolean): void {
  act(() => {
    root?.render(createElement(StrictMode, null, createElement(KeepAliveActiveProvider, { active }, createElement(Harness))))
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('Worker', FakeWorker)
  FakeWorker.instances = []
  outcomes.length = 0
  root = createRoot(document.createElement('div'))
})

afterEach(() => {
  if (root) act(() => { root?.unmount() })
  root = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('does not start hidden work, restarts only interrupted work on reveal, and frees idle workers', async () => {
  show(false)
  expect(session.visible).toBe(false)
  expect(timer.pending()).toBe(false)
  expect(FakeWorker.instances).toHaveLength(0)

  show(true)
  expect(timer.pending()).toBe(true)
  vi.advanceTimersByTime(90)
  await vi.waitFor(() => expect(FakeWorker.instances[0]?.request).toBeTruthy())
  const first = FakeWorker.instances[0]!
  show(false)
  expect(timer.pending()).toBe(false)
  expect(first.terminate).toHaveBeenCalledOnce()
  expect(first.onmessage).toBeNull()
  await vi.waitFor(() => expect(outcomes).toEqual(['cancelled']))

  show(true)
  vi.advanceTimersByTime(90)
  await vi.waitFor(() => expect(FakeWorker.instances[1]?.request).toBeTruthy())
  const next = FakeWorker.instances[1]!
  reply(next)
  await vi.waitFor(() => expect(outcomes).toEqual(['cancelled', 'worker']))
  show(false)
  expect(next.terminate).toHaveBeenCalledOnce()
  show(true)
  expect(timer.pending()).toBe(false)
  expect(FakeWorker.instances).toHaveLength(2)

  session.dirty = true
  session.fresh = true
  timer.restart()
  vi.advanceTimersByTime(90)
  const last = FakeWorker.instances[2]!
  expect(last.request).toBeTruthy()
  act(() => { root?.unmount() })
  root = null
  expect(last.terminate).toHaveBeenCalledOnce()
  expect(session.visible).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  await vi.waitFor(() => expect(outcomes).toEqual(['cancelled', 'worker', 'cancelled']))
})
