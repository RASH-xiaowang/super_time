export declare function runScan<T>(name: string, args?: unknown): Promise<T>;
export declare function scanWorkerStats(): {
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
export declare function closeScanWorkers(): Promise<void>;
