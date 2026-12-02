import type { ChatAiReplyMessageStatus, ChatAiReplyRecordSnapshot, ChatAiReplyScanDeps, ChatAiReplySegmentSnapshot, ChatAiReplyState } from './types.ts';
import type { ChatAiReplyRunRef } from './runner-state.ts';
type SegmentReadResult = {
    ok: true;
    segments: ChatAiReplySegmentSnapshot[];
    grouped: boolean;
} | {
    ok: false;
    error: string;
};
export declare function readSegmentsForRun(deps: ChatAiReplyScanDeps, run: ChatAiReplyRunRef, fallback: ChatAiReplyRecordSnapshot): Promise<SegmentReadResult>;
export interface SegmentProblem {
    index: number;
    error: string;
    uncertain: boolean;
}
export declare function segmentProblemOf(segments: ChatAiReplySegmentSnapshot[]): SegmentProblem | null;
export declare function failSegmentsAfter(deps: ChatAiReplyScanDeps, state: ChatAiReplyState, run: ChatAiReplyRunRef, segments: ChatAiReplySegmentSnapshot[], failedIndex: number, error: string, failureKind?: string): Promise<void>;
export declare function isAcceptedStatus(status: ChatAiReplyMessageStatus): boolean;
/**
 * 把分段失败收口成一次「run 失败」。
 *
 * 原在 `runner-pipeline.ts` 的 276–289 行；拆分后 `pipeline-cancel` 与 `pipeline-fail`
 * 都要它，所以随 {@link failSegmentsAfter} 放在同一份里（同一族职责）。
 */
export declare function settleSegmentFailure(deps: ChatAiReplyScanDeps, state: ChatAiReplyState, run: ChatAiReplyRunRef, segments: ChatAiReplySegmentSnapshot[], failedIndex: number, error: string, opDetail: string, failureKind?: string): Promise<boolean>;
/**
 * 把 run 摊成消息列表预约请求（原 `runner-pipeline.ts` 第 355–380 行）。
 *
 * 放在底座而不是 `pipeline-reserve`：`pipeline-cancel` 也要它，而 cancel 与 reserve
 * 之间不能有值 import（会成环）。
 */
export declare function reservationInputForRun(state: ChatAiReplyState, run: ChatAiReplyRunRef): Parameters<ChatAiReplyScanDeps['reserveReply']>[0];
export {};
