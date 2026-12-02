import { existsSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

interface PoolOptions {
  file: string | URL
  size: number
  maxQueued: number
  queueTimeoutMs: number
  runTimeoutMs: number
  idleTimeoutMs?: number
  onSettled?: (timing: WorkerTiming) => void
}

export interface WorkerTiming {
  name: string
  threadId: number
  queueMs: number
  roundTripMs: number
  computeMs?: number
  ok: boolean
}

type BundledWorkerEntry = 'offthread-read-worker.js' | 'offthread-compute-worker.js' | 'offthread-worker.js'

/** Only fixed, adjacent build outputs, never a runtime/user-supplied path. */
export function bundledWorkerFile(entry: BundledWorkerEntry): string | undefined {
  if (process.env.VITEST || process.env.DSH_WECHAT_OFFTHREAD === '0') return undefined
  // This module is bundled into lib/index.js. Keep its Worker entries inside
  // app.asar on Electron; never prefer loose, non-integrity-protected JS.
  const path = fileURLToPath(new URL('./' + entry, import.meta.url))
  return existsSync(path) ? path : undefined
}

interface Job {
  id: number
  name: string
  args: unknown
  enqueued: number
  started?: number
  timer?: NodeJS.Timeout
  valid?: () => boolean
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface Slot {
  worker: Worker
  threadId: number
  active?: Job
  idleTimer?: NodeJS.Timeout
  retiring: boolean
}

interface Reply {
  id: number
  ok: boolean
  value?: unknown
  error?: string
  computeMs?: number
}

/** Guard closures are host-only; never cloned or interpreted in a worker. */
function current(check?: () => boolean): boolean {
  try { return check?.() !== false } catch { return false }
}

export class StaleWorkerJob extends Error {
  constructor() { super('微信数据在读取期间已更新，请重试') }
}

/** A lane owns its own bounded FIFO and threads. An accepted job is never retried inline. */
export class BoundedWorkerPool {
  private readonly slots = new Set<Slot>()
  private readonly queue: Job[] = []
  private nextId = 1
  private closed = false
  private completed = 0
  private failed = 0
  private last?: WorkerTiming

  constructor(private readonly options: PoolOptions) {}

  stats() {
    return {
      active: [...this.slots].filter(s => s.active).length,
      queued: this.queue.length,
      threads: this.slots.size,
      completed: this.completed,
      failed: this.failed,
      last: this.last ? { ...this.last } : undefined,
    }
  }

  run<T>(name: string, args?: unknown, valid?: () => boolean): Promise<T> {
    if (this.closed) return Promise.reject(new Error('工作线程池已关闭'))
    if (!current(valid)) return Promise.reject(new StaleWorkerJob())
    const hasCapacity = this.slots.size < this.options.size || [...this.slots].some(s => !s.active && !s.retiring)
    if (!hasCapacity && this.queue.length >= this.options.maxQueued) {
      return Promise.reject(new Error('工作线程队列已满，请稍后重试'))
    }
    return new Promise<unknown>((resolve, reject) => {
      const job: Job = { id: this.nextId++, name, args, enqueued: performance.now(), valid, resolve, reject }
      job.timer = setTimeout(() => {
        const at = this.queue.indexOf(job)
        if (at !== -1) {
          this.queue.splice(at, 1)
          reject(new Error('工作线程排队超时，请稍后重试'))
        }
      }, this.options.queueTimeoutMs)
      this.queue.push(job)
      this.pump()
    }) as Promise<T>
  }

  private settle(slot: Slot, ok: boolean, value: unknown, computeMs?: number): void {
    const job = slot.active
    if (!job) return
    slot.active = undefined
    clearTimeout(job.timer)
    if (ok && !current(job.valid)) {
      ok = false
      value = new StaleWorkerJob()
    }
    const start = job.started ?? job.enqueued
    this.last = { name: job.name, threadId: slot.threadId, queueMs: start - job.enqueued,
      roundTripMs: performance.now() - start, ...(computeMs === undefined ? {} : { computeMs }), ok }
    if (ok) this.completed++
    else this.failed++
    if (this.options.onSettled) {
      try { this.options.onSettled({ ...this.last }) } catch { /* local metrics cannot affect the task */ }
    }
    if (ok) job.resolve(value)
    else job.reject(value instanceof Error ? value : new Error(String(value)))
  }

  private retire(slot: Slot, error: Error): void {
    if (slot.retiring) return
    slot.retiring = true
    clearTimeout(slot.idleTimer)
    this.settle(slot, false, error)
    // `exit` removes the slot; do not oversubscribe while a SQLite call is still unwinding.
    void slot.worker.terminate().catch(() => {})
  }

  private idle(slot: Slot): void {
    slot.worker.unref()
    const ms = this.options.idleTimeoutMs ?? 60_000
    if (ms > 0) {
      slot.idleTimer = setTimeout(() => this.retire(slot, new Error('工作线程空闲回收')), ms)
      slot.idleTimer.unref()
    }
  }

  private start(): Slot {
    // Worker entry is shipped as JS; don't inherit interactive CLI/loader flags.
    const worker = new Worker(this.options.file, { execArgv: [] })
    const slot: Slot = { worker, threadId: worker.threadId, retiring: false }
    this.slots.add(slot)
    worker.on('message', (reply: Reply | null) => {
      if (slot.retiring) return
      if (!slot.active || reply?.id !== slot.active.id || typeof reply.ok !== 'boolean') {
        this.retire(slot, new Error('工作线程返回了无效的任务编号'))
        return
      }
      this.settle(slot, reply.ok, reply.ok ? reply.value : new Error(reply.error || '线程任务失败'), reply.computeMs)
      if (!slot.active && !slot.retiring) this.idle(slot)
      this.pump()
    })
    worker.on('error', error => { this.retire(slot, error) })
    worker.on('messageerror', () => { this.retire(slot, new Error('无法读取工作线程回包')) })
    worker.on('exit', code => {
      slot.retiring = true
      clearTimeout(slot.idleTimer)
      this.settle(slot, false, new Error(`工作线程已退出 (${code})`))
      this.slots.delete(slot)
      this.pump()
    })
    return slot
  }

  private pump(): void {
    if (this.closed) return
    while (this.queue.length > 0) {
      let slot = [...this.slots].find(s => !s.retiring && !s.active)
      if (!slot && this.slots.size >= this.options.size) return
      // Remove the queued item before start: a startup failure never resubmits it.
      const job = this.queue.shift()!
      clearTimeout(job.timer)
      if (!current(job.valid)) {
        job.reject(new StaleWorkerJob())
        continue
      }
      try { slot ??= this.start() } catch (cause) {
        job.reject(new Error('无法启动工作线程', { cause }))
        continue
      }
      clearTimeout(slot.idleTimer)
      slot.worker.ref()
      slot.active = job
      job.started = performance.now()
      const activeSlot = slot
      job.timer = setTimeout(() => this.retire(activeSlot, new Error('工作线程执行超时，请稍后重试')), this.options.runTimeoutMs)
      try { slot.worker.postMessage({ id: job.id, name: job.name, args: job.args }) } catch (cause) {
        this.retire(slot, new Error('无法发送工作线程任务', { cause }))
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const error = new Error('工作线程池已关闭')
    for (const job of this.queue.splice(0)) {
      clearTimeout(job.timer)
      job.reject(error)
    }
    const closing: Promise<unknown>[] = []
    for (const slot of this.slots) {
      clearTimeout(slot.idleTimer)
      slot.retiring = true
      this.settle(slot, false, error)
      closing.push(slot.worker.terminate())
    }
    await Promise.allSettled(closing)
  }
}
