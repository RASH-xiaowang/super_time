/**
 * SQLite 连接的页缓存策略与统计。连接由调用方持有和关闭，这里不池化、不逐出。
 */
import { DatabaseSync as NativeDatabaseSync } from 'node:sqlite';
export type DatabaseSync = NativeDatabaseSync;
export declare function configureSqliteCachePolicy(input?: {
    readOnlyKb?: unknown;
    writableKb?: unknown;
}): void;
export declare function sqliteConnectionStats(): {
    open: number;
    peak: number;
};
/** @internal 仅由专用工作线程入口在接收任务前启用；不影响其他线程。 */
export declare function enforceReadOnlySqlite(): void;
export declare const DatabaseSync: typeof NativeDatabaseSync;
export declare function raiseAnalyticsCache(db: DatabaseSync, kbOverride?: unknown): void;
