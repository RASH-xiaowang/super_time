/// <reference types="vite/client" />
import type { LayoutPoint, LayoutRequest, LayoutTask, LayoutTaskResult } from './graph-layout-kernel.ts'

/** Includes lazy module load, worker startup and the first reply. */
export const LAYOUT_WORKER_TIMEOUT_MS = 4_000
export class LayoutWorkerTimeout extends Error {
  constructor() { super('Graph layout worker timed out') }
}

interface WorkerJob extends LayoutRequest {
  timer: ReturnType<typeof setTimeout>
  signal: AbortSignal
  abort: () => void
  resolve: (points: LayoutPoint[]) => void
  reject: (error: unknown) => void
}

function completePoints(points: LayoutPoint[], nodes: LayoutPoint[]): boolean {
  if (!Array.isArray(points) || points.length !== nodes.length) return false
  const remaining = new Set(nodes.map(node => node.id))
  for (const point of points) {
    if (!point || !remaining.delete(point.id) || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false
  }
  return true
}

export function createLayoutWorker() {
  let active: WorkerJob | null = null
  let worker: Worker | null = null
  let WorkerEntry: typeof import('./graph-layout-worker-entry.ts?worker&inline').default | null = null
  let loadingEntry = false
  let nextId = 0

  function stopWorker(): void {
    const old = worker
    worker = null
    if (!old) return
    old.onmessage = old.onerror = old.onmessageerror = null
    old.terminate()
  }

  function finish(job: WorkerJob): boolean {
    if (active !== job) return false
    active = null
    clearTimeout(job.timer)
    job.signal.removeEventListener('abort', job.abort)
    return true
  }

  function rejectJob(job: WorkerJob, error: unknown, resetWorker: boolean): void {
    if (!finish(job)) return
    if (resetWorker) stopWorker()
    job.reject(error)
  }

  function attachWorker(instance: Worker): void {
    instance.onmessage = (event: MessageEvent<LayoutTaskResult>) => {
      const job = active
      const message = event.data
      if (worker !== instance || !job || message?.id !== job.id) return
      if ('error' in message) {
        rejectJob(job, new Error(message.error), false)
      } else if (completePoints(message.points, job.task.nodes)) {
        if (finish(job)) job.resolve(message.points)
      } else {
        rejectJob(job, new Error('Invalid graph layout worker reply'), true)
      }
    }
    const fail = (): void => {
      if (worker !== instance) return
      if (active) rejectJob(active, new Error('Graph layout worker failed'), true)
      else stopWorker()
    }
    instance.onerror = instance.onmessageerror = fail
  }

  function post(job: WorkerJob): void {
    try {
      if (!worker) {
        if (!WorkerEntry) throw new Error('Graph layout worker entry unavailable')
        worker = new WorkerEntry({ name: 'graph-layout' })
        attachWorker(worker)
      }
      worker.postMessage({ id: job.id, task: job.task } satisfies LayoutRequest)
    } catch (error) {
      rejectJob(job, error, true)
    }
  }

  function loadEntry(): void {
    if (loadingEntry) return
    loadingEntry = true
    // Vite emits a self-contained Blob worker, allowed by the existing CSP under file:.
    // Do not load/decode that chunk on speculative imports of the panel or on small graphs.
    void import('./graph-layout-worker-entry.ts?worker&inline').then(entry => {
      loadingEntry = false
      WorkerEntry = entry.default
      if (active) post(active)
    }, error => {
      loadingEntry = false
      if (active) rejectJob(active, error, true)
    })
  }

  function run(task: LayoutTask, signal: AbortSignal): Promise<LayoutPoint[]> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (typeof Worker !== 'function') return Promise.reject(new Error('Graph layout worker unavailable'))
    // A synchronous kernel cannot receive an interrupt while busy; cancel by terminating its worker.
    if (active) rejectJob(active, new Error('Only one graph layout can be active'), true)
    return new Promise((resolve, reject) => {
      const abort = (): void => { rejectJob(job, signal.reason, true) }
      const timer = setTimeout(() => { rejectJob(job, new LayoutWorkerTimeout(), true) }, LAYOUT_WORKER_TIMEOUT_MS)
      const job: WorkerJob = { id: ++nextId, task, timer, signal, abort, resolve, reject }
      active = job
      signal.addEventListener('abort', abort, { once: true })
      if (worker || WorkerEntry) post(job)
      else loadEntry()
    })
  }

  function dispose(): void {
    if (active) rejectJob(active, new Error('Graph layout worker disposed'), true)
    else stopWorker()
  }

  return { run, dispose }
}
