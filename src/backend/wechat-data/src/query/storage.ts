/**
 * Storage stats over message_resource.db, mirroring handlers/data/storage.rs:
 * total / categories (extension-priority + type-domain fallback) / chat &
 * sender rankings via MessageResourceInfo + name2id rowid maps / large files
 * with protobuf-parsed packed_info names.
 */
import { DatabaseSync } from './db-open.ts'
import { raiseAnalyticsCache } from '../sqlite-connection.ts'
import { loadSigCached, saveSigCached } from './sig-disk-cache.ts'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { decompress } from 'fzstd'
import { cachedBySigAsync, contactMeta, fileSigOf, shardCatalogDirs, stableFileSigOf } from './meta.ts'
import { yieldToLoop } from './search-build.ts'
import { classifyPacked, classifyType, parsePackedName } from './resource-classify.ts'
import { displayNameForUsername, messageTableName, resolveTalkerUsername } from './message-identity.ts'

/** Storage category aggregate (label + count + size). */
export interface StorageCategory { label: string; count: number; size: number }
/** Storage rank entry (chat or sender: username + display name + count + size). */
export interface StorageRank { username: string; name: string; enterpriseName?: string; count: number; size: number }
/** One large file entry (name + owning session + size). */
export interface LargeFile {
  name: string
  username: string
  sessionName: string
  sessionEnterpriseName?: string
  create_time: number
  size: number
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD])

/**
 * `getStorageStats` 的分段打点（`SUPERTIME_STORAGE_TRACE=1` 才生效，默认零开销）。
 *
 * 为什么需要：它是首屏「数据总览」最贵的单个查询（本机实测慢调用日志 676ms，
 * 见 docs/perf/09-RESULT.md）。但 676ms 到底花在 SQL 聚合、联系人表、还是
 * `msg/file` 名称树的逐文件 stat 上，光看代码判断不了 —— 本机只读复刻实测 SQL
 * 合计仅 157ms、contact.db 15ms，说明大头在应用内某个别的段。这里只打时间戳，
 * 不做任何业务动作，是定位而不是优化。
 */
const STORAGE_TRACE = process.env.SUPERTIME_STORAGE_TRACE === '1'
let storageTraceT0 = 0
/**
 * 打一条存储分段。
 * @param label - 阶段名（固定词表，便于日志侧解析）。
 * @param n - 可选计数（行数/条目数），用于判断「慢在量上还是常数开销」。
 */
function storageMark(label: string, n = 0): void {
  if (!STORAGE_TRACE) return
  try {
    console.log('[storage-trace] ' + label + ' t=' + String(Date.now() - storageTraceT0) + (n > 0 ? ' n=' + String(n) : ''))
  } catch { /* 打点失败绝不影响查询 */ }
}

function decodeMsgText(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v
  const raw = Buffer.from(v instanceof Uint8Array ? v : [])
  const bytes = raw.length >= 4 && raw.subarray(0, 4).equals(ZSTD_MAGIC)
    ? (() => { try { return Buffer.from(decompress(raw)) } catch { return raw } })()
    : raw
  try { return new TextDecoder('utf-8', { fatal: false }).decode(bytes) } catch { return new TextDecoder('gbk', { fatal: false }).decode(bytes) }
}

function xmlTitle(xml: string): string {
  const m = xml.match(/<title>([^<]*)<\/title>/)
  return m ? (m[1] ?? '').trim() : ''
}

/** 找到包含指定会话消息表的 shard（db + table）。走共享分片目录缓存，不再逐库开句柄探测。 */
function findMsgShard(dec: string, username: string): { db: string; table: string } | null {
  const canonical = resolveTalkerUsername(dec, username)
  if (!canonical) return null
  const table = messageTableName(canonical)
  for (const sh of shardCatalogDirs(dec, ['message', 'bizchat'])) {
    if (sh.tables.has(table)) return { db: sh.file, table }
  }
  return null
}

/** 通过消息 server_id 反查 appmsg <title>（真实文件名来源之一）。 */
function resolveFileTitle(dec: string, username: string, svr: string, openDb?: (file: string) => DatabaseSync | null): string {
  if (!svr) return ''
  const sh = findMsgShard(dec, username)
  if (!sh) return ''
  const db = openDb ? openDb(sh.db) : new DatabaseSync(sh.db, { readOnly: true })
  if (!db) return ''
  try {
    const cols = new Set((db.prepare('PRAGMA table_info(' + sh.table + ')').all() as Array<{ name: string }>).map(r => r.name))
    if (!cols.has('server_id')) return ''
    const content = cols.has('message_content') ? 'message_content' : 'content'
    // 数字 server_id 先走整型等值（命中索引），文本/未命中再回退 CAST。
    let numeric: bigint | null = null
    if (/^\d+$/.test(svr)) {
      try { numeric = BigInt(svr) } catch { /* keep text path */ }
    }
    let row: { c?: unknown } | undefined
    if (numeric !== null) {
      row = db.prepare('SELECT ' + content + ' AS c FROM ' + sh.table + ' WHERE server_id = ? LIMIT 1').get(numeric) as { c?: unknown } | undefined
    }
    if (!row) {
      row = db.prepare('SELECT ' + content + ' AS c FROM ' + sh.table + ' WHERE CAST(server_id AS TEXT) = ? LIMIT 1').get(svr) as { c?: unknown } | undefined
    }
    return row ? xmlTitle(decodeMsgText(row.c)) : ''
  } catch {
    return ''
  } finally {
    if (!openDb) db.close()
  }
}
/**
 * `msg/file` 树的签名：根目录 + **每个月份子目录**的 size。
 *
 * 只签根目录是不够的（子目录里新增文件不会改根目录 size），而逐个文件 stat 又太贵 ——
 * 子目录自己的 size 会在其条目数变化时更新，粒度刚好。
 *
 * 2026-11-30 W8/ST-3：这里从 `fileSigOf`（含 `mtimeNs`）改成 {@link stableFileSigOf}
 * （只取 `size`）。原因与 `overview` 的磁盘签名同源：`mtime` 会在「目录没变、只是被重写」
 * 时变动，而本缓存的用途是**跨启动复用**，含 mtime 就等于每次启动都全树重扫
 * （实测 10,482 个文件 / 124.7ms，而这一整份索引只为 6 条缺 `packed_info` 的大文件服务）。
 *
 * @param root - `msg/file` 目录。
 * @returns 签名串（读不到时为空串）。
 */
function fileNamesSig(root: string): string {
  const parts: string[] = [stableFileSigOf(root)]
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      parts.push(`${e.name}:${stableFileSigOf(join(root, e.name))}`)
    }
  } catch { /* 读不到就只用根目录签名 */ }
  return parts.join('|')
}

/**
 * file-names（size→原文件名）磁盘缓存的位置：`<数据根>/cache/file-names.v2.json`。
 *
 * 为什么能跨启动命中：这里的签名是 **`msg/file` 目录树**的 size，
 * 与应用启动的 SQLite WAL checkpoint 无关（checkpoint 只改库文件、不碰文件树），
 * 所以「数据没新增文件」时连续启动签名稳定 ⇒ 可直接复用上一次的扫描结果。
 * 而每次冷扫描要逐文件 stat 上万个文件（本机实测 124.7ms / 10,482 个）。
 *
 * `scope` 区分「全量」与「只关心这几个 size」。磁盘文件按 scope 分开命名：
 * `file-names.v2.json`（全量）、`file-names.v2.<hash>.json`（按需）。
 * 用 hash 而不是把 size 拼进文件名 —— 6 个 size 拼起来就上百字符，Windows 路径会撞 260。
 *
 * ## 为什么从 `v1` 升到 `v2`（2026-11-30）
 *
 * 值的形状变了：`Array<[number, string]>` → `Array<[number, string[]]>`（同 size 不再互相覆盖）。
 * **文件名里的版本号就是这里的失效机制** —— 旧 `v1` 文件不会被读到，也就不需要写迁移代码。
 * 如果沿用 `v1`，`loadSigCached` 会把旧的 `string` 当成 `string[]` 返回，
 * 下一次 `bucket.push` 直接抛 `TypeError`（而不是「安静地显示错名字」）—— 那个更难查。
 * @param dec - 解密数据根。
 * @param scope - `'all'` 或 `'need:...'`（见 `loadFileNamesBySize`）。
 */
function fileNamesDiskPath(dec: string, scope = 'all'): string {
  const name = scope === 'all' ? 'file-names.v2.json' : `file-names.v2.${scopeHash(scope)}.json`
  return join(dirname(dec), 'cache', name)
}

/** 短且稳定的作用域指纹（FNV-1a 32 位，够区分「哪一批 size」即可，不是安全用途）。 */
function scopeHash(scope: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < scope.length; i++) {
    h ^= scope.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * `msg/file` 的 **size → 候选文件名** 索引。
 *
 * ## 2026-11-30：从 `Map<size, name>` 改成 `Map<size, name[]>`（修真缺陷）
 *
 * 原来同一个 size 只留**最后一个**文件名（`map.set(st.size, f.name)` 后者覆盖前者）。
 * 本机实测这件事**不是理论风险**：10,524 个文件里
 *
 * | 项 | 实测 |
 * |---|---|
 * | 文件总数 | 10,524 |
 * | 不同 size | 5,676 |
 * | **有多于一个文件的 size** | **1,386** |
 * | **受影响的文件** | **6,234（59.2%）** |
 *
 * 典型样本：`习题2解答(1).pdf` 与 `习题2解答(1).pdf` 同为 514,071 字节 ——
 * 后者覆盖前者，于是「大文件」列表里**两个文件显示同一个名字**。
 *
 * ## 为什么不改成「用 data_index 精确匹配」
 *
 * 查过：`MessageResourceDetail.data_index` 对真实大文件恒为 `"0"`（277,624 行里
 * 只有 373 个不同取值，Top10 全是 `"0"`），**装不下文件名**。所以只能靠 size。
 *
 * ## 现在的匹配顺序
 *
 * 1. 同一 size 只有一个文件 ⇒ 直接用它（绝大多数情况）；
 * 2. 有多个 ⇒ 优先选「文件名里含该消息所属会话的 wxid」的那个（微信落盘时
 *    常把原文件名与来源目录一起保留）；仍有多解就取**稳定序**第一个（按名字排序），
 *    保证同一个 size 每次得到同一个答案 —— 可复现比「随机对」更重要。
 *
 * 第二个参数是 `wantedSizes`：只为缺 `packed_name` 的条目建索引，找齐就停。
 * @param wechatBaseDir - 微信安装根（`msg/file` 在它下面）。
 * @param decryptedDir - 解密数据根（用于定位 `cache/`）。
 * @param wantedSizes - 只关心这些字节数；`undefined` = 全量。
 * @returns size → 候选文件名（已按稳定序排好，至少一个）。
 */
type FileNameIndex = Map<number, string[]>

/**
 * 从 `size → name[]` 里挑一个最可能的文件名。
 *
 * @param candidates - 同一 size 下的候选（已稳定排序）。
 * @param talker - 该条消息所属会话的 wxid（可为空）。
 * @returns 选中的名字；没有候选时为空串。
 */
function pickFileName(candidates: readonly string[] | undefined, talker: string): string {
  if (candidates === undefined || candidates.length === 0) return ''
  if (candidates.length === 1) return candidates[0] as string
  if (talker !== '') {
    // 优先「文件名里含会话 wxid」的：微信把原文件放在 `msg/file/<月>/` 时，
    // 有时会把来源会话编码进名字。命中不了就退回稳定序第一个。
    const hit = candidates.find((n) => n.includes(talker))
    if (hit !== undefined) return hit
  }
  return candidates[0] as string
}

/**
 * 扫描 `msg/file` 各月份子目录，建立 size → 候选文件名 列表。
 *
 * 见 {@link FileNameIndex} 与 {@link pickFileName} 的注释：同一 size 可能对应多个文件
 * （本机实测 59.2% 的文件处在这种情形），所以**不能**只留一个。
 * @param wechatBaseDir - 微信安装根。
 * @param decryptedDir - 解密数据根。
 * @param wantedSizes - 只关心这些字节数；`undefined` = 全量。
 * @returns size → 候选名（按名字排序，保证可复现）。
 */
async function loadFileNamesBySize(
  wechatBaseDir: string | undefined,
  decryptedDir: string,
  wantedSizes?: ReadonlySet<number>,
): Promise<FileNameIndex> {
  if (!wechatBaseDir) return new Map()
  const root = join(wechatBaseDir, 'msg', 'file')
  if (!existsSync(root)) return new Map()
  // 全部想要的 size 都已被 `packed_info` 覆盖 ⇒ 一次 IO 都不用做。
  if (wantedSizes !== undefined && wantedSizes.size === 0) return new Map()
  // 全树 stat 较重：按进程内缓存。签名必须覆盖**各月份子目录**而不只是 root：
  // 新文件是落到 `msg/file/<月>/` 里的，root 自身的 mtime 并不随子目录内容变化 ——
  // 原先只签 root，实际靠「事件后整表清空」兜住（M8 去掉那层兜底后补齐）。
  //
  // TTL 保持 10s（不是这里的默认 30s）：目录签名看不到「同名文件原地改 size」这类
  // 子目录内部变更（NTFS 下目录的 mtime/size 不会因此变化），而改动前那次「事件后清空」
  // 给的实效上界就是 ~10s（同步活跃期事件间隔）。别把上界放宽。
  //
  // 进程内的 10s TTL 之外还有一层**磁盘**缓存：它同样按签名校验，所以不会放大上面的
  // 陈旧窗口（签名一变就 miss），只在「同一份数据重新启动」时省掉整树 stat。
  const sig = fileNamesSig(root)
  // 按需索引的缓存键要带上 size 集合，否则「这次 6 个 size」会复用「上次另外 6 个 size」的结果。
  const scope = wantedSizes === undefined
    ? 'all'
    : 'need:' + [...wantedSizes].sort((a, b) => a - b).join(',')
  return cachedBySigAsync('storage-file-names:' + root + ':' + scope, sig, async () => {
    const diskPath = fileNamesDiskPath(decryptedDir, scope)
    const cached = loadSigCached<Array<[number, string[]]>>(diskPath, sig)
    // 空数组视为**未命中**：它是旧版本「缓存了否定结论」留下的，见下面 `map.size > 0` 的注释。
    if (cached !== null && cached.length > 0) {
      const out: FileNameIndex = new Map()
      for (const [size, names] of cached) out.set(size, names)
      return out
    }
    const map: FileNameIndex = new Map()
    // 按需模式下「找齐」的判据：每个想要的 size 至少有一个候选。
    const found = new Set<number>()
    try {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory()) continue
        // P1-2：`msg/file/<月份>/` 是微信收到的原始文件，月份目录之间各让一次
        // （整树要 stat 上万个文件，是这一页最重的一段）。
        await yieldToLoop()
        const sub = join(root, e.name)
        for (const f of readdirSync(sub, { withFileTypes: true })) {
          if (f.isDirectory()) continue
          const p = join(sub, f.name)
          try {
            const st = statSync(p)
            if (!st.isFile()) continue
            // 按需模式下只收想要的 size —— 这是把 10,482 次 stat 变成
            // 「够数就停」的唯一开关。
            if (wantedSizes !== undefined && !wantedSizes.has(st.size)) continue
            const bucket = map.get(st.size)
            if (bucket === undefined) map.set(st.size, [f.name])
            else bucket.push(f.name)
            if (wantedSizes !== undefined) found.add(st.size)
            if (wantedSizes !== undefined && found.size >= wantedSizes.size) {
              // 全都找到了：剩下的目录不必再扫。
              for (const names of map.values()) names.sort()
              saveSigCached(diskPath, sig, Array.from(map.entries()))
              return map
            }
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    // 稳定序：同一个 size 每次得到同一个答案（可复现比「随机对」重要）。
    for (const names of map.values()) names.sort()
    // 落盘纯缓存。**空结果不落盘**（2026-11-30）：按需模式下 `wantedSizes` 里的 size 可能
    // 一个都不在 `msg/file` 里（那 6 条大文件的名字不是从原文件名还原来的）——
    // 把空 Map 存下来会得到「签名没变 ⇒ 永远用这份空缓存」，之后再问同样一批 size
    // 也永远拿不到名字。这是「缓存了否定结论」的经典坑。
    if (map.size > 0) saveSigCached(diskPath, sig, Array.from(map.entries()))
    return map
  }, 10_000)
}

/**
 * Aggregate storage stats (source collect_stats).
 * @param decryptedDir - decrypted data root.
 * @param wechatBaseDir - raw WeChat install root (msg/file 原文件名还原).
 * @returns the storage snapshot.
 */
export async function queryStorageStats(
  decryptedDir: string,
  wechatBaseDir?: string,
): Promise<{
  total_size: number
  total_count: number
  categories: StorageCategory[]
  chats: StorageRank[]
  senders: StorageRank[]
  large_files: LargeFile[]
}> {
  const path = join(decryptedDir, 'message', 'message_resource.db')
  // 整体签名缓存（F1，2026-09-28 性能修复）：此前只有 `loadFileNamesBySize` 的文件名扫描有缓存，
  // 而下面三段重查询每次都要跑 —— `GROUP BY type` 全表聚合 + 两个
  // `JOIN … GROUP BY … ORDER BY SUM(size) LIMIT 50` 排行 + `ORDER BY size DESC LIMIT 100`
  // 大文件表（后者逐条 `resolveFileTitle` 会开分片库）。实测冷跑 92~106ms 且**冷热同值**
  // ⇒ 无缓存。签名覆盖三处变更来源：resource 库本身、`msg/file` 目录树（文件名还原）、
  // contacts 库（`contactMeta` 的昵称）。
  //
  // 2026-11-30 W8/ST-3：外层签名也改用稳定版（`stableFileSigOf`）。理由与
  // `overview` / `overview-extras` 同源 —— 这里是**进程内**缓存（30s TTL），所以原本用
  // 含 `mtimeNs` 的 `fileSigOf` 并不算错；但 `msg/file` 那一项是整棵树，`mtimeNs` 会在
  // 目录被重写时漂移，导致这个 92–106ms 的聚合在本该命中的情况下重算。改成「size + 计数器」
  // 只在内容真的变了时才失效，30s TTL 继续兜住「同名文件原地改 size」这类盲区。
  const sig = [
    stableFileSigOf(path),
    fileNamesSig(wechatBaseDir ? join(wechatBaseDir, 'msg', 'file') : ''),
    stableFileSigOf(join(decryptedDir, 'contact', 'contact.db')),
  ].join('|')
  return cachedBySigAsync('storage-stats:' + decryptedDir, sig, () => computeStorageStats(decryptedDir, wechatBaseDir))
}

/** `queryStorageStats` 的实际计算体（签名缓存包一层；为了装配/测试可直接单测它）。 */
async function computeStorageStats(
  decryptedDir: string,
  wechatBaseDir?: string,
): Promise<{
  total_size: number
  total_count: number
  categories: StorageCategory[]
  chats: StorageRank[]
  senders: StorageRank[]
  large_files: LargeFile[]
}> {
  const path = join(decryptedDir, 'message', 'message_resource.db')
  if (!existsSync(path)) return { total_size: 0, total_count: 0, categories: [], chats: [], senders: [], large_files: [] }
  storageTraceT0 = Date.now()
  const db = new DatabaseSync(path, { readOnly: true })
  // 分析型查询：全局读缓存只有 256KB（短读连接口径），这条查询会把 JOIN 打穿。
  // 只给本连接临时抬高（实测 chats+senders 233ms → 64ms），查询结束连接即关闭。
  raiseAnalyticsCache(db)
  try {
    const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='MessageResourceDetail'").get() !== undefined
    if (!has) return { total_size: 0, total_count: 0, categories: [], chats: [], senders: [], large_files: [] }
    storageMark('open')

    const agg = db.prepare('SELECT COALESCE(SUM(size), 0) AS s, COUNT(*) AS n FROM MessageResourceDetail').get() as { s: number; n: number }
    storageMark('agg')

    // categories: group by type, sample packed_info per type for the label
    const typeRows = db.prepare('SELECT type, COUNT(*) AS c, SUM(size) AS s FROM MessageResourceDetail GROUP BY type').all() as Array<{ type: number; c: number; s: number }>
    const catMap = new Map<string, { count: number; size: number }>()
    for (const r of typeRows) {
      const sample = db.prepare('SELECT packed_info FROM MessageResourceDetail WHERE type = ? LIMIT 1').get(r.type) as { packed_info?: Uint8Array | null } | undefined
      const label = classifyPacked(r.type, sample?.packed_info)
      const cur = catMap.get(label) ?? { count: 0, size: 0 }
      cur.count += r.c
      cur.size += r.s
      catMap.set(label, cur)
    }
    const categories: StorageCategory[] = Array.from(catMap.entries()).map(([label, v]) => ({ label, count: v.count, size: v.size }))
    storageMark('types', typeRows.length)

    const meta = contactMeta(decryptedDir)
    const names = meta.names
    const enterpriseNames = meta.enterpriseNames
    storageMark('contacts', names.size)

    // 两个排行（chat / sender）都按「每条消息的资源合计」再上卷，而
    // `MessageResourceInfo` 与 `MessageResourceDetail` 是 1:N。
    //
    // 2026-11-30 W11：原来直接 `GROUP BY i.chat_id` / `i.sender_id`，`EXPLAIN` 是
    // `SCAN i USING COVERING INDEX … ; SEARCH d USING INDEX MID_INDEX (message_id=?)`
    // —— 即「按会话逐组回查 Detail」，本机 277,624 行 Detail 时 chats 122.6ms + senders 60.9ms。
    // 改成**先把 Detail 按 `message_id` 聚合成 (n, s)**，再 1:1 JOIN Info：
    // `Group By message_id` 只走一次（实测 63.2ms 是它的下界），两个排行共用这一份中间结果。
    //
    // 实测：chats 122.6 → 81.4ms、senders 60.9 → 43.0ms（合计 183.5 → 124.4ms）。
    // 语义不变：Detail→Info 是 message_id 上的 1:1，先按 message_id 聚合再上卷与直接
    // 上卷完全等价；`COUNT(*)` 换成 `SUM(_m.n)`、`SUM(d.size)` 换成 `SUM(_m.s)`。
    const perMessage = `
      SELECT message_id, COUNT(*) AS n, SUM(size) AS s
      FROM MessageResourceDetail GROUP BY message_id`

    // chat ranking: aggregate detail per message, then roll up by chat (chat_id is a rowid)
    const chatRows = db.prepare(`
      SELECT COALESCE(c.user_name, '(未知会话)') AS u, SUM(x.n) AS n, SUM(x.s) AS s
      FROM (${perMessage}) x
      JOIN MessageResourceInfo i ON i.message_id = x.message_id
      LEFT JOIN ChatName2Id c ON c.rowid = i.chat_id
      GROUP BY i.chat_id ORDER BY s DESC LIMIT 50`).all() as Array<{ u: string; n: number; s: number }>
    const chats: StorageRank[] = chatRows.map(r => {
      const enterpriseName = enterpriseNames.get(r.u)?.trim()
      return {
        username: r.u,
        name: displayNameForUsername(r.u, names),
        ...(enterpriseName ? { enterpriseName } : {}),
        count: r.n,
        size: r.s,
      }
    })
    storageMark('chats', chatRows.length)

    // sender ranking（同一份 per-message 中间结果，见上面 chat ranking 的注释）
    const senderRows = db.prepare(`
      SELECT COALESCE(s.user_name, '(未知发送者)') AS u, SUM(x.n) AS n, SUM(x.s) AS s
      FROM (${perMessage}) x
      JOIN MessageResourceInfo i ON i.message_id = x.message_id
      LEFT JOIN SenderName2Id s ON s.rowid = i.sender_id
      GROUP BY i.sender_id ORDER BY s DESC LIMIT 50`).all() as Array<{ u: string; n: number; s: number }>
    const senders: StorageRank[] = senderRows.map(r => {
      const enterpriseName = enterpriseNames.get(r.u)?.trim()
      return {
        username: r.u,
        name: displayNameForUsername(r.u, names),
        ...(enterpriseName ? { enterpriseName } : {}),
        count: r.n,
        size: r.s,
      }
    })
    storageMark('senders', senderRows.length)

    // large files (top 100, real names + owning session)
    const bigRows = db.prepare(`
      SELECT d.size AS s, d.type AS ty, d.data_index AS di, d.packed_info AS p, d.create_time AS ct, COALESCE(c.user_name, '') AS u,
             CAST(i.message_svr_id AS TEXT) AS svr
      FROM MessageResourceDetail d
      JOIN MessageResourceInfo i ON d.message_id = i.message_id
      LEFT JOIN ChatName2Id c ON c.rowid = i.chat_id
      ORDER BY d.size DESC LIMIT 100`).all() as Array<{ s: number; ty: number; di: string; p?: Uint8Array | null; ct: number; u: string; svr: string }>
    storageMark('big-rows', bigRows.length)
    // 2026-11-30 W8/ST-3：只为**真的缺 `packed_name`** 的条目建文件名索引。
    // 本机实测 Top 100 里 94 条自带 `packed_name`，只有 6 条需要；而全量索引要
    // statSync 10,482 个文件 / 124.7ms —— 收益/成本倒挂。
    //
    // 先在 `bigRows` 上把 `packedName` 解出来，再据此决定索引要覆盖哪些 size。
    // 这一步是纯字符串解析（100 条），比整树 IO 便宜三个数量级。
    const packedNames = new Map<number, string>()
    const wantedSizes = new Set<number>()
    for (const r of bigRows) {
      const pn = parsePackedName(r.p ?? null)
      if (pn) packedNames.set(r.s, pn)
      else wantedSizes.add(r.s)
    }
    const sizeToName = wantedSizes.size === 0
      ? new Map<number, string[]>()
      : await loadFileNamesBySize(wechatBaseDir, decryptedDir, wantedSizes)
    storageMark('file-names', sizeToName.size)
    const large_files: LargeFile[] = []
    const titleDbs = new Map<string, DatabaseSync>()
    const openTitleDb = (file: string): DatabaseSync | null => {
      const cached = titleDbs.get(file)
      if (cached) return cached
      try {
        const opened = new DatabaseSync(file, { readOnly: true })
        titleDbs.set(file, opened)
        return opened
      } catch {
        return null
      }
    }
    try {
    for (const r of bigRows) {
      // 标题只在压缩包名和文件名索引都没有时才查消息。同一分片的库在这 100 条里复用，
      // 不再每条都打开再关掉。
      await yieldToLoop()
      const packedName = packedNames.get(r.s) ?? ''
      const cat = classifyType(r.ty, packedName)
      // 同一 size 可能对应多个文件（本机实测 59.2% 的文件如此），
      // 用 `pickFileName` 在有歧义时按「含会话 wxid」优先、否则取稳定序第一个。
      let name = packedName || pickFileName(sizeToName.get(r.s), r.u) || resolveFileTitle(decryptedDir, r.u, r.svr, openTitleDb) || ''
      if (!name) {
        if (cat === '图片' || cat === '视频' || cat === '音频' || cat === '表情') name = '[' + cat + ']'
        else if (r.di && r.di !== '0') name = r.di + '.dat'
        else name = '(未知文件名)'
      }
      const sessionEnterpriseName = enterpriseNames.get(r.u)?.trim()
      large_files.push({
        name,
        username: r.u,
        sessionName: displayNameForUsername(r.u, names),
        ...(sessionEnterpriseName ? { sessionEnterpriseName } : {}),
        create_time: r.ct,
        size: r.s,
      })
    }
    } finally {
      for (const opened of titleDbs.values()) {
        try { opened.close() } catch { /* 标题库关掉失败不影响统计结果 */ }
      }
    }
    storageMark('large-files', large_files.length)

    return { total_size: agg.s, total_count: agg.n, categories, chats, senders, large_files }
  } finally {
    db.close()
  }
}
