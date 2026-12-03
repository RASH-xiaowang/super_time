/**
 * AI 回复的生成重试。
 *
 * 模型偶发返回空正文或网络抖动时，同一条回复再试两次，避免客户连续看到沉默。
 * 取消、以及明显不是临时故障的错误，不重复扣费。
 */
import type { ChatAiReplyGenerateFn } from './generator.ts';
import type { ChatAiReplyGenerationResult } from './types.ts';
/** 含第一次在内最多调用几次。 */
export declare const CHAT_AI_REPLY_GENERATE_ATTEMPTS = 3;
/** 第 2、3 次调用前的等待（毫秒）。 */
export declare const CHAT_AI_REPLY_RETRY_DELAYS_MS: readonly [500, 1200];
/**
 * 这次失败再试一次有没有意义。
 *
 * 空正文和网络/超时/工具中断可以再试。配置错误、上下文为空这类再试也还是失败。
 */
export declare function generationFailureIsRetryable(error: string): boolean;
/** 可被取消的等待。信号已中止时立刻返回。 */
export declare function delayGenerationRetry(ms: number, signal: AbortSignal | undefined): Promise<void>;
/**
 * 调用生成器，空正文和可重试错误会再试。
 *
 * 成功或取消立即返回。用尽次数后返回最后一次失败，并在错误里写上重试次数。
 */
export declare function generateReplyWithRetry(generate: ChatAiReplyGenerateFn, input: Parameters<ChatAiReplyGenerateFn>[0], options?: {
    attempts?: number;
    delays?: readonly number[];
    sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
    onRetry?: (attempt: number, error: string) => void;
}): Promise<ChatAiReplyGenerationResult>;
