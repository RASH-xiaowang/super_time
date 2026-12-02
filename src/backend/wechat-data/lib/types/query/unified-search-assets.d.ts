import type { UnifiedSearchFile, UnifiedSearchRecord, UnifiedSearchResourceDomain, UnifiedSearchSnapshot } from '../types.ts';
import type { DomainErrorMap, DomainFailure, TimeRange, UnifiedSearchOptions } from './unified-search-shared.ts';
export declare function searchFiles(sink: DomainFailure[], decryptedDir: string, q: string, cap: number, range?: TimeRange, username?: string, opts?: UnifiedSearchOptions): UnifiedSearchFile[];
interface PaymentMessageInfo {
    kind: 'transfer' | 'redpacket';
    cents: number | null;
}
/**
 * 从消息分片解析支付卡片的金额。
 *
 * 转账/红包表只有状态与单号，金额只存在于卡片 XML（`feedesc`）。这里按
 * `server_id` 两趟命中（整型等值走索引，文本 CAST 兜底），与账本同口径；
 * 只在工具路径开启，避免全局搜索每次按键都扫分片。
 * @param decryptedDir - 解密数据根。
 * @param serverIds - 当前结果页的消息服务端 id。
 * @returns server_id → 支付信息；解析不到的行不在 Map 里（调用方按「金额未知」展示）。
 */
export declare function resolveRecordMoney(decryptedDir: string, serverIds: readonly string[]): Map<string, PaymentMessageInfo>;
/**
 * Transfers/red packets whose session matches the query.
 *
 * 空 query = 最近记录；`recordKind`/`direction`/金额区间在取到候选行后统一过滤
 * （金额来自消息卡片，无法在 SQL 里比较）。`revokes` 复用 `queryRecords` 的撤回域。
 */
export declare function searchRecords(sink: DomainFailure[], decryptedDir: string, q: string, cap: number, range?: TimeRange, username?: string, opts?: UnifiedSearchOptions): UnifiedSearchRecord[];
interface UnifiedSearchPreparation {
    ok: true;
    q: string;
    cap: number;
    range?: TimeRange;
    failures: DomainFailure[];
    domainErrors: DomainErrorMap;
    /** 工具路径显式指定的资源域；`undefined` = 旧语义（空查询不跑任何域）。 */
    domains?: Set<UnifiedSearchResourceDomain>;
}
export type UnifiedSearchPrepared = UnifiedSearchPreparation | {
    ok: false;
    snapshot: UnifiedSearchSnapshot;
};
/** hardlink 表 → 文件大类。 */
export declare function fileCategory(table: string): string;
export {};
