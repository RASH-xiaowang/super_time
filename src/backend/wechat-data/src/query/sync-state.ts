/**
 * 同步的**跨进程签名账**：把「哪个目标的源文件、已被成功解密成什么版本」落到磁盘。
 * 只在同步循环首次播种或有成功条目要合并时读盘。账本可能被其他进程替换、删除或写坏，
 * 不保留进程内副本：读不到最新的有效签名时，多解一次比永久跳过旧快照安全。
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
  if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return out
  for (const [key, sig] of Object.entries(entries as Record<string, unknown>)) {
    if (isSigShape(sig)) out.set(key, { main: sig.main, wal: sig.wal })
  }
  return out
}

export function noteSyncSourceState(key: string, sig: SyncSourceSig): void {
  pending.set(key, { main: sig.main, wal: sig.wal })
}

export function flushSyncSourceState(decryptedDir: string): boolean {
  if (pending.size === 0) return false

  const base = loadSyncSourceState(decryptedDir)
  for (const [key, sig] of pending) {
    base.set(key, sig)
  }
  // 只消费本轮条目。写盘失败时留旧账，下次启动重新解密，而不是把未落盘的签名当成已保存。
  pending.clear()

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
