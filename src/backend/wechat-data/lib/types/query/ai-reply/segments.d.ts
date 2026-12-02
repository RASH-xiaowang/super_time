export declare const CHAT_AI_REPLY_SEGMENT_MAX_UTF16 = 20;
/**
 * @deprecated 与 {@link CHAT_AI_REPLY_SEGMENT_MAX_UTF16} 相同，保留给旧调用。
 */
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
 * 优先按空行分段，再按句末标点、次级标点和 UTF-16 安全硬切逐级降级。
 * 每段长度不超过 cap，且不会把 emoji 的代理对拆开。
 */
export declare function splitChatAiReplyText(text: string, limit?: number): string[];
