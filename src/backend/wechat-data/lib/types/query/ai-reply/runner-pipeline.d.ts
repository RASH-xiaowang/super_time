import type { ChatAiReplyScanDeps, ChatAiReplyState } from './types.ts';
import { type ChatAiReplyRunRef } from './runner-state.ts';
export declare function dispatchChatAiReply(deps: ChatAiReplyScanDeps, state: ChatAiReplyState, run: ChatAiReplyRunRef, isCancelled: () => boolean): Promise<boolean>;
export declare function saveAndDispatchChatAiReply(deps: ChatAiReplyScanDeps, state: ChatAiReplyState, run: ChatAiReplyRunRef, isCancelled: () => boolean): Promise<boolean>;
export { beginChatAiReplyRun, reserveChatAiReplyRun } from './pipeline-reserve.ts';
export { cancelStaleChatAiReplyRun, cancelSupersededChatAiReplyRun } from './pipeline-cancel.ts';
export { failChatAiReplyRun } from './pipeline-fail.ts';
