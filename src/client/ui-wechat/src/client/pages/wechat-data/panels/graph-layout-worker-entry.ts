import { assignLayout, type LayoutRequest, type LayoutTaskResult } from './graph-layout-kernel.ts'

// This entry is bundled by Vite for the dedicated worker, never run on the renderer thread.
const worker = self as unknown as {
  onmessage: ((event: MessageEvent<LayoutRequest>) => void) | null
  postMessage: (result: LayoutTaskResult) => void
}

worker.onmessage = ({ data: { id, task } }) => {
  let result: LayoutTaskResult
  try {
    result = { id, points: assignLayout(task) }
  } catch (error) {
    result = { id, error: error instanceof Error ? error.message : String(error) }
  }
  worker.postMessage(result)
}
