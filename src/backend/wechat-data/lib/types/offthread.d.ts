import { type ReadJobName } from './offthread-reads.ts';
import type { WordCloudShardJob, WordCloudShardResult } from './query/wordcloud-shard.ts';
export declare function captureReadScope(dir: string): {
    key: string;
    isSameAccount: () => boolean;
    isCurrent: () => boolean;
};
/** Only allowlisted queries can use these two lanes. The only fallback occurs before admission. */
export declare function runRead<T>(name: ReadJobName, args: {
    decrypted: string;
} & Record<string, unknown>): Promise<T>;
/** Pilot: cold, substantial shards only; do not make Windows contention the default. */
export declare function wordCloudShardScheduler(): ((job: WordCloudShardJob) => Promise<WordCloudShardResult>) | undefined;
/** Local diagnostics only, never a Remote method. Does not include args, paths or result content. */
export declare function offthreadWorkerStats(): {
    interactive: {
        fallback: number;
        active: number;
        queued: number;
        threads: number;
        completed: number;
        failed: number;
        last: {
            name: string;
            threadId: number;
            queueMs: number;
            roundTripMs: number;
            computeMs?: number;
            ok: boolean;
        } | undefined;
    };
    analysis: {
        fallback: number;
        active: number;
        queued: number;
        threads: number;
        completed: number;
        failed: number;
        last: {
            name: string;
            threadId: number;
            queueMs: number;
            roundTripMs: number;
            computeMs?: number;
            ok: boolean;
        } | undefined;
    };
    compute: {
        fallback: number;
        active: number;
        queued: number;
        threads: number;
        completed: number;
        failed: number;
        last: {
            name: string;
            threadId: number;
            queueMs: number;
            roundTripMs: number;
            computeMs?: number;
            ok: boolean;
        } | undefined;
    };
    scan: {
        fallback: number;
        active: number;
        queued: number;
        threads: number;
        completed: number;
        failed: number;
        last: {
            name: string;
            threadId: number;
            queueMs: number;
            roundTripMs: number;
            computeMs?: number;
            ok: boolean;
        } | undefined;
    };
};
export declare function closeOffthreadWorkers(): Promise<void>;
