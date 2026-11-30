/**
 * Unified search across local WeChat data domains: messages (index), contacts,
 * moments, favorites, files, and records. Every domain is best-effort and
 * returns its own typed hit shape; one failed domain never blocks the others.
 *
 * 每个域的连接都经 `withDb` 打开 —— catch 分支只负责降级成空结果，
 * 句柄由 `withDb` 的 finally 关掉（P0-1：原先 catch 拿不到 try 内的 `const db`，
 * 一次查询抛错就永久泄漏一个 SQLite 句柄）。
 *
 * 2026-11-29 按域拆成四份（M21 单文件上限 1000）：本文件只剩**总控**
 * （范围预处理、域循环、快照收尾）。域实现分别在
 * `unified-search-shared/social/assets.ts`，下面 `export *` 原样转发 ⇒
 * 所有既有 import 点一行都不用改。
 */
import type { UnifiedSearchSnapshot } from '../types.ts';
import { type SearchControl } from './search.ts';
import type { UnifiedSearchOptions } from './unified-search-shared.ts';
export * from './unified-search-shared.ts';
export { searchFavorites, searchMoments } from './unified-search-social.ts';
export { searchFiles, searchRecords } from './unified-search-assets.ts';
/**
 * Run the unified local search synchronously for existing query/tool callers.
 * @param decryptedDir - decrypted data root.
 * @param query - search term.
 * @param limit - max hits per domain (default 6).
 * @param options - optional hard scope (`from` / `to` / `username`).
 * @returns the unified snapshot.
 */
export declare function searchUnified(decryptedDir: string, query: string, limit?: number, options?: UnifiedSearchOptions): UnifiedSearchSnapshot;
/**
 * 可取消的全局搜索（界面链路专用）。
 *
 * 取消后返回**已扫描域的部分结果**并带 `cancelled: true`，不会把未扫描域伪装成
 * 「确实没有命中」。不带令牌时结果与 {@link searchUnified} 相同，只是异步执行。
 * @param decryptedDir - decrypted data root.
 * @param query - search term.
 * @param limit - max hits per domain (default 6).
 * @param options - optional hard scope (`from` / `to` / `username`).
 * @param ctrl - optional AbortSignal-backed search control.
 * @returns unified snapshot, with `cancelled: true` when interrupted.
 */
export declare function searchUnifiedCancellable(decryptedDir: string, query: string, limit?: number, options?: UnifiedSearchOptions, ctrl?: SearchControl): Promise<UnifiedSearchSnapshot>;
