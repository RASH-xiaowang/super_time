/**
 * Message queries over st_control's decrypted message DBs (wechat 4.x).
 * Each talker's messages live in a `Msg_<md5(username)>` table spread across
 * message_<n>.db / biz_message_<n>.db shards; the shard is located by scanning
 * for the table.
 *
 * Sender identity mirrors st_control: `real_sender_id` is an internal rowid
 * resolved through each shard's Name2Id table (rowid -> wxid); when that is
 * empty the content `wxid_xxx:\n` prefix is used. `is_self` is computed
 * (the raw `is_sender` column does not exist in wechat 4.x) by comparing the
 * sender with the logged-in account wxid. An empty Name2Id row only means the
 * logged-in account when the shard has no explicit row for it — see
 * `message-attribution.ts#shardMarksSelfWithEmptyRow`.
 *
 * Pagination is keyset-based on `sort_seq` (the millisecond-level stable
 * order key), matching st_control: newer messages have a larger sort_seq, and
 * the next page cursor is the smallest sort_seq of the current page. Sorting
 * by `create_time` + OFFSET is unstable — many WeChat 4.x rows share a
 * second-precision create_time, so OFFSET pages silently skip/duplicate rows.
 * `message_content` may be zstd-compressed (magic 0x28B52FFD) or GBK; both
 * are decoded here so text/rich parsing sees the real content.
 *
 * ## 2026-11-29：拆成 4 份（M21 单文件 ≤1000 行）
 *
 *   · `messages-decode`  类型归一 + 内容解码（纯函数，零表访问）
 *   · `messages-shards`  分片定位与行读取（唯一知道「表在哪个 db」的地方）
 *   · `messages-rows`    原始行 → 对外消息（发送者归因、企业消息展开）
 *   · 本文件              五个查询入口
 *
 * @module query/messages
 */
import type { MessagesSnapshot, WechatMessage } from '../types.ts';
import { decodeBlobText, msgText, msgTypeLabel, normalizeMsgType } from './messages-decode.ts';
/**
 * 打开一批消息分片，把连接交给回调使用，并在回调返回/抛错后无条件关闭。
 *
 * 打开失败的分片直接跳过；句柄所有权不跨出这个 helper，调用点不用再各写一遍
 * `finally` 循环关闭。
 */
export declare function queryNewMessages(decryptedDir: string, 
/** 会话微信 ID —— 同一个概念的正名见 `WechatSession.username`（P3-6：问答链沿用库里更早的列名）。 */
talker: string, after: number, limit?: number, selfUsername?: string, afterLocalId?: number): MessagesSnapshot;
/**
 * Read one talker's messages (keyset pagination across all shards).
 * @param decryptedDir - decrypted data root.
 * @param talker - conversation username.
 * @param limit - max rows (per page).
 * @param cursor - previous page's smallest sort_seq (exclusive), or undefined for the newest page.
 * @param selfUsername - logged-in account wxid (used to mark own messages);
 *   when empty, a private-chat heuristic compares the sender against the talker.
 * @param cursorLocalId - 上一页最后一行的 local_id。与 cursor 组成复合游标，
 *   用于消除 sort_seq 重复导致的分页丢消息；不传则退回只按 sort_seq 分页。
 * @param beforeLocalId - optional target local id. When present, the page ends at
 *   this message (inclusive), so jumping to an old quote does not require paging
 *   through the entire conversation.
 * @returns the messages snapshot.
 */
export declare function queryMessages(decryptedDir: string, 
/** 会话微信 ID —— 同一个概念的正名见 `WechatSession.username`（P3-6：问答链沿用库里更早的列名）。 */
talker: string, limit?: number, cursor?: number, selfUsername?: string, cursorLocalId?: number, beforeLocalId?: number): MessagesSnapshot;
/** 「截至某条消息」的消息窗口；`found=false` 表示目标已不在当前解密快照里。 */
export interface MessageAtOrBeforeSnapshot {
    messages: WechatMessage[];
    found: boolean;
}
/**
 * Read a bounded message window ending at a specific local message.
 *
 * 推荐回复原先固定读会话最新 20 条；分析面板选中历史消息时，候选会错答最新一句。
 * 这里按 `local_id` 找到目标的全局排序键，再取 `(sort_seq, local_id) <= 目标`
 * 的最后一页，因此无论目标多旧都只读取当前会话，且不会越过目标看到后续消息。
 * @param decryptedDir - 解密数据根。
 * @param localId - 目标消息在当前会话内的 local_id。
 * @param limit - 窗口最多包含多少条消息（含目标）。
 * @param selfUsername - 登录账号 wxid，用于区分「我」和对方/群成员。
 * @param talker - 会话 `WechatSession.username` 的别名（范围边界）。
 * @returns 按时间正序的消息窗口与目标是否存在。
 */
export declare function queryMessagesAtOrBefore(decryptedDir: string, talker: string, localId: number, limit?: number, selfUsername?: string): MessageAtOrBeforeSnapshot;
/** Result of locating one message by its conversation-scoped local id. */
export interface MessageByLocalIdResult {
    found: boolean;
    message?: WechatMessage;
    error?: string;
}
/**
 * Locate one message by `(username, local_id)` without scanning every chat.
 *
 * Attachment export must derive the file name, size, MD5 and creation time from
 * the message itself; taking those values from renderer props would let a stale
 * or forged card point at another conversation's same-name file. WeChat 4.x
 * often keeps the same local id in more than one message shard. Those copies
 * are the same message, so the newest non-empty row is used instead of refusing
 * the export.
 * @param decryptedDir - decrypted data root.
 * @param talker - conversation username or legacy message-table reference.
 * @param localId - conversation-scoped message id.
 * @param selfUsername - optional logged-in account for sender normalization.
 * @returns the canonical parsed message, or an explicit lookup failure.
 */
export declare function queryMessageByLocalId(decryptedDir: string, 
/** 会话微信 ID —— 正名见 `WechatSession.username`。 */
talker: string, localId: number, selfUsername?: string): MessageByLocalIdResult;
/**
 * Resolve one message by its server_id (merged chat-log nested pointers and
 * quoted-message jumps). With `talker`, the lookup is scoped to that
 * conversation and resolves every message type. Without it, the historical
 * behavior is preserved: scan every message table and only resolve type-49
 * appmsg cards.
 *
 * **带签名缓存**（M11）：本机实测「命中」中位 1.8–3.8ms，而**未命中**要 77–80ms —— 它是两轮
 * 扫描（先按整型走 `server_id` 覆盖索引，再对未命中的整轮 `CAST(server_id AS TEXT)` 全表扫，
 * 本机 4 个分片共 304 张 `Msg_` 表 ⇒ 最坏 2432 次查询）。
 *
 * 收益范围要说准（复审纠正过我的说法）：`cachedBySig` 的 maxAge **从写入计时、不是从访问计时**，
 * 所以真正省掉的是「**5 秒内**的重复」——双击、重渲染、失败重试这一类；而「用户点了没找到 →
 * 等同步完成再点」的间隔通常 > 5s（实时同步 tick ≈10s），**那一次仍要重新扫**。
 * 失效按分片目录签名（任一分片被原子替换就变），所以同步落地后不会返回旧结论
 * —— 这条只对「同步走 rename 替换」成立：签名是 mtime+size 指纹，理论上保住时间戳的写入者
 * 可以击穿它（与仓库其它 `cachedBySig` 条目同款限制，非本处新引入）。
 * @param decryptedDir - decrypted data root.
 * @param serverId - server_id as string (may exceed 2^53).
 * @param talker - optional conversation username for a scoped, all-type lookup.
 * @param selfUsername - optional logged-in account for sender normalization.
 * @returns found flag plus the parsed message (when found).
 */
export declare function queryMessageByServerId(decryptedDir: string, serverId: string, 
/** 会话微信 ID —— 正名见 `WechatSession.username`。 */
talker?: string, selfUsername?: string): Promise<{
    found: boolean;
    message?: WechatMessage;
}>;
export { decodeBlobText, msgText, msgTypeLabel, normalizeMsgType };
export { msgCreateTimeByServerId, msgCreateTimesByServerIds } from './messages-shards.ts';
export { richPlaceholder } from './parse.ts';
export type { MsgServerIdLookup } from './messages-shards.ts';
