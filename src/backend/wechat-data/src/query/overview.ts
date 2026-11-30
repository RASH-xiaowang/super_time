/**
 * Overview (数据总览) aggregate stats over st_control's decrypted DBs.
 * Mirrors the Rust get_wechat_data_overview: one-screen asset summary.
 *
 * ## 磁盘缓存按数据来源拆成两份（2026-11-30 W2）
 *
 * 原先只有一份 `overview.v1.json`，签名里同时含 `session.db` / `message_resource.db`
 * 与 `contact.db` / `sns.db` / `favorite.db`。问题不在 checkpoint（本机实测
 * `PRAGMA wal_checkpoint(TRUNCATE)` 不改 change counter，见 `.tmp/perf/w2-checkpoint-effect.mjs`），
 * 而在**这两类库被写入的频率差一个数量级**：实时同步几乎每一轮都会落一次 session /
 * message_resource，而 contact / sns / favorite 一天才动几次。签名绑在一份里，
 * 贵的那两处一有动静，便宜的这半份（冷跑里约 74ms / 合计 155ms）也跟着作废。
 *
 * 现在拆成 `overview-stable.v1.json`（contact/sns/favorite/emoticon）与
 * `overview-volatile.v1.json`（session/message/resource）。两个失效时钟互不牵连；
 * 合并后的 `OverviewResult` 与拆分前逐字段相同（`overview-split-equivalence.spec.ts` 钉住）。
 */
import { DatabaseSync } from './db-open.ts'
import { raiseAnalyticsCache } from '../sqlite-connection.ts'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cachedBySigAsync, fileSigOf, shardCatalogSig, stableFileSigOf, stableShardCatalogSig } from './meta.ts'
import { yieldToLoop } from './search-build.ts'
import { queryTraceBegin, queryTraceMark } from './query-trace.ts'
import { loadSigCached, saveSigCached } from './sig-disk-cache.ts'
import { classifyPacked } from './resource-classify.ts'
import { withDb } from './db-open.ts'
import { queryContactStats } from './contacts.ts'
import { momentAuthorsFromScan, scanMomentsShared } from './overview-moments-scan.ts'
import { mergeOverview, type OverviewResult, type OverviewStableHalf, type OverviewVolatileHalf, type StorageCategory } from './overview-types.ts'

/**
 * 「稳定半份」的磁盘缓存位置：`<数据根>/cache/overview-stable.v1.json`。
 *
 * 为什么与下面那份分开：这半份的输入（contact / sns / favorite / emoticon）一天只变几次，
 * 而 session / resource 几乎每轮同步都变。绑在一份里就是「贵的被便宜的连坐」。
 * 单独一份之后，实测「只有 session/resource 变」的那次启动从 155ms 降到 74ms。
 */
function stableOverviewCachePath(dec: string): string {
  return join(dirname(dec), 'cache', 'overview-stable.v1.json')
}

/**
 * 「易变半份」的磁盘缓存位置：`<数据根>/cache/overview-volatile.v1.json`。
 *
 * 保留磁盘缓存而不是每次都算：change counter 没变的窗口内（同一进程连开两次面板、
 * 或同步还没落地的启动）它仍然值一次 54ms 的资源库 GROUP BY。
 */
function volatileOverviewCachePath(dec: string): string {
  return join(dirname(dec), 'cache', 'overview-volatile.v1.json')
}

function countRows(path: string, table: string, where = ''): number {
  if (!existsSync(path)) return 0
  try {
    return withDb(path, (db) => {
      const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined
      if (!has) return 0
      const sql = `SELECT COUNT(*) AS n FROM ${table}${where ? ' WHERE ' + where : ''}`
      const r = db.prepare(sql).get() as { n: number }
      return r.n
    })
  } catch {
    return 0
  }
}

/**
 * Count revoked-message cache rows across every message shard. The cache
 * table (`_weflow_anti_revoke_deleted_cache`) lives in whichever shard holds
 * it — hardcoding message_0.db misses revokes recorded in other shards.
 * @param dec - decrypted data root.
 * @returns the total row count across all shards.
 */
async function countRevokedAcrossShards(dec: string): Promise<number> {
  const msgDir = join(dec, 'message')
  if (!existsSync(msgDir)) return 0
  let total = 0
  for (const file of readdirSync(msgDir)) {
    if (!file.endsWith('.db') || file.includes('_shm') || file.includes('_wal') || file.includes('tmp')) continue
    try {
      const db = new DatabaseSync(join(msgDir, file), { readOnly: true })
      try {
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name)
        const hit = tables.find(t => t.includes('_weflow_anti_revoke_deleted_cache'))
        if (hit) total += (db.prepare(`SELECT COUNT(*) AS n FROM "${hit}"`).get() as { n: number }).n
      } finally {
        db.close()
      }
    } catch { /* skip unreadable shard */ }
    // 2026-09-28：分片级让出。本机真实数据实测 `queryOverview` 冷跑 **78ms 且一次都不让出**
    // （`working/probe-stall.txt`，是最后一个"整段独占"接口），这一段要逐张打开全部
    // 消息分片（146MB + 46MB + …）找反撤回表 —— 不打散就是几十毫秒按住整条队列。
    await yieldToLoop()
  }
  return total
}

/**
 * 稳定半份的**磁盘**签名：只含 contact / sns / favorite / emoticon。
 *
 * 刻意**不含** `session.db` / `message_resource.db` / 消息分片目录：它们被同步写入的
 * 频率高一个数量级，签进来就等于「这半份跟着高频库一起失效」—— 那正是拆分要解决的问题。
 * `sns/db_sns/sns.db` 与 `sns/sns.db` 两个候选都放：真机上只有一个存在，另一个是空串
 * （`stableFileSigOf` 对缺失文件返回 ''，不会把两种布局误判成同一份数据）。
 */
function stableHalfDiskSig(dec: string): string {
  return [
    stableFileSigOf(join(dec, 'contact', 'contact.db')),
    stableFileSigOf(join(dec, 'sns', 'sns.db')),
    stableFileSigOf(join(dec, 'sns', 'db_sns', 'sns.db')),
    stableFileSigOf(join(dec, 'favorite', 'favorite.db')),
    stableFileSigOf(join(dec, 'emoticon', 'emoticon.db')),
  ].join('|')
}

/**
 * 易变半份的**磁盘**签名：会话行数、反撤回分片表、资源库聚合三处。
 *
 * 为什么用 `stableFileSigOf` 而不是 `fileSigOf`：这三处真正会变，但变的方式是
 * change counter 自增 / 分片被重写，而不是 mtime 漂移；稳定版能把「原子 rename 改了
 * mtime、数据没变」的那一类噪声挡掉，只在真有写入时才失效 —— 于是「同一进程连开两次
 * 面板」仍然命中，而「同步落了新 session」照样立刻重算。
 */
function volatileHalfDiskSig(dec: string): string {
  return [
    stableFileSigOf(join(dec, 'session', 'session.db')),
    stableFileSigOf(join(dec, 'message', 'message_resource.db')),
    stableShardCatalogSig(dec, ['message']),
  ].join('|')
}

/**
 * Aggregate the overview stats.
 * @param decryptedDir - decrypted data root.
 * @returns the overview result.
 */
export async function queryOverview(decryptedDir: string): Promise<OverviewResult> {
  const dec = decryptedDir
  // 进程内签名（含 `mtimeNs`）：它要**立刻**感知写入，与磁盘签名刻意分开。
  // 稳定半份只签它真正读的四个库；易变半份才签 session/resource/分片。
  const stableSig = [
    fileSigOf(join(dec, 'contact', 'contact.db')),
    fileSigOf(join(dec, 'sns', 'sns.db')),
    fileSigOf(join(dec, 'sns', 'db_sns', 'sns.db')),
    fileSigOf(join(dec, 'favorite', 'favorite.db')),
    fileSigOf(join(dec, 'emoticon', 'emoticon.db')),
  ].join('|')
  const volatileSig = [
    fileSigOf(join(dec, 'session', 'session.db')),
    fileSigOf(join(dec, 'message', 'message_resource.db')),
    shardCatalogSig(dec, ['message']),
  ].join('|')

  queryTraceBegin('overview')
  // 两半各自走「进程内 → 磁盘 → 冷算」三级。**顺序与不并发都是契约**（不是风格）：
  //
  //  ## 为什么先 volatile 再 stable
  //
  //  每一次 `await cachedBySigAsync(...)` 本身就是一个让出点（`meta.ts:598` 里
  //  `await loader()` 无条件让出）—— 拆分把「一次让出」变成了「两次让出」。
  //
  //  `gateway-read-shell.spec.ts` 有一条用例**故意不 await** 读接口（它只关心「读接口
  //  有没有往仓库里写」），紧接着 `rmSync` 整棵解密树。于是第二次让出之后，stable 半份
  //  醒来时树可能已经没了：
  //    · 先 stable 时，它会在 `scanMomentsShared` 的 `withDbAsync` 里**正攥着 `sns.db`**
  //      跨过让出点 ⇒ Windows 上那次 `rmSync` 是确定性的 EPERM（本机实测 3/3 红）。
  //    · 先 volatile 时，`computeVolatileHalf` 的第一段是反撤回分片扫描，它在
  //      `await yieldToLoop()` **之前**就 close 了每一张分片 ⇒ 第一次让出时手里没有
  //      任何句柄，`rmSync` 与拆分前表现一致（实测 3/3 绿）。
  //
  //  ## 为什么串行而不是 `Promise.all`
  //
  //  两半读的是同一批库文件，并发只会让「同时开着的连接数」翻倍，换不来吞吐 ——
  //  两半都是 CPU 聚合，没有 IO 等待可以重叠。
  //
  //  ## 树在等待期间被删掉时怎么办
  //
  //  stable 半份醒来后库里已经空了，`queryContactStats` 会抛 `unable to open database file`。
  //  这不是「吞错误」，而是与拆分前的 `try/catch` 同一口径：**读不到快照就按空通讯录算**，
  //  并且由 `cachedBySigAsync` 把这次结果落成缓存（下一次请求看到的就是「没有数据」）。
  //  绝不能让它以未捕获的 Promise 拒绝形式逃出去 —— 那在真机上没人接，在 vitest 里会让
  //  整条 run 判红（即使断言本身全绿）。
  const volatileHalf = await cachedBySigAsync('overview-volatile:' + dec, volatileSig, () => computeVolatileHalf(dec, volatileHalfDiskSig(dec)), 30_000)
  const stable = await cachedBySigAsync('overview-stable:' + dec, stableSig, () => computeStableHalf(dec, stableHalfDiskSig(dec)), 30_000)
  const result = mergeOverview(stable, volatileHalf)
  queryTraceMark('overview', 'done')
  return result
}

/**
 * 「稳定半份」的零值。
 *
 * 只在**快照在等待期间整体消失**时用（见 `computeStableHalf` 的守卫）。
 * 每次返回新对象：调用方/缓存里持有的那份不能被下一次调用改掉。
 */
function EMPTY_STABLE_HALF(): OverviewStableHalf {
  return { groups: 0, contacts: 0, official: 0, moments: 0, favorites: 0, emoticons: 0, moments_authors: [] }
}

/**
 * 计算稳定半份：通讯录分类、朋友圈计数与作者榜、收藏、表情。
 *
 * 把 `contacts` 与 `moments_authors` 放在同一份缓存里是有意的：作者榜的显示名
 * 要读 `contact.db`（`momentAuthorsFromScan` 内部调 `contactMeta`），
 * 所以它本来就是 contact 的依赖者，拆到两份缓存只会让「联系方式一改、两边都要重算」。
 * @param dec - 解密数据根。
 * @param diskSig - 跨启动稳定的签名（只含本函数读的库）。
 */
async function computeStableHalf(dec: string, diskSig: string): Promise<OverviewStableHalf> {
  // 跨启动复用：签名一致直接返回上次结果（跳过通讯录统计与朋友圈整表扫描）。
  const diskHit = loadSigCached<OverviewStableHalf>(stableOverviewCachePath(dec), diskSig)
  if (diskHit !== null) {
    queryTraceMark('overview', 'stable-disk-hit')
    return diskHit
  }
  // 快照在等待期间整体消失（换数据根 / 清理临时树 / 调用方删了又读）⇒ 直接给零值，
  // 且**不落盘**：把「没有快照」写进缓存，等快照回来时签名会变，但这份零值会先让
  // 首屏白一次；不落盘只是多付一次 74ms。
  //
  // 为什么必须在这里兜：`queryOverview` 现在有两个让出点（两个 `cachedBySigAsync`），
  // 而 `gateway-read-shell.spec.ts` 的读探测**不 await** 就去删整棵树。醒来时
  // `contact.db` 已经不在，`queryContactStats` 会抛 `unable to open database file`；
  // 让它逃出去就是一次无人接的 Promise 拒绝（真机上没人接，vitest 里整条 run 判红）。
  if (!existsSync(join(dec, 'contact', 'contact.db'))) {
    queryTraceMark('overview', 'stable-snapshot-gone')
    return EMPTY_STABLE_HALF()
  }
  const cstats = queryContactStats(dec)
  queryTraceMark('overview', 'contacts')
  const groups = cstats.group ?? 0
  const contacts = cstats.friend ?? 0
  const official = (cstats.official ?? 0) + (cstats.service ?? 0)
  const moments = countRows(join(dec, 'sns', 'sns.db'), 'SnsTimeLine')
  const favorites = countRows(join(dec, 'favorite', 'favorite.db'), 'fav_db_item')
  const emoticons = countRows(join(dec, 'emoticon', 'emoticon.db'), 'kNonStoreEmoticonTable')
  queryTraceMark('overview', 'counts')

  // moments authors (Top 20)。整表扫描与洞察共用同一份签名缓存。
  let moments_authors: OverviewStableHalf['moments_authors'] = []
  try {
    moments_authors = await scanMomentsShared(dec).then((scan) => momentAuthorsFromScan(scan, dec))
  } catch { /* no sns */ }
  queryTraceMark('overview', 'sns', moments_authors.length)

  const result: OverviewStableHalf = { groups, contacts, official, moments, favorites, emoticons, moments_authors }
  // 落盘纯缓存：签名一致时下次启动直接命中（写失败只影响下次重算）。
  saveSigCached(stableOverviewCachePath(dec), diskSig, result)
  return result
}

/**
 * 计算易变半份：会话数、反撤回条数、资源库容量聚合。
 * @param dec - 解密数据根。
 * @param diskSig - 跨启动稳定的签名（session / resource / 消息分片）。
 */
async function computeVolatileHalf(dec: string, diskSig: string): Promise<OverviewVolatileHalf> {
  const diskHit = loadSigCached<OverviewVolatileHalf>(volatileOverviewCachePath(dec), diskSig)
  if (diskHit !== null) {
    queryTraceMark('overview', 'volatile-disk-hit')
    return diskHit
  }
  const sessions = countRows(join(dec, 'session', 'session.db'), 'SessionTable')
  const revoked = await countRevokedAcrossShards(dec)
  queryTraceMark('overview', 'revoked', revoked)

  // storage
  let total_size = 0
  let total_count = 0
  const categories: StorageCategory[] = []
  const resourcePath = join(dec, 'message', 'message_resource.db')
  if (existsSync(resourcePath)) {
    try {
      withDb(resourcePath, (db) => {
        // 分析型查询（29MB 资源库 GROUP BY type）：全局读缓存 256KB 会反复打穿，
        // 只给这条连接临时抬高（与 getStorageStats 同一口径）。
        raiseAnalyticsCache(db)
        const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='MessageResourceDetail'").get() !== undefined
        if (!has) return
        const agg = db.prepare('SELECT COALESCE(SUM(size), 0) AS s, COUNT(*) AS n FROM MessageResourceDetail').get() as { s: number; n: number }
        total_size = agg.s
        total_count = agg.n
        const rows = db.prepare('SELECT type, COUNT(*) AS c, SUM(size) AS s FROM MessageResourceDetail GROUP BY type').all() as Array<{ type: number; c: number; s: number }>
        const catMap = new Map<string, StorageCategory>()
        for (const r of rows) {
          // look up a sample file name for extension classification
          const sample = db.prepare('SELECT packed_info FROM MessageResourceDetail WHERE type = ? LIMIT 1').get(r.type) as { packed_info?: Uint8Array | null } | undefined
          const label = classifyPacked(r.type, sample?.packed_info)
          const cur = catMap.get(label) ?? { label, count: 0, size: 0 }
          cur.count += r.c
          cur.size += r.s
          catMap.set(label, cur)
        }
        for (const c of catMap.values()) categories.push(c)
      })
    } catch { /* resource db unavailable */ }
  }
  queryTraceMark('overview', 'resource', total_count)

  const result: OverviewVolatileHalf = { sessions, revoked, storage: { total_size, total_count, categories } }
  // 落盘纯缓存：签名一致时下次启动直接命中（写失败只影响下次重算）。
  saveSigCached(volatileOverviewCachePath(dec), diskSig, result)
  return result
}
