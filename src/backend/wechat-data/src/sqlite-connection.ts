/**
 * SQLite 连接的页缓存策略与统计。连接由调用方持有和关闭，这里不池化、不逐出。
 */
import { DatabaseSync as NativeDatabaseSync } from 'node:sqlite'

type DatabaseSyncOptions = NonNullable<ConstructorParameters<typeof NativeDatabaseSync>[1]>

export type DatabaseSync = NativeDatabaseSync

const DEFAULT_CACHE_KB = 256

let readCacheKb = DEFAULT_CACHE_KB
let writableCacheKb = DEFAULT_CACHE_KB

function resolveCacheKb(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return n > 0 ? Math.floor(n) : 0
}

export function configureSqliteCachePolicy(input: { readOnlyKb?: unknown; writableKb?: unknown } = {}): void {
  const shared = resolveCacheKb(process.env.DSH_WECHAT_SQLITE_CACHE_KB, DEFAULT_CACHE_KB)
  readCacheKb = resolveCacheKb(input.readOnlyKb ?? shared, DEFAULT_CACHE_KB)
  writableCacheKb = resolveCacheKb(
    input.writableKb ?? resolveCacheKb(process.env.DSH_WECHAT_SQLITE_WRITE_CACHE_KB, shared),
    DEFAULT_CACHE_KB,
  )
}

/** 只记录本包装器的创建和显式关闭，不因统计而延长原生句柄的生命周期。 */
const ownedConnections = new WeakSet<NativeDatabaseSync>()

let openConnections = 0
let peakConnections = 0

export function sqliteConnectionStats(): { open: number, peak: number } {
  return { open: openConnections, peak: peakConnections }
}

let readOnlyRequired = false

/** @internal 仅由专用工作线程入口在接收任务前启用；不影响其他线程。 */
export function enforceReadOnlySqlite(): void {
  readOnlyRequired = true
}

export const DatabaseSync = new Proxy(NativeDatabaseSync, {
  construct(target, args) {
    const options = args[1] as DatabaseSyncOptions | undefined
    if (readOnlyRequired && options?.readOnly !== true) {
      throw new Error('只读 SQLite 工作线程要求显式指定 readOnly: true')
    }
    const db: NativeDatabaseSync = Reflect.construct(target, args)
    const kb = options?.readOnly === true ? readCacheKb : writableCacheKb
    if (kb > 0) {
      try {
        db.exec(`PRAGMA cache_size = -${kb}`)
      } catch {}
    }

    ownedConnections.add(db)
    openConnections += 1
    if (openConnections > peakConnections) peakConnections = openConnections
    return db
  },
}) as typeof NativeDatabaseSync

const nativeClose = NativeDatabaseSync.prototype.close
NativeDatabaseSync.prototype.close = function patchedClose(
  this: InstanceType<typeof NativeDatabaseSync>,
  ...args: Parameters<typeof nativeClose>
) {
  const result = nativeClose.apply(this, args)
  if (ownedConnections.delete(this)) openConnections -= 1
  return result
} as typeof nativeClose

configureSqliteCachePolicy()

const DEFAULT_ANALYTICS_CACHE_KB = 8 * 1024

export function raiseAnalyticsCache(db: DatabaseSync, kbOverride?: unknown): void {
  const kb = resolveCacheKb(kbOverride ?? process.env.DSH_WECHAT_ANALYTICS_CACHE_KB, DEFAULT_ANALYTICS_CACHE_KB)
  if (kb <= 0) return
  try {
    db.exec(`PRAGMA cache_size = -${kb}`)
  } catch {
    /* 个别连接不接受该 PRAGMA：保持连接创建时的策略，不影响查询本身。 */
  }
}

