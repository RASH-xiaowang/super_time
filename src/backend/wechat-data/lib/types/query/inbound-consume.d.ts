import type { DatabaseSync } from './db-open.ts';
export type InboundConsumeState = 'task' | 'open';
export interface SeenInbound {
    chatUsername: string;
    localId: number;
    sortSeq: number;
}
/** 建消费队列表。可在每次打开任务库时重复调用。 */
export declare function ensureInboundConsumeSchema(db: DatabaseSync): void;
/** 任务命中这条消息。之后 AI 不能再领取。 */
export declare function claimInboundForTask(db: DatabaseSync, chatUsername: string, localId: number, sortSeq: number): void;
/**
 * 任务扫描结束后，把「每个已完善任务都已经看过、且没有任务领取」的消息放开给 AI。
 * 已是 `task` 的行不会被改回去。
 */
export declare function releaseInboundAfterTasks(decryptedDir: string, seen: readonly SeenInbound[]): void;
/**
 * AI 是否可以消费这条消息。
 *
 * 任务库打不开时返回 false：宁可这一拍不回复，也不要抢在任务前面。
 */
export declare function aiMayConsumeInbound(decryptedDir: string, chatUsername: string, localId: number, sortSeq: number): boolean;
/** 测试可读消费状态。库或行不存在时返回空串。 */
export declare function inboundConsumeState(decryptedDir: string, chatUsername: string, localId: number): InboundConsumeState | '';
