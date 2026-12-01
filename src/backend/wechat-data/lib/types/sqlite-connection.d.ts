/**
 * SQLite 连接的底层策略边界。
 * 引入连接池化管理，监控连接数并动态调整页缓存策略。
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
export declare const DatabaseSync: typeof NativeDatabaseSync;
export declare function raiseAnalyticsCache(db: DatabaseSync, kbOverride?: unknown): void;
