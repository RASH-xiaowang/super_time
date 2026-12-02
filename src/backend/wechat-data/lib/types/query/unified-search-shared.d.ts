/**
 * 全局搜索的**共享契约与小工具**：范围类型、域失败类型、选项、联系人域、
 * 日期范围解析。总控与两类资源域都从这里取。
 *
 * 从 `unified-search.ts`（1525 行）拆出（2026-11-29，M21 单文件上限 1000）。
 * 依赖方向单向：总控 → 资源域 → 本文件；本文件不 import 任何域。
 *
 * @module query/unified-search-shared
 */
import type { UnifiedSearchContact, UnifiedSearchDomainError, UnifiedSearchRecord, UnifiedSearchResourceDomain } from '../types.ts';
import { type DatabaseSync } from './db-open.ts';
export declare function cellString(v: unknown): string;
export declare function tableColumns(db: DatabaseSync, table: string): Set<string>;
/** Session titles provide a group/contact fallback when contact.db has no display name. */
export declare function loadRecordSessionTitles(decryptedDir: string): Map<string, string>;
export declare function like(q: string): string;
/** Stored references may predate canonical identities: accept both the real
 * username and the physical message-table forms when scoping a query. */
export declare function storedChatAliases(username: string, displayName?: string): string[];
/**
 * 一个域读失败时记一笔（域名 + 原因）。
 *
 * 域名用中文是刻意的：这个字符串会原样出现在全局搜索的下拉里，
 * 用户看得懂的「联系人读不到」才有用，`contacts` 只是给日志看的。
 */
export interface DomainFailure {
    domain: string;
    key: 'contacts' | 'moments' | 'favorites' | 'files' | 'records';
    reason: string;
}
export declare function noteFailure(sink: DomainFailure[], domain: string, key: DomainFailure['key'], err: unknown): void;
/**
 * 域错误的运行时类别。
 *
 * `types-insights.ts` 里的联合类型只有 `read_failed | unsupported_scope`；
 * 工具路径还需要把「库还没解密/生成」单独说清楚，否则会被模型转述成「没有记录」。
 * 这里只在运行时扩展，快照对外仍按原有形状序列化（多的 code 是超集）。
 */
export type DomainErrorCode = UnifiedSearchDomainError['code'] | 'not_configured';
export interface DomainErrorEntry {
    code: DomainErrorCode;
    message: string;
}
export type DomainErrorMap = Partial<Record<UnifiedSearchResourceDomain, DomainErrorEntry>>;
/**
 * 内容域工具的过滤/排序选项（全局搜索面板不传 ⇒ 行为与旧版一致）。
 *
 * `domains` 是工具路径的开关：只有显式指定时，空查询才会去列「最近的资源」；
 * 不指定时保持旧语义（空查询直接返回空快照，不把 LIKE '%%' 扫全库）。
 */
export interface UnifiedSearchOptions {
    from?: string;
    to?: string;
    username?: string;
    /** 只运行这些资源域；提供后允许空查询 = 最近条目。 */
    domains?: ReadonlyArray<UnifiedSearchResourceDomain>;
    /** 缺库/缺表时写入 domainErrors（工具路径要区分「缺库」与「确实没有」）。 */
    reportMissing?: boolean;
    /** 时间排序：recent = 最新在前（默认），oldest = 最早在前。 */
    order?: 'recent' | 'oldest';
    /** 记录类型过滤（`revokes` 走 `queryRecords` 的撤回域）。 */
    recordKind?: 'all' | 'transfers' | 'redpackets' | 'revokes';
    /** 收支方向；只有转账/红包能判定。 */
    direction?: 'all' | 'in' | 'out';
    /** 金额区间（分，含边界）；仅转账/红包，未知金额的行不满足区间。 */
    minAmountCents?: number;
    maxAmountCents?: number;
    /** 收藏类型过滤（未知类型归 other）。 */
    favoriteType?: 'all' | 'text' | 'image' | 'video' | 'file' | 'link' | 'other';
    /** 文件大类过滤。 */
    fileCategory?: 'all' | 'file' | 'image' | 'video';
    /** 文件排序：recent = 修改时间倒序，size = 体积倒序。 */
    fileOrder?: 'recent' | 'size';
    /** 文件体积区间（字节，含边界）。 */
    minSize?: number;
    maxSize?: number;
    /** 从消息分片解析支付卡片金额（仅工具路径开启）。 */
    resolveRecordMoney?: boolean;
}
/** 记录行的内部形状：在公开的 `UnifiedSearchRecord` 上补金额/方向/状态。 */
export interface UnifiedSearchRecordInternal extends UnifiedSearchRecord {
    /** 排序用的原始秒级时间（`time` 是格式化字符串）。 */
    timeSec?: number;
    /** 金额（分）；`null` = 已查但支付卡片没有金额。 */
    amountCents?: number | null;
    direction?: 'in' | 'out' | 'unknown';
    /** 人类可读状态（与「转账红包」面板一致：未验证的字段只展示原始值）。 */
    statusLabel?: string;
    /** 精确类型（公开字段 `kind` 是 string）。 */
    recordKind?: 'transfers' | 'redpackets' | 'revokes';
}
/** Contact names: remark > nick > username, plus category label. */
export declare function searchContacts(sink: DomainFailure[], decryptedDir: string, q: string, cap: number, username?: string): UnifiedSearchContact[];
/** 时间过滤条件：`from` = 当天 00:00，`to` = 当天 23:59:59（本地时区）。 */
export interface TimeRange {
    fromSec: number;
    toSec: number;
}
/** 严格校验 `YYYY-MM-DD`（拒绝 `2026-02-30`）。 */
export declare function validDay(value: string): boolean;
/**
 * 把 `YYYY-MM-DD` 转成时间过滤范围。
 *
 * 这里只接受严格格式；调用方（`searchUnified`）会先校验一次并返回
 * `unsupported_scope`，所以本函数不会把非法日期静默变成「不过滤」。
 */
export declare function dayRange(from: string, to: string): TimeRange;
/** Moments by author + content LIKE (or recent list when the query is empty). */
