import { type WordCloudShardJob, type WordCloudShardResult } from './wordcloud-shard.ts';
export interface WordCloudOptions {
    scope?: 'global' | 'chat' | 'moments';
    username?: string;
    year?: number;
    limit?: number;
}
export interface WordCloudWord {
    text: string;
    count: number;
}
export interface WordCloudResult {
    words: WordCloudWord[];
    scanned: number;
    /**
     * 这次是**被取消**的（`scanned` 只覆盖扫完的那一部分）—— W2-9.4。
     *
     * 取消不抛错：用户是自己切换了年份/会话，不该看到一句红色报错。
     * 界面据此**不写**这份结果（它是半成品），而调用方拿它去比缓存时也据此拒写。
     */
    canceled?: boolean;
}
export type WordCloudShardScheduler = (job: WordCloudShardJob) => Promise<WordCloudShardResult>;
export interface WordCloudExecutionOptions {
    scheduleShard?: WordCloudShardScheduler;
    signal?: AbortSignal;
    /** Optional host guard for account, root and snapshot generation changes. */
    isCurrent?: () => boolean;
    /** Stable account/reset identity, excluding live revisions (which use file signatures). */
    cacheScope?: string;
}
/** Compute/copy a word cloud for the requested scope, keeping the 30s signature cache. */
export declare function queryWordCloud(decryptedDir: string, options?: WordCloudOptions, execution?: WordCloudExecutionOptions): Promise<WordCloudResult>;
