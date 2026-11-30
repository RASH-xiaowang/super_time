import type { ChatAiReplyLease } from './lease-store.ts';
import type { ChatAiReplyAnchor, ChatAiReplyScanDeps, ChatAiReplyState } from './types.ts';
import { type ChatAiReplyRunRef } from './runner-state.ts';
export declare function beginChatAiReplyRun(deps: ChatAiReplyScanDeps, state: ChatAiReplyState, anchor: ChatAiReplyAnchor, resumed: boolean, lease: ChatAiReplyLease, expectedRevision: number, options: {
    leaseMs: number;
    now: () => number;
    stale?: boolean;
}): Promise<ChatAiReplyRunRef | null>;
export declare function reserveChatAiReplyRun(deps: ChatAiReplyScanDeps, state: ChatAiReplyState, run: ChatAiReplyRunRef): Promise<'generate' | 'dispatch' | 'done'>;
/**
 * 生成被取消后的收口。
 *
 * 取消不是失败：模型已经流出的部分正文先写进 generation 快照（绝不补全消息
 * 列表、绝不投递），再按原因收口——会话已被新消息越过走 stale，设置 revision
 * 变了走 superseded；租约丢失时没有写入资格，直接结束本次执行。
 */
export declare function cancelAbortedChatAiReplyGeneration(deps: ChatAiReplyScanDeps, state: ChatAiReplyState, run: ChatAiReplyRunRef, text: string): Promise<boolean>;
