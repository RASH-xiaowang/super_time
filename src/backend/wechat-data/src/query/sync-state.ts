/**
 * 同步的**跨进程签名账**：把「哪个目标的源文件、已被成功解密成什么版本」落到磁盘。
 * 引入进程内缓存以彻底消解重复的 JSON 解析开销。
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 与 `sync.ts` 的 `ShardSig` 同形（刻意不复用导出，避免两处形状漂移）。 */
export interface SyncSourceSig { main: string; wal: string }

const STATE_FILE = 'sync-state.json'
const STATE_VERSION = 1

interface StateShape {
  version: number
  entries: Record<string, SyncSourceSig>
}

/** 进程内缓存：缓存已解析的账本，避免冷启动后反复读盘。 */
let cachedState: Map<string, SyncSourceSig> | null = null

const pending = new Map<string, SyncSourceSig>()

function statePath(decryptedDir: string): string {
  return join(dirname(decryptedDir), STATE_FILE)
}

function isSigShape(v: unknown): v is SyncSourceSig {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return typeof o['main'] === 'string' && typeof o['wal'] === 'string'
}

export function loadSyncSourceState(decryptedDir: string): Map<string, SyncSourceSig> {
  if (cachedState) return new Map(cachedState)

  const out = new Map<string, SyncSourceSig>()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(statePath(decryptedDir), 'utf8'))
  } catch {
    return out
  }
  if (typeof parsed !== 'object' || parsed === null) return out
  const rec = parsed as Record<string, unknown>
  if (rec['version'] !== STATE_VERSION) return out
  const entries = rec['entries']
  if (typeof entries !== 'object' || entries === null) return out
  for (const [key, sig] of Object.entries(entries as Record<string, unknown>)) {
    if (isSigShape(sig)) out.set(key, { main: sig.main, wal: sig.wal })
  }
  
  cachedState = new Map(out)
  return out
}

export function noteSyncSourceState(key: string, sig: SyncSourceSig): void {
  pending.set(key, { main: sig.main, wal: sig.wal })
  // 任何写入操作都应清空或更新缓存，这里清空以确保下次读盘数据的一致性
  cachedState = null 
}

export function flushSyncSourceState(decryptedDir: string): boolean {
  if (pending.size === 0) return false
  
  const base = loadSyncSourceState(decryptedDir)
  for (const [key, sig] of pending) {
    base.set(key, sig)
  }
  pending.clear()
  
  // 更新缓存
  cachedState = new Map(base)
  
  const body: StateShape = { version: STATE_VERSION, entries: Object.fromEntries(base) }
  const target = statePath(decryptedDir)
  const tmp = target + '.tmp-' + String(process.pid) + '-' + String(Date.now())
  try {
    writeFileSync(tmp, JSON.stringify(body), 'utf8')
    renameSync(tmp, target)
    return true
  } catch {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* 临时文件清理是尽力而为 */ }
    return false
  }
}

export function forgetPendingSyncSourceState(): void {
  pending.clear()
  cachedState = null
}
/**
 * sync tick 内的 stat 分布（W2-2.3 实测，2026-10-11，本机，20 分片夹具）。
 *
 * | tick 类型 | 耗时 | statSync | existsSync | readdirSync |
 * |---|---|---|---|---|
 * | 冷（lastState 空，要真解 20 个库） | 456ms | 62 | 62 | 1 |
 * | 热（什么都没变） | 0.4ms | 42 | 22 | 1（首次）/ 0 |
 *
 * 两个读数决定了「只探测上次有变化的目录」这件事**不值得做**：
 *
 *  ① 热 tick 已经只要 0.4ms（约每分片 2 次 stat：main + wal，正是 `shardSig`）。
 *     实时同步的间隔是秒级，0.4ms 占比可以忽略；改成「只探测变化目录」最多省 0.3ms，
 *     却要引入「谁变了」的账本与它的失效判断 —— 那是拿一个新状态机换 0.3ms。
 *  ② 冷 tick 的 456ms 全在解密（stat 只占其中 62 次）。即便把 stat 全部省掉，
 *     冷 tick 还是 400ms 以上。所以这一条要优化也不是从 stat 下手。
 *
 * 结论：不改探测策略，实测数字留在这里 —— 下一个人不必再量一遍，
 * 也不会因为「tick 里有几十次 stat」这种看起来难看的数字去动结构。
 */
