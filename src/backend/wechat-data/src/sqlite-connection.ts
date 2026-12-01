/**
 * SQLite 连接的底层策略边界。
 * 引入连接池化管理，监控连接数并动态调整页缓存策略。
 */
import { DatabaseSync as NativeDatabaseSync } from 'node:sqlite'

type DatabaseSyncOptions = NonNullable<ConstructorParameters<typeof NativeDatabaseSync>[1]>

export type DatabaseSync = NativeDatabaseSync

const DEFAULT_CACHE_KB = 256
const MAX_POOL_SIZE = 16 // 增加连接池限制

let readCacheKb = DEFAULT_CACHE_KB
let writableCacheKb = DEFAULT_CACHE_KB

// 简单的连接池管理器
const connectionPool = new Set<NativeDatabaseSync>()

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

const OWNED = Symbol('rea-sqlite-owned')

let openConnections = 0
let peakConnections = 0

export function sqliteConnectionStats(): { open: number, peak: number } {
  return { open: openConnections, peak: peakConnections }
}

export const DatabaseSync = new Proxy(NativeDatabaseSync, {
  construct(target, args) {
    if (connectionPool.size >= MAX_POOL_SIZE) {
        // 简单策略：如果超过连接池限制，强制关闭最旧的连接（示例简化逻辑）
        const first = connectionPool.values().next().value
        if (first) {
            first.close()
            connectionPool.delete(first)
        }
    }

    const db = Reflect.construct(target, args)
    const options = args[1] as DatabaseSyncOptions | undefined
    const kb = options?.readOnly === true ? readCacheKb : writableCacheKb
    if (kb > 0) {
      try {
        db.exec(`PRAGMA cache_size = -${kb}`)
      } catch {}
    }
    
    connectionPool.add(db)
    ;(db as unknown as Record<symbol, unknown>)[OWNED] = true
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
  connectionPool.delete(this)
  const result = nativeClose.apply(this, args)
  try {
    const self = this as unknown as Record<symbol, unknown>
    if (self[OWNED] === true) {
      self[OWNED] = false
      openConnections = Math.max(0, openConnections - 1)
    }
  } catch {}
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

