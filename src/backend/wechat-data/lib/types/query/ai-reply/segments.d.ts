/**
 * 允许分成下一条的最小长度，取这组对话里一句话的常见字数。
 * 可见的完整句子大约 16–24 个字，平均接近 20。
 */
export declare const CHAT_AI_REPLY_SEGMENT_MAX_UTF16 = 20;
/** @deprecated 与 {@link CHAT_AI_REPLY_SEGMENT_MAX_UTF16} 相同，保留给旧调用。 */
export declare const CHAT_AI_REPLY_PRIVATE_SEGMENT_MAX_UTF16 = 20;
export declare const CHAT_AI_REPLY_TEXT_MAX = 4000;
export declare const CHAT_AI_REPLY_MAX_SEGMENTS = 50;
/**
 * 按会话取分段上限。
 * @param _chatUsername - 保留参数，群聊不再使用更短的切段长度。
 * @returns 大约一句的字数；超过后可以在句末分成下一条。
 */
export declare function segmentLimitForChat(_chatUsername: string): number;
export interface ChatAiReplySourceRefParts {
    accountKey: string;
    chatUsername: string;
    createTime: number;
    localId: number;
    /** 第一条为 1；后续分段从 2 开始。 */
    segmentIndex: number;
    /** 去掉可选 `:segment:<n>` 后的基础幂等键。 */
    baseSourceRef: string;
}
export declare function parseChatAiReplySourceRef(value: string | undefined): ChatAiReplySourceRefParts | null;
export declare function chatAiReplySegmentSourceRef(baseSourceRef: string, segmentIndex: number): string;
/**
 * 换行、空行都并成一条再发送。没超过 cap 不切开；
 * 超过时才按句末标点切开，仍超长再硬切。不会拆开 emoji 的代理对。
 */
export declare function splitChatAiReplyText(text: string, limit?: number): string[];
