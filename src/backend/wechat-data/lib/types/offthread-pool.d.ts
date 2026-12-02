interface PoolOptions {
    file: string | URL;
    size: number;
    maxQueued: number;
    queueTimeoutMs: number;
    runTimeoutMs: number;
    idleTimeoutMs?: number;
    onSettled?: (timing: WorkerTiming) => void;
}
export interface WorkerTiming {
    name: string;
    threadId: number;
    queueMs: number;
    roundTripMs: number;
    computeMs?: number;
    ok: boolean;
}
type BundledWorkerEntry = 'offthread-read-worker.js' | 'offthread-compute-worker.js' | 'offthread-worker.js';
/** Only fixed, adjacent build outputs, never a runtime/user-supplied path. */
export declare function bundledWorkerFile(entry: BundledWorkerEntry): string | undefined;
export declare class StaleWorkerJob extends Error {
    constructor();
}
/** A lane owns its own bounded FIFO and threads. An accepted job is never retried inline. */
export declare class BoundedWorkerPool {
    private readonly options;
    private readonly slots;
    private readonly queue;
    private nextId;
    private closed;
    private completed;
    private failed;
    private last?;
    constructor(options: PoolOptions);
    stats(): {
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
    run<T>(name: string, args?: unknown, valid?: () => boolean): Promise<T>;
    private settle;
    private retire;
    private idle;
    private start;
    private pump;
    close(): Promise<void>;
}
export {};
