import { type OverviewResult } from './overview-types.ts';
/**
 * Aggregate the overview stats.
 * @param decryptedDir - decrypted data root.
 * @returns the overview result.
 */
export declare function queryOverview(decryptedDir: string): Promise<OverviewResult>;
