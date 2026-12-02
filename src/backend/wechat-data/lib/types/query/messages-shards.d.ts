/**
 * 分片定位与行读取（原 `messages.ts` 第 239–590 行里与 DB 打交道的那一半）。
 *
 * 「消息表在哪个 `message_<n>.db` / `biz_message_<n>.db` 分片里」这件事只在这里回答一次：
 * 五个查询入口（新消息、分页、按 localId、按 serverId、批量 create_time）共用它。
 *
 * @module query/messages-shards
 */
import { DatabaseSync } from './db-open.ts';
import type { MessagesSnapshot } from '../types.ts';
import { type ChatIdentity } from './message-identity.ts';
export declare function msgTableName(username: string): string;
/** Identity fields returned with every message snapshot. */
export declare function chatIdentityFields(identity: ChatIdentity): Pick<MessagesSnapshot, 'canonicalUsername' | 'chatDisplayName' | 'chatType'>;
/** Empty snapshot for a legacy hash that no current shard can resolve. */
export declare function unresolvedChatSnapshot(identity: ChatIdentity): MessagesSnapshot;
/** One raw message row from a shard. */
export interface RawMsgRow {
    localId: number;
    sortSeq: number;
    localType: number;
    isSender: number;
    createTime: number;
    senderUsername: string;
    /**
     * Name2Id 存在该 rowid、user_name 为空，**且本分片没有显式的「我」行** ——
     * 只有这种组合才是 WeChat 4.x 的「登录账号」标记（判据见 `shardMarksSelfWithEmptyRow`）。
     */
    name2IdEmptySelf?: boolean;
    /** 本分片 Name2Id 的全部账号（用于校验正文里的发送者前缀，见 `senderFromContent`）。 */
    knownSenders?: ReadonlySet<string>;
    content: Buffer;
    realSenderId?: number;
    serverId?: string;
    /** `source` 列原文（`<msgsource>`，zstd 压缩）——群 @ 提及与签名在这里。 */
    source?: Buffer;
}
/** A shard database that contains the talker's table. */
export interface MsgShard {
    db: DatabaseSync;
    file: string;
    cols: Set<string>;
    name2id: Map<number, string>;
}
/**
 * 已删除：原先在分片 Name2Id 解析不到 real_sender_id 时，回退去查
 * message_resource.db 的 SenderName2Id。
 *
 * 这是错的：real_sender_id 是【分片自身 Name2Id 的 rowid】，而 SenderName2Id
 * 是 message_resource.db 自己的 id 空间。实测（本机真实数据）：
 *   - 两个空间同时存在的 719 个 id，**100% 指向不同的人**；
 *   - 分片 Name2Id 每库只有 1 行空串（message_0 的 rowid 40、message_1 的 rowid 6），
 *     但引用它们的消息有 **8,422 条（占全部消息 6%）**，原先全部被安上了错误人名；
 *   - 更糟的是 r.senderUsername 被填了值后，toWechatMessages 里更可靠的
 *     「内容 wxid_xxx:\n 前缀」解析永远轮不到。
 *
 * 现在解析不到就留空：由内容前缀兜底，或由界面显示为未知发送者。
 */
/**
 * 一条待解析的「未读起点」：会话 + `unread_first_msg_srv_id` 的字符串形式。
 */
export interface MsgServerIdLookup {
    /** 会话 username（`WechatSession.username` 的别名；决定 Msg_ 表名与所在分片）。 */
    talker: string;
    /** server_id 的**字符串**形式（SQL 侧 CAST 成 TEXT 比对，见下）。 */
    serverId: string;
}
/**
 * 批量解析「未读从什么时候开始」（第 67 轮，P2：会话未读 N+1）。
 *
 * 旧实现让 `querySessions` 对最多 80 个未读会话逐个调用
 * {@link msgCreateTimeByServerId}，每次都要把**全部**消息分片打开一遍
 * （`withShards` 按表过滤后仍要 open/close 每个含该表的分片）。会话一多，
 * 分片打开次数 = 未读会话数 × 分片数，而且每次查询都只能按
 * `CAST(server_id AS TEXT) = ?` 扫单表、用不上索引（int64 的 server_id 无法直接绑定）。
 *
 * 这里改成：
 *   ① 分片目录只遍历一次，**每个分片只 open 一次**；
 *   ② 同一分片内按表分组，用 `IN (?, ?, …)` 一次取回多行；
 *   ③ 同一张表出现在多个分片时按 catalog 顺序依次尝试，保留旧语义
 *      （第一个 `create_time > 0` 的命中生效）；某分片读失败也只跳过该分片。
 *
 * ⚠️ `server_id` 是 int64：SQL 侧必须 `CAST(server_id AS TEXT)` 比对，否则读出来就
 * `ERR_OUT_OF_RANGE`；同时这也兼容老库里 `server_id` 存成 TEXT 的分片。
 *
 * @param decryptedDir - decrypted root.
 * @param lookups - 按调用方顺序给出的待解析项。
 * @returns 与 `lookups` 等长的数组；解析不到（或无效项）为 `null`。
 */
export declare function msgCreateTimesByServerIds(decryptedDir: string, lookups: ReadonlyArray<MsgServerIdLookup>): Array<number | null>;
/**
 * 用 server_id 反查一条消息的 create_time（第 67 轮）。
 *
 * 用途：`SessionTable.unread_first_msg_srv_id` 指向该会话**最早的一条未读**，
 * 把它换成时间就能显示「未读 48 条 · 最早 2 小时前」，比光一个数字更能判断该先看哪个。
 * 实测本机 41 个未读会话里 39 个能解析（另 2 个 srv_id=0，是合成会话）。
 *
 * 单条查询保留为批量的薄包装：`querySessions` 已改走
 * {@link msgCreateTimesByServerIds}，这里的实现与批量路径共享「分片只开一次」的语义。
 * @param decryptedDir - decrypted root.
 * @param talker - 会话 username（决定 Msg_ 表名与所在分片）。
 * @param serverId - server_id 的**字符串**形式。
 * @returns create_time（epoch 秒），解析不到返回 null。
 */
export declare function msgCreateTimeByServerId(decryptedDir: string, talker: string, serverId: string): number | null;
/**
 * 打开一批消息分片，把连接交给回调使用，并在回调返回/抛错后无条件关闭。
 *
 * 打开失败的分片直接跳过；句柄所有权不跨出这个 helper，调用点不用再各写一遍
 * `finally` 循环关闭。
 */
export declare function withShards<T>(decryptedDir: string, table: string, fn: (shards: MsgShard[]) => T): T;
/**
 * Query one shard page (keyset by sort_seq, falling back to local_id).
 * @param shard - shard with the talker table.
 * @param table - Msg table name.
 * @param cursor - smallest sort_seq already loaded (exclusive), or undefined for the newest page.
 * @param limit - max rows from this shard.
 * @returns raw rows in descending order.
 */
export declare function queryShardRows(shard: MsgShard, table: string, cursor: number | undefined, limit: number, cursorLocalId?: number, self?: string): RawMsgRow[];
/**
 * Shared shard row query: newest-page / older-page / newer-than-after.
 *
 * ⚠️ 只靠 sort_seq 分页会**静默丢消息**：sort_seq 存在重复值（本机 235 张
 * Msg_ 表中 14 张有重复，最严重的一张 65,035 行漏 39 条），当分页边界恰好落在
 * 重复值上时，`WHERE sort_seq < cursor` 会跳过与边界同值的其余行。
 * 因此额外接受 `cursorLocalId`，改用复合游标
 * `sort_seq < c OR (sort_seq = c AND local_id < l)`，并给 ORDER BY 补上
 * local_id 兜底以保证页边界确定。增量方向同理：传 `afterLocalId` 时用
 * `sort_seq > c OR (sort_seq = c AND local_id > l)`。未传游标第二段时保持
 * 原行为（向后兼容）。
 */
export declare function queryShardRowsWith(shard: MsgShard, table: string, cursor: number | undefined, after: number | undefined, limit: number, ascending: boolean, cursorLocalId?: number, upTo?: {
    order: number;
    localId: number;
}, afterLocalId?: number, self?: string): RawMsgRow[];
/** Shared SELECT list for message rows; older shards get safe fallbacks. */
export declare function rawColumnSelection(shard: MsgShard): string;
/** Map one SQLite row to the shard-neutral shape consumed by the parser. */
export declare function rawMsgRow(shard: MsgShard, row: Record<string, unknown>, sel: (column: string, fallback: string) => string, self?: string): RawMsgRow;
/**
 * Map raw rows to WechatMessage (decode + parse + sender/is_self resolution).
 * @param rows - raw rows in display order.
 * @param talker - conversation username.
 * @param isGroup - whether the talker is a chatroom.
 * @param contactNames - username -> display-name map.
 * @param selfUsername - logged-in account wxid (empty => private heuristic).
 * @returns the mapped messages.
 */
