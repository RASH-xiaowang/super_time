/**
 * 分片定位与行读取（原 `messages.ts` 第 239–590 行里与 DB 打交道的那一半）。
 *
 * 「消息表在哪个 `message_<n>.db` / `biz_message_<n>.db` 分片里」这件事只在这里回答一次：
 * 五个查询入口（新消息、分页、按 localId、按 serverId、批量 create_time）共用它。
 *
 * @module query/messages-shards
 */
import { DatabaseSync } from './db-open.ts'
import type { MessagesSnapshot } from '../types.ts'
import { shardCatalog } from './meta.ts'
import { messageTableName, resolveChatIdentity, type ChatIdentity } from './message-identity.ts'
import { knownSendersOf, shardMarksSelfWithEmptyRow } from './message-attribution.ts'
import { cellBytes, decodeBlobText } from './messages-decode.ts'

/** int64 的边界（`server_id` 是 SQLite INTEGER，超界时 `BigInt` 仍在但绑定会溢出）。 */
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

/**
 * 把十进制字符串安全转成 `bigint`；转不了或超 int64 时返回 `null`（调用方退回文本路径）。
 *
 * 为什么不用 `Number`：`server_id` 是 int64，本机实测 `3688459477803949` 这类值超出
 * `Number.MAX_SAFE_INTEGER`，`node:sqlite` 读成 number 会直接抛 `ERR_OUT_OF_RANGE`；
 * 而把字符串 `Number()` 后绑定会**静默丢精度** ⇒ 查不到那一条（比慢更糟）。
 * @param text - 十进制整数字符串。
 * @returns 可安全绑定的 bigint，或 null。
 */
function safeBigInt(text: string): bigint | null {
  try {
    const v = BigInt(text)
    return v >= INT64_MIN && v <= INT64_MAX ? v : null
  } catch {
    return null
  }
}

export function msgTableName(username: string): string {
  return messageTableName(username)
}

/** Identity fields returned with every message snapshot. */
export function chatIdentityFields(identity: ChatIdentity): Pick<MessagesSnapshot, 'canonicalUsername' | 'chatDisplayName' | 'chatType'> {
  return {
    canonicalUsername: identity.username,
    chatDisplayName: identity.displayName,
    chatType: identity.type,
  }
}

/** Empty snapshot for a legacy hash that no current shard can resolve. */
export function unresolvedChatSnapshot(identity: ChatIdentity): MessagesSnapshot {
  return { messages: [], total: 0, ...chatIdentityFields(identity) }
}

/** One raw message row from a shard. */
export interface RawMsgRow {
  localId: number
  sortSeq: number
  localType: number
  isSender: number
  createTime: number
  senderUsername: string
  /**
   * Name2Id 存在该 rowid、user_name 为空，**且本分片没有显式的「我」行** ——
   * 只有这种组合才是 WeChat 4.x 的「登录账号」标记（判据见 `shardMarksSelfWithEmptyRow`）。
   */
  name2IdEmptySelf?: boolean
  /** 本分片 Name2Id 的全部账号（用于校验正文里的发送者前缀，见 `senderFromContent`）。 */
  knownSenders?: ReadonlySet<string>
  content: Buffer
  realSenderId?: number
  serverId?: string
  /** `source` 列原文（`<msgsource>`，zstd 压缩）——群 @ 提及与签名在这里。 */
  source?: Buffer
}

/** A shard database that contains the talker's table. */
export interface MsgShard {
  db: DatabaseSync
  file: string
  cols: Set<string>
  name2id: Map<number, string>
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
  talker: string
  /** server_id 的**字符串**形式（SQL 侧 CAST 成 TEXT 比对，见下）。 */
  serverId: string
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
export function msgCreateTimesByServerIds(
  decryptedDir: string,
  lookups: ReadonlyArray<MsgServerIdLookup>,
): Array<number | null> {
  const out: Array<number | null> = lookups.map(() => null)
  if (lookups.length === 0) return out
  type Pending = { index: number; table: string; serverId: string }
  const pending: Pending[] = []
  for (let i = 0; i < lookups.length; i += 1) {
    const entry = lookups[i]
    if (entry === undefined) continue
    const { talker, serverId } = entry
    if (!talker || !serverId || serverId === '0') continue
    const identity = resolveChatIdentity(decryptedDir, talker)
    if (!identity.username) continue
    pending.push({ index: i, table: msgTableName(identity.username), serverId })
  }
  if (pending.length === 0) return out

  // 按 catalog 顺序访问分片：这与旧实现「逐个 withShards、命中即 return」的优先级一致。
  let remaining = pending
  for (const shard of shardCatalog(decryptedDir)) {
    if (remaining.length === 0) break
    const onShard = remaining.filter((item) => shard.tables.has(item.table))
    if (onShard.length === 0) continue
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(shard.file, { readOnly: true })
      // 同一分片里按表分组，每张表一条 IN 查询，拼成一条 UNION ALL（分片内只查一次）。
      const byTable = new Map<string, Pending[]>()
      for (const item of onShard) {
        const list = byTable.get(item.table)
        if (list) list.push(item)
        else byTable.set(item.table, [item])
      }
      const arms: string[] = []
      const args: Array<string | bigint> = []
      for (const [table, items] of byTable) {
        // 2026-11-30 W3/BQ-6：`server_id` 上微信自带 `<表>_SERVERID` 索引，但
        // `WHERE CAST(server_id AS TEXT) IN (…)` 用不上它 —— `EXPLAIN QUERY PLAN` 是
        // `SCAN <表>`，而按整型绑定是 `SEARCH <表> USING INDEX …_SERVERID (server_id=?)`。
        // 本机实测（80 项）15.41ms，对照索引命中 `get` 0.020ms ⇒ 约 6× 差价。
        //
        // 改成**双路兜底**：能安全转成 bigint 的走整型绑定（命中索引），
        // 转不了的（非十进制 / 超出 int64）退回原来的 CAST 文本路径 —— 两条路的
        // 返回口径完全一致（都是 `(tbl, sid 文本, ct 文本)`），只是查询方式不同。
        //
        // 为什么用 `bigint` 而不是 `Number`：`server_id` 是 int64，本机实测
        // `3688459477803949` 这类值在 `Number` 里会丢精度（`node:sqlite` 甚至直接抛
        // `ERR_OUT_OF_RANGE`）。`bigint` 是唯一能无损绑定 int64 的类型。
        const numeric: Array<{ item: Pending; value: bigint }> = []
        const textual: Pending[] = []
        for (const item of items) {
          const asBig = /^-?\d+$/.test(item.serverId) ? safeBigInt(item.serverId) : null
          if (asBig === null) textual.push(item)
          else numeric.push({ item, value: asBig })
        }
        if (numeric.length > 0) {
          arms.push(
            `SELECT '${table}' AS tbl, CAST(server_id AS TEXT) AS sid, CAST(create_time AS TEXT) AS ct`
            + ` FROM "${table}" WHERE server_id IN (${numeric.map(() => '?').join(', ')})`,
          )
          for (const n of numeric) args.push(n.value)
        }
        if (textual.length > 0) {
          arms.push(
            `SELECT '${table}' AS tbl, CAST(server_id AS TEXT) AS sid, CAST(create_time AS TEXT) AS ct`
            + ` FROM "${table}" WHERE CAST(server_id AS TEXT) IN (${textual.map(() => '?').join(', ')})`,
          )
          for (const item of textual) args.push(item.serverId)
        }
      }
      const rows = db.prepare(arms.join(' UNION ALL ')).all(...args) as Array<Record<string, unknown>>
      const byKey = new Map<string, Pending[]>()
      for (const item of onShard) {
        const key = item.table + '\u0000' + item.serverId
        const list = byKey.get(key)
        if (list) list.push(item)
        else byKey.set(key, [item])
      }
      for (const row of rows) {
        const ct = Number(row['ct'] ?? 0)
        if (!(ct > 0)) continue
        const matches = byKey.get(String(row['tbl'] ?? '') + '\u0000' + String(row['sid'] ?? ''))
        if (matches === undefined) continue
        for (const item of matches) {
          if (out[item.index] === null) out[item.index] = ct
        }
      }
    } catch {
      // 该分片读失败：跳过它，未命中的条目继续在后面的分片里找（与 withShards 一致）。
    } finally {
      try { db?.close() } catch { /* already closed */ }
    }
    remaining = remaining.filter((item) => out[item.index] === null)
  }
  return out
}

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
export function msgCreateTimeByServerId(decryptedDir: string, talker: string, serverId: string): number | null {
  return msgCreateTimesByServerIds(decryptedDir, [{ talker, serverId }])[0] ?? null
}

/**
 * 打开一批消息分片，把连接交给回调使用，并在回调返回/抛错后无条件关闭。
 *
 * 打开失败的分片直接跳过；句柄所有权不跨出这个 helper，调用点不用再各写一遍
 * `finally` 循环关闭。
 */
export function withShards<T>(decryptedDir: string, table: string, fn: (shards: MsgShard[]) => T): T {
  const out: MsgShard[] = []
  try {
    for (const shard of shardCatalog(decryptedDir)) {
      const meta = shard.tables.get(table)
      if (!meta) continue
      // 2026-10-18 停用「读路径往解密快照里补 dsh_sort_* 索引」（W2-3.5 的优化）。
      // 原因不是它没用，而是它**把快照写脏了**：索引页不在微信原始主库的页表里，
      // 增量同步（WAL / 页级补丁）一拷原始页就会把索引页覆盖成 invalid rootpage。
      // 实测把 message_0.db 写成 malformed（quick_check 直接报 schema 坏），之后每轮
      // 检查点都只能整库重解密（~0.7s）+ 全量页指纹（~0.4s），聊天窗口肉眼可见地卡。
      // 单表索引收益是 1.2ms vs 15ms@5 万行量级，换不来一次秒级停顿；要索引应放
      // 独立索引库，绝不能写进会被同步覆盖的快照。
      try {
        const db = new DatabaseSync(shard.file, { readOnly: true })
        out.push({ db, file: shard.file, cols: meta.cols, name2id: meta.name2id })
      } catch {
        // try next shard
      }
    }
    return fn(out)
  } finally {
    for (const shard of out) {
      const db = shard.db
      try { db.close() } catch { /* already closed */ }
    }
  }
}

/**
 * Query one shard page (keyset by sort_seq, falling back to local_id).
 * @param shard - shard with the talker table.
 * @param table - Msg table name.
 * @param cursor - smallest sort_seq already loaded (exclusive), or undefined for the newest page.
 * @param limit - max rows from this shard.
 * @returns raw rows in descending order.
 */
export function queryShardRows(
  shard: MsgShard, table: string, cursor: number | undefined, limit: number,
  cursorLocalId?: number, self?: string,
): RawMsgRow[] {
  return queryShardRowsWith(shard, table, cursor, undefined, limit, false, cursorLocalId, undefined, undefined, self)
}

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
export function queryShardRowsWith(
  shard: MsgShard, table: string, cursor: number | undefined, after: number | undefined,
  limit: number, ascending: boolean, cursorLocalId?: number,
  upTo?: { order: number; localId: number }, afterLocalId?: number, self?: string,
): RawMsgRow[] {
  const { db, cols } = shard
  const has = (c: string): boolean => cols.has(c)
  const sel = (c: string, dft: string): string => (has(c) ? c : dft)
  if (!has('local_id') || !has('create_time')) return []
  const orderCol = has('sort_seq') ? 'sort_seq' : 'local_id'
  const useComposite = cursor !== undefined && cursorLocalId !== undefined && has('sort_seq')
  const params: number[] = []
  let whereClause = ''
  if (upTo !== undefined) {
    // 分析旧消息时取「截至目标消息」的窗口。sort_seq 会重复，必须把 local_id
    // 也放进上界，否则同一毫秒内排在目标后面的消息会混进上下文。
    if (has('sort_seq')) {
      whereClause = 'WHERE sort_seq < ? OR (sort_seq = ? AND local_id <= ?)'
      params.push(upTo.order, upTo.order, upTo.localId)
    } else {
      whereClause = 'WHERE local_id <= ?'
      params.push(upTo.localId)
    }
  } else if (after !== undefined) {
    if (afterLocalId !== undefined && has('sort_seq')) {
      whereClause = 'WHERE sort_seq > ? OR (sort_seq = ? AND local_id > ?)'
      params.push(after, after, afterLocalId)
    } else {
      whereClause = has('sort_seq') ? 'WHERE sort_seq > ?' : 'WHERE local_id > ?'
      params.push(after)
    }
  } else if (cursor !== undefined) {
    if (useComposite) {
      whereClause = 'WHERE sort_seq < ? OR (sort_seq = ? AND local_id < ?)'
      params.push(cursor, cursor, cursorLocalId as number)
    } else {
      whereClause = has('sort_seq') ? 'WHERE sort_seq < ?' : 'WHERE local_id < ?'
      params.push(cursor)
    }
  }
  const sql = [
    'SELECT',
    rawColumnSelection(shard),
    'FROM ' + table,
    whereClause,
    'ORDER BY ' + orderCol + (ascending ? ' ASC' : ' DESC') + ', local_id ' + (ascending ? 'ASC' : 'DESC'),
    'LIMIT ?',
  ].filter(Boolean).join(' ')
  params.push(limit)
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
  return rows.map((r) => rawMsgRow(shard, r, sel, self))
}

/** Shared SELECT list for message rows; older shards get safe fallbacks. */
export function rawColumnSelection(shard: MsgShard): string {
  const sel = (column: string, fallback: string): string => shard.cols.has(column) ? column : fallback
  const serverSel = shard.cols.has('server_id') ? 'CAST(server_id AS TEXT) AS server_id' : "'0' AS server_id"
  return [
    sel('local_id', '0'), sel('sort_seq', 'local_id'), sel('local_type', '0'), sel('is_sender', '0'),
    sel('create_time', '0'), sel('real_sender_id', '0'), sel('message_content', 'NULL'), serverSel,
    // source 是群消息 @提及（<atuserlist>）与反垃圾签名的唯一来源；
    // 缺失的库（老分片）用 NULL 兜底，解码端按空处理。
    sel('source', 'NULL'),
  ].join(', ')
}

/** Map one SQLite row to the shard-neutral shape consumed by the parser. */
export function rawMsgRow(
  shard: MsgShard,
  row: Record<string, unknown>,
  sel: (column: string, fallback: string) => string,
  self?: string,
): RawMsgRow {
  const realSenderId = Number(row[sel('real_sender_id', '0')] ?? 0)
  const rawSource = row[sel('source', 'NULL')]
  // has + get：区分「Name2Id 没有该 rowid」与「有该 rowid 但 user_name 为空」。
  // 空 user_name 只有在**本分片没有显式「我」行**时才代表登录账号（见上一条注释）。
  const hasName = shard.name2id.has(realSenderId)
  const nameVal = hasName ? (shard.name2id.get(realSenderId) ?? '') : undefined
  const emptyNameIsSelf = hasName && nameVal === '' && realSenderId > 0
    && shardMarksSelfWithEmptyRow(shard.name2id, self ?? '')
  return {
    localId: Number(row[sel('local_id', '0')] ?? 0),
    sortSeq: Number(row[sel('sort_seq', 'local_id')] ?? 0),
    localType: Number(row[sel('local_type', '0')] ?? 0),
    isSender: Number(row[sel('is_sender', '0')] ?? 0),
    createTime: Number(row[sel('create_time', '0')] ?? 0),
    senderUsername: nameVal ?? '',
    ...(emptyNameIsSelf ? { name2IdEmptySelf: true } : {}),
    knownSenders: knownSendersOf(shard.name2id),
    content: cellBytes(row[sel('message_content', 'NULL')]),
    realSenderId,
    ...(rawSource !== null && rawSource !== undefined ? { source: cellBytes(rawSource) } : {}),
    ...(typeof row['server_id'] === 'string' ? { serverId: row['server_id'] } : {}),
  }
}

/**
 * Map raw rows to WechatMessage (decode + parse + sender/is_self resolution).
 * @param rows - raw rows in display order.
 * @param talker - conversation username.
 * @param isGroup - whether the talker is a chatroom.
 * @param contactNames - username -> display-name map.
 * @param selfUsername - logged-in account wxid (empty => private heuristic).
 * @returns the mapped messages.
 */
