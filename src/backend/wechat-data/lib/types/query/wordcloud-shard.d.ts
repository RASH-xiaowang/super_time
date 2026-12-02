import { type EntityMatcher } from './word-match.ts';
/** Internal worker payload. Never send message rows or a mutable matcher across threads. */
export interface WordCloudShardJob {
    path: string;
    table: string | null;
    start: number;
    end: number;
    entityNames: readonly string[];
    cancelFlag?: SharedArrayBuffer;
}
export type WordCloudShardResult = {
    status: 'ok';
    counts: Map<string, number>;
    scanned: number;
} | {
    status: 'skipped' | 'canceled' | 'overflow';
};
export declare const MAX_SHARD_ENTITY_NAMES = 8192;
export declare function decodeWordCloudText(v: unknown): string;
interface ShardScanOptions {
    yieldRows: number;
    yieldChars: number;
    maxWords?: number;
}
type ShardScan = {
    status: 'ok';
    scanned: number;
} | {
    status: 'skipped' | 'overflow';
};
/**
 * Stream one read-only shard, in SQLite's existing table/row order. The serial
 * caller yields to the loop at checkpoints; the worker polls its cancellation
 * flag there. `counts` preserves first-seen order for the final stable sort.
 */
export declare function scanWordCloudShard(job: Pick<WordCloudShardJob, 'path' | 'table' | 'start' | 'end'>, counts: Map<string, number>, matcher: EntityMatcher, options: ShardScanOptions): Generator<number, ShardScan, void>;
/** Worker-only entry: no writes, raw body transfers, pruning, or top-N. */
export declare function executeWordCloudShard(job: WordCloudShardJob): WordCloudShardResult;
export {};
