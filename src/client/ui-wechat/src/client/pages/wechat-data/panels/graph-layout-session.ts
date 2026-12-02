import { useEffect, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from 'react'
import { createLayoutRunner } from './graph-layout.ts'
import { useKeepAliveActive } from './keep-alive.tsx'
import type { RestartableTimer } from './timers.ts'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

/** A hidden keep-alive canvas retains its positions, but must not keep layout work running. */
export function useGraphLayoutSession(timer: RefObject<RestartableTimer>, preview: MutableRefObject<number>) {
  const visible = useKeepAliveActive()
  const session = useRef<{ visible: boolean; dirty: boolean; fresh: boolean; runner: ReturnType<typeof createLayoutRunner> } | null>(null)
  const state = session.current ??= { visible, dirty: false, fresh: false, runner: createLayoutRunner() }
  useIsomorphicLayoutEffect(() => {
    state.visible = visible
    if (visible && state.dirty) timer.current?.restart()
    return () => {
      state.visible = false
      timer.current?.cancel()
      state.runner.dispose()
      if (preview.current !== 0) cancelAnimationFrame(preview.current)
      preview.current = 0
    }
  }, [state, visible, timer, preview])
  return state
}
