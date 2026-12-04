import { redactWebhookEndpoint, redactWebhookSecrets, trimText } from '../net/webhook-endpoint.ts';
import type { RetryFetch } from '../net/fetch-retry.ts';
import type { MessageListWebhookJob, MessageListWebhookProbe } from '../types.ts';
export interface MessageListWebhookDeps {
    fetchImpl?: RetryFetch;
}
export declare function errorText(e: unknown): string;
export { redactWebhookEndpoint, redactWebhookSecrets, trimText };
export declare function safeErrorText(value: string, webhookUrl: string): string;
/** 只保留主机和端口，避免把 webhook 令牌写进失败原因。 */
export declare function webhookHostPort(rawUrl: string): string;
/**
 * 发送前先看端口能不能连上。
 *
 * 连不上就还没把请求发出去，不能记成「已发送未确认」——那会让人以为微信里可能已经有这条消息。
 */
export declare function outboundPortOpen(rawUrl: string, timeoutMs?: number): Promise<boolean>;
/** Remote job ids must remain conservative ASCII identifiers. */
export declare function safeWebhookJobId(value: unknown): string;
/** GET health check against an address already stored on a record or rule. */
export declare function probeMessageListWebhook(decryptedDir: string, input: {
    recordId?: number;
    ruleId?: number;
}, deps?: MessageListWebhookDeps): Promise<MessageListWebhookProbe>;
/**
 * Query an asynchronous job using the stored job id or the same strictly
 * validated id supplied by the caller.
 */
export declare function queryMessageListWebhookJob(decryptedDir: string, input: {
    recordId: number;
    jobId?: string;
}, deps?: MessageListWebhookDeps): Promise<MessageListWebhookJob>;
