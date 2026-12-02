/**
 * 原始行 → 对外消息（原 `messages.ts` 第 591–703 行）。
 *
 * 发送者归因（`real_sender_id` → Name2Id → wxid，空行是否等于本人）的**判据**在
 * `message-attribution.ts`，这里只负责把它接到每一行上。
 *
 * @module query/messages-rows
 */
import type { WechatMessage } from '../types.ts';
import type { RawMsgRow } from './messages-shards.ts';
export declare function toWechatMessages(rows: RawMsgRow[], talker: string, isGroup: boolean, contactNames: Map<string, string>, enterpriseNames?: ReadonlyMap<string, string>, selfUsername?: string): WechatMessage[];
/**
 * Incrementally fetch messages newer than a `(sort_seq, local_id)` watermark
 * (real-time polling). The composite cursor prevents duplicate `sort_seq`
 * values from skipping messages; omitting `afterLocalId` keeps the legacy
 * `sort_seq > after` behavior for old callers.
 * @param decryptedDir - decrypted data root.
 * @param talker - conversation username.
 * @param after - only rows at/after this sort_seq watermark are considered.
 * @param limit - max rows to return (default 200).
 * @param selfUsername - logged-in account wxid (see {@link queryMessages}).
 * @param afterLocalId - optional second cursor segment; when present, rows are
 *   fetched with `sort_seq > after OR (sort_seq = after AND local_id > afterLocalId)`.
 * @returns newer messages plus `hasMore` and the next `(cursor, cursorLocalId)`.
 */
