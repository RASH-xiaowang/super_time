/**
 * 微信数据总览「战术分析」：基于解密数据库做交互画像/作息浓度/关系浓度/
 * 内容资产/数据健康五块统计，供总览页展示。
 */
import { DatabaseSync } from './db-open.ts'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { cachedBySigAsync, contactMeta, fileSigOf, INSIGHTS_TTL_MS, shardCatalogDirs, shardCatalogSig } from './meta.ts'
import { withDb } from './db-open.ts'
import { yieldToLoop } from './search-build.ts'
import { fallbackChatDisplayName, mergeDisplayNames, messageIdentityIndex } from './message-identity.ts'
import { queryTraceBegin, queryTraceMark } from './query-trace.ts'
import {
  insightsShardCachePath,
  loadInsightsShardCache,
  saveInsightsShardCache,
  type InsightsShardCacheEntry,
} from './insights-shard-store.ts'
import type { OverviewExtras } from '../types.ts'
import { queryOverviewExtras } from './overview-extras.ts'
import { addTalkerDay, freezeTalkerDays, mergePackedTalkerDays, type TalkerDayCounts } from './overview-activity.ts'
import { scanMomentsShared } from './overview-moments-scan.ts'

/**
 * 朋友圈整表扫每多少行让出一次。
 * 导出是给守卫用例**按这个数造数据**用的 —— 判据不该依赖墙上时钟（CI 机器比本机慢 20 倍，
 * 任何「跑够 25ms」的断言在那边都会假红）。
 */
export { SNS_YIELD_EVERY_ROWS } from './overview-moments-scan.ts'

const HARDLINK_TABLES = ['image_hardlink_info_v4', 'file_hardlink_info_v4', 'video_hardlink_info_v4'] as const

/** 三张 hardlink 表只开一次库。计数字段与原先逐表 `withDb` 相同。 */
function sumHardlinkAssets(dec: string): { files: number; fileBytes: number } {
  const hp = join(dec, 'hardlink', 'hardlink.db')
  const out = { files: 0, fileBytes: 0 }
  if (!existsSync(hp)) return out
  try {
    withDb(hp, (db) => {
      for (const table of HARDLINK_TABLES) {
        const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined
        if (!has) continue
        const c = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(file_size), 0) AS s FROM ${table}`).get() as { n: number; s: number }
        out.files += c.n
        out.fileBytes += c.s
      }
    })
  } catch { /* ignore */ }
  return out
}

export interface OverviewInsights {
  messages: {
    total: number
    sent: number
    received: number
    text: number
    image: number
    voice: number
    video: number
    rich: number
    system: number
    revoked: number
  }
  time: {
    activeDays: number
    spanDays: number
    busyHour: number
    busyCount: number
    hourDist: number[]
    deepNightPct: number
    weekendPct: number
    lastActive: string
  }
  relations: {
    total: number
    active: number
    silent: number
    groupsWithMsg: number
    top: Array<{ username: string; name: string; enterpriseName?: string; count: number }>
  }
  moments: { total: number; images: number; videos: number; likes: number; comments: number }
  assets: { favorites: number; emoticons: number; files: number; fileBytes: number; mediaItems: number; mediaBytes: number }
  health: { dbFiles: number; dbBytes: number; ok: boolean }
  extras: OverviewExtras
}

function cellStr(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' || typeof v === 'symbol') return String(v)
  if (v instanceof Uint8Array) return new TextDecoder('utf-8', { fatal: false }).decode(v)
  return ''
}

/** 枚举 decrypted 目录下所有 *.db（不含 -wal/-shm）。 */
function walkDbFiles(dir: string, out: Array<{ path: string; bytes: number }>, depth: number): void {
  if (depth > 4 || !existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      walkDbFiles(p, out, depth + 1)
    } else if (e.name.endsWith('.db') && !e.name.includes('-wal') && !e.name.includes('-shm')) {
      try { out.push({ path: p, bytes: statSync(p).size }) } catch { /* ignore */ }
    }
  }
}

/** 行内计数：按本地类型归一化后分类。 */
function typeBucket(t: number): string {
  const m = t > 0x100000000 ? t % 0x100000000 : t
  if (m === 1) return 'text'
  if (m === 3) return 'image'
  if (m === 34) return 'voice'
  if (m === 43) return 'video'
  if (m === 49) return 'rich'
  if (m === 10000) return 'system'
  if (m === 10002) return 'revoked'
  return 'other'
}

/**
 * Compute overview insights.
 * @param decryptedDir - decrypted data root.
 * @param selfUsername - logged-in account wxid, used to split 发出/收到.
 * @returns the insights snapshot.
 */
export async function queryOverviewInsights(decryptedDir: string, selfUsername?: string): Promise<OverviewInsights> {
  const dec = decryptedDir
  const self = (selfUsername ?? '').trim()
  const sns = existsSync(join(dec, 'sns', 'db_sns', 'sns.db')) ? join(dec, 'sns', 'db_sns', 'sns.db') : join(dec, 'sns', 'sns.db')
  const sig = [
    shardCatalogSig(dec, ['message', 'bizchat']),
    fileSigOf(join(dec, 'contact', 'contact.db')),
    fileSigOf(join(dec, 'session', 'session.db')),
    fileSigOf(sns),
    fileSigOf(join(dec, 'favorite', 'favorite.db')),
    fileSigOf(join(dec, 'emoticon', 'emoticon.db')),
    fileSigOf(join(dec, 'hardlink', 'hardlink.db')),
    fileSigOf(join(dec, 'message', 'message_resource.db')),
  ].join('|')
  return cachedBySigAsync('overview-insights:' + dec + ':' + self, sig, () => computeOverviewInsights(decryptedDir, self), INSIGHTS_TTL_MS)
}

/** 一个分片的**部分聚合**（可加）：分片级增量缓存的单元。 */
interface InsightsShardAgg {
  n: number
  sent: number
  buckets: Record<string, number>
  hourDist: number[]
  dayCounts: Array<[number, number]>
  talker: Array<[string, number]>
  /** 会话 × 日序号 × 条数。趋势窗口用它加总，不再二次打开分片。 */
  talkerDays: Array<[string, Array<[number, number]>]>
  minDay: number
  maxDay: number
  lastActive: number
}

/** 分片级聚合缓存：键 `分片#self#talkerKey`，指纹 `fileSigOf(分片)`（含 SQLite 变更计数器）。 */
const INSIGHTS_SHARD_CACHE_MAX = 64
const insightsShardCache = new Map<string, { sig: string; agg: InsightsShardAgg }>()

/** 磁盘缓存已为哪个数据根 hydrate 过（同一进程只读一次文件）。 */
let shardCacheHydratedFor = ''
/** 本次进程是否有新聚合需要写回磁盘。 */
let shardCacheDirty = false

/**
 * 首次用到时把磁盘缓存灌进内存 Map。
 *
 * 命中与否仍由 `applyCachedShard` 逐字比对 sig 决定，所以这里**不信任文件内容**：
 * 过期/损坏的条目只会变成未命中，不会返回错数。
 * @param dec - 已解密数据根。
 */
function ensureShardCacheHydrated (dec: string): void {
  if (shardCacheHydratedFor === dec) return
  shardCacheHydratedFor = dec
  try {
    const loaded = loadInsightsShardCache<InsightsShardAgg>(insightsShardCachePath(dec))
    for (const [key, entry] of loaded) {
      // 只装**当前键格式**的条目（`分片路径#账号`，两段、不含 `|`）。
      //
      // 为什么要过滤：旧格式键是 `分片#账号#contactSig|sessionSig`，而签名每次启动
      // 都会变 ⇒ 这些条目**永远命中不了**，但只要它们被灌进内存，就会占着
      // `INSIGHTS_SHARD_CACHE_MAX` 的 64 个位置、并在 `persistShardCacheIfDirty`
      // 里被原样写回磁盘 —— 于是真条目永远挤不进去（实测：一次冷跑后 64 条里
      // 仍有 54 条是旧格式死条目）。
      //
      // 丢弃是安全的：`loadInsightsShardCache` 的注释已经写明「不信任文件内容，
      // 过期条目只会变成未命中」。这里只是把「未命中」提前到装载阶段，顺便腾位置。
      if (!isCurrentShardKey(key)) continue
      insightsShardCache.set(key, { sig: entry.sig, agg: entry.agg })
    }
    while (insightsShardCache.size > INSIGHTS_SHARD_CACHE_MAX) {
      const oldest = insightsShardCache.keys().next().value
      if (oldest === undefined) break
      insightsShardCache.delete(oldest)
    }
  } catch { /* 纯缓存：读不到就当没有 */ }
}

/**
 * 把本次新算出的分片聚合原子写回磁盘（失败只留空缓存，不影响查询）。
 * @param dec - 已解密数据根。
 */
function persistShardCacheIfDirty (dec: string): void {
  if (!shardCacheDirty) return
  shardCacheDirty = false
  try {
    const entries: Array<InsightsShardCacheEntry<InsightsShardAgg>> = []
    for (const [key, v] of insightsShardCache) entries.push({ key, sig: v.sig, agg: v.agg })
    saveInsightsShardCache(insightsShardCachePath(dec), entries)
  } catch { /* 写不进去只是下次还要重算 */ }
}

/** 累计量与极值的容器（循环里用 `t` / `b` 两个对象，便于整体抽到模块级纯函数）。 */
interface InsightsTotals {
  total: { n: number; sent: number }
  buckets: Record<string, number>
  hourDist: number[]
  dayCounts: Map<number, number>
  talkerCount: Map<string, number>
}
interface InsightsBounds { minDay: number; maxDay: number; lastActive: number }

/**
 * 循环后的纯计算：最忙小时、深夜条数、周末条数。
 * 抽出来是为了**净缩短** `computeOverviewInsights`（单函数行数棘轮）。
 */
function postProcessInsights (hourDist: number[], dayCounts: Map<number, number>): { busyHour: number; busyCount: number; deepNight: number; weekend: number } {
  let busyHour = 0
  let busyCount = 0
  let deepNight = 0
  for (let i = 0; i < 24; i++) {
    const n = hourDist[i] ?? 0
    if (n > busyCount) { busyCount = n; busyHour = i }
    if (i >= 23 || i <= 5) deepNight += n
  }
  let weekend = 0
  for (const [d, n] of dayCounts) {
    const dow = (d + 4) % 7
    if (dow === 0 || dow === 6) weekend += n
  }
  return { busyHour, busyCount, deepNight, weekend }
}

/** 分片缓存的键：talker 名来自 contact.db + session.db，它们变了就必须换键。 */
/**
 * 分片缓存的键。
 *
 * ## 为什么键里**只**放分片自己（2026-11-30 修正）
 *
 * 原实现是 `file + '#' + self + '#' + sig(contact.db) + '|' + sig(session.db)`。
 * 那两个库签名**不参与正确性校验** —— 命中与否由 `applyCachedShard` 里的
 * `hit.sig !== sig` 逐字比对，而那个 `sig` 是 `fileSigOf(sh.file)`（分片自己的
 * 变更计数器）。库签名只起「让 key 变」的作用。
 *
 * 后果是实测出来的（`.tmp/perf/measure-insights-shardkey.mjs`）：
 * `session.db` 每次启动 WAL checkpoint 都会改变更计数器 ⇒ 整批键不匹配 ⇒
 * 磁盘上 64 条分片缓存（7 个不同签名尾）**一条都命中不了**，冷启动 0% 命中，
 * 重算 13 个分片 / 1,027 张 `Msg_` 表 ≈ **886ms**。
 *
 * 而「库变了就要重算」这层保护**没有丢**：`queryOverviewInsights` 的整份缓存
 * `sig` 仍然逐项包含 contact / session / sns / favorite / emoticon / hardlink /
 * message_resource（见上方 `sig` 数组），任何一个变了整份缓存就失效、往下走到
 * 分片层，那时再用分片自己的 `fileSigOf` 判断该片要不要重算。
 *
 * @param file - 分片 db 的绝对路径。
 * @param self - 登录账号（同一条分片对不同账号的 `sent` 不同，必须区分）。
 */
function shardCacheKey (file: string, self: string): string {
  return file + '#' + self
}

/**
 * 判断一个键是不是**当前格式**（`分片路径#账号`）。
 *
 * 与 {@link shardCacheKey} 必须成对维护 —— 放在一起就是为了让格式只有一个定义点。
 * 用来在装载磁盘缓存时丢掉旧格式的死条目（详见 `ensureShardCacheHydrated`）。
 *
 * 判据刻意宽松（只管「几段、有没有 `|`」），因为 Windows 路径里含有 `:` 和 `\`，
 * 按字符集校验反而容易误杀；真正的正确性由 `applyCachedShard` 的 sig 比对兜住。
 *
 * @param key - 磁盘缓存里的键。
 */
function isCurrentShardKey (key: string): boolean {
  if (key.includes('|')) return false
  // 分片路径 + '#' + 账号 ⇒ 恰好一个 '#'。
  const parts = key.split('#')
  return parts.length === 2 && parts[0] !== '' && parts[1] !== ''
}

/** 拍快照（map/数组都复制一份）。 */
function snapshotTotals (t: InsightsTotals, b: InsightsBounds): { snap: InsightsTotals; bounds: InsightsBounds } {
  return {
    snap: {
      total: { ...t.total },
      buckets: { ...t.buckets },
      hourDist: [...t.hourDist],
      dayCounts: new Map(t.dayCounts),
      talkerCount: new Map(t.talkerCount),
    },
    bounds: { ...b },
  }
}

/** 把分片的部分聚合逐字段加回总量（**不碰数据库** ⇒ 连接纪律棘轮看不见它）。 */
function mergeInsightsShard (t: InsightsTotals, agg: InsightsShardAgg, talkerDays: TalkerDayCounts): void {
  t.total.n += agg.n
  t.total.sent += agg.sent
  for (const [k, v] of Object.entries(agg.buckets)) t.buckets[k] = (t.buckets[k] ?? 0) + v
  for (let i = 0; i < 24; i++) t.hourDist[i] = (t.hourDist[i] ?? 0) + (agg.hourDist[i] ?? 0)
  for (const [d, n] of agg.dayCounts) t.dayCounts.set(d, (t.dayCounts.get(d) ?? 0) + n)
  for (const [k, n] of agg.talker) t.talkerCount.set(k, (t.talkerCount.get(k) ?? 0) + n)
  mergePackedTalkerDays(talkerDays, agg.talkerDays)
}

/** 缓存命中就合并并返回新极值；未命中返回 `null`。**命中路径连数据库都不打开**（省时的来源）。 */
function applyCachedShard (key: string, sig: string, t: InsightsTotals, b: InsightsBounds, talkerDays: TalkerDayCounts): InsightsBounds | null {
  const hit = insightsShardCache.get(key)
  if (!hit || hit.sig !== sig) return null
  mergeInsightsShard(t, hit.agg, talkerDays)
  return {
    minDay: hit.agg.minDay >= 0 && (b.minDay < 0 || hit.agg.minDay < b.minDay) ? hit.agg.minDay : b.minDay,
    maxDay: hit.agg.maxDay >= 0 && hit.agg.maxDay > b.maxDay ? hit.agg.maxDay : b.maxDay,
    lastActive: Math.max(b.lastActive, hit.agg.lastActive),
  }
}

/** 未命中路径的收尾：由"跑完之后 − 快照"得到本分片增量并入缓存。 */
function recordShard (
  key: string,
  sig: string,
  t: InsightsTotals,
  b: InsightsBounds,
  before: { snap: InsightsTotals; bounds: InsightsBounds },
  talkerDays: TalkerDayCounts,
): void {
  const agg: InsightsShardAgg = {
    n: t.total.n - before.snap.total.n,
    sent: t.total.sent - before.snap.total.sent,
    buckets: diffRecord(before.snap.buckets, t.buckets),
    hourDist: t.hourDist.map((v, i) => (v ?? 0) - (before.snap.hourDist[i] ?? 0)),
    dayCounts: diffMapNums(before.snap.dayCounts, t.dayCounts),
    talker: diffMapNums(before.snap.talkerCount, t.talkerCount),
    talkerDays: freezeTalkerDays(talkerDays),
    minDay: b.minDay >= 0 && b.minDay !== before.bounds.minDay ? b.minDay : -1,
    maxDay: b.maxDay > before.bounds.maxDay ? b.maxDay : -1,
    lastActive: b.lastActive > before.bounds.lastActive ? b.lastActive : 0,
  }
  insightsShardCache.set(key, { sig, agg })
  shardCacheDirty = true
  if (insightsShardCache.size > INSIGHTS_SHARD_CACHE_MAX) {
    const oldest = insightsShardCache.keys().next().value
    if (oldest !== undefined) insightsShardCache.delete(oldest)
  }
}

function diffRecord (before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(after)) {
    const d = v - (before[k] ?? 0)
    if (d !== 0) out[k] = d
  }
  return out
}

function diffMapNums<K> (before: Map<K, number>, after: Map<K, number>): Array<[K, number]> {
  const out: Array<[K, number]> = []
  for (const [k, v] of after) {
    const d = v - (before.get(k) ?? 0)
    if (d !== 0) out.push([k, d])
  }
  return out
}

/**
 * 朋友圈内容统计（从 computeOverviewInsights 拆出：单函数行数棘轮 ≤250，且这段是纯扫描）。
 *
 * 只读 SnsTimeLine 并累加 total/images/videos/likes/comments；游标跨 await 必须用
 * withDbAsync（见 db-open 的说明），每 SNS_YIELD_EVERY_ROWS 行让出一次。
 * @param dec - 已解密数据根。
 * @returns 朋友圈计数（读不到时全 0，不影响其它统计）。
 */
async function scanMomentsStats(dec: string): Promise<{ total: number; images: number; videos: number; likes: number; comments: number }> {
  try {
    return (await scanMomentsShared(dec)).stats
  } catch {
    return { total: 0, images: 0, videos: 0, likes: 0, comments: 0 }
  }
}

interface GroupedMessageRow { t: number; h: number; d: number; n: number; s: number; m: number | null }

/** 把一张表的 GROUP BY 行加进洞察总量，并记下会话的按日条数。 */
function absorbGrouped(
  grouped: GroupedMessageRow[],
  /** 会话 `WechatSession.username`；没有可信归属的表传 undefined。 */
  talker: string | undefined,
  totals: InsightsTotals,
  bounds: InsightsBounds,
  talkerDays: TalkerDayCounts,
): InsightsBounds {
  let minDay = bounds.minDay
  let maxDay = bounds.maxDay
  let lastActive = bounds.lastActive
  let tn = 0
  for (const g of grouped) {
    const bucket = typeBucket(g.t)
    totals.buckets[bucket] = (totals.buckets[bucket] ?? 0) + g.n
    totals.total.sent += g.s
    tn += g.n
    const hour = ((g.h % 24) + 24) % 24
    totals.hourDist[hour] = (totals.hourDist[hour] ?? 0) + g.n
    totals.dayCounts.set(g.d, (totals.dayCounts.get(g.d) ?? 0) + g.n)
    if (talker) addTalkerDay(talkerDays, talker, g.d, g.n)
    if (minDay < 0 || g.d < minDay) minDay = g.d
    if (g.d > maxDay) maxDay = g.d
    if (g.m) lastActive = Math.max(lastActive, g.m)
  }
  totals.total.n += tn
  if (talker) totals.talkerCount.set(talker, (totals.talkerCount.get(talker) ?? 0) + tn)
  return { minDay, maxDay, lastActive }
}

/** 没有 local_type 的表不进类型画像，但趋势仍要按日计数（与旧 extras 的列要求一致）。 */
function collectDayGroups(db: DatabaseSync, table: string, talker: string | undefined, talkerDays: TalkerDayCounts): void {
  if (!talker) return
  const rows = db.prepare('SELECT create_time / 86400 AS d, COUNT(*) AS n FROM ' + table + ' GROUP BY d').all() as Array<{ d: number; n: number }>
  for (const row of rows) addTalkerDay(talkerDays, talker, row.d, row.n)
}

async function computeOverviewInsights(decryptedDir: string, self = ''): Promise<OverviewInsights> {
  const dec = decryptedDir
  queryTraceBegin('insights')
  ensureShardCacheHydrated(dec)
  const meta = contactMeta(dec)
  const identity = messageIdentityIndex(dec, ['message', 'bizchat'])
  const names = mergeDisplayNames(dec, identity.usernames)
  const enterpriseNames = meta.enterpriseNames

  // 反向映射必须覆盖消息分片 Name2Id / ChatName2Id，不能只靠会话缓存表。
  const tableToUser = identity.tableToUsername
  queryTraceMark('insights', 'contacts', tableToUser.size)

  const total = { n: 0, sent: 0 }
  const buckets: Record<string, number> = { text: 0, image: 0, voice: 0, video: 0, rich: 0, system: 0, revoked: 0, other: 0 }
  const hourDist = new Array<number>(24).fill(0)
  const dayCounts = new Map<number, number>()
  const talkerCount = new Map<string, number>()
  let minDay = -1
  let maxDay = -1
  let lastActive = 0

  // 累计量容器：与循环**共享同一批对象**（引用共享 ⇒ 循环体一个字都不用改）
  const t: InsightsTotals = { total, buckets, hourDist, dayCounts, talkerCount }
  const talkerDays: TalkerDayCounts = new Map()
  for (const sh of shardCatalogDirs(dec, ['message', 'bizchat'])) {
    // P1-2：每个分片要对它的全部 Msg_ 表各跑一次 GROUP BY 扫描（实测机器上 239 张表）。
    // 分片之间让出一次，排在这个查询后面的请求才有插进来的机会 ——
    // 不透明地"跑完再说"就是「某块一直转圈」的那笔账（：
    // 世界板块自身 13ms，排在 15 秒的词云后面等到 17,008ms）。
    await yieldToLoop()
    // 键只含「分片 + 账号」：库级变化由 `queryOverviewInsights` 的整份 sig 拦住，
    // 分片级变化由下面这行 `fileSigOf(sh.file)` 拦住（见 `shardCacheKey` 的说明）。
    const shardKey = shardCacheKey(sh.file, self)
    const shardSig = fileSigOf(sh.file)
    const hitBounds = applyCachedShard(shardKey, shardSig, t, { minDay, maxDay, lastActive }, talkerDays)
    if (hitBounds) {
      minDay = hitBounds.minDay
      maxDay = hitBounds.maxDay
      lastActive = hitBounds.lastActive
      continue
    }
    const before = snapshotTotals(t, { minDay, maxDay, lastActive })
    const shardDays: TalkerDayCounts = new Map()
    try {
      const db = new DatabaseSync(sh.file, { readOnly: true })
      try {
        // 「自己发了多少条」必须用 `real_sender_id` 经**本分片**的 Name2Id 解析：
        // 每个分片的 Name2Id 是它自己的 id 空间（实测 239 张表的 Name2Id 都能解析出自己）。
        // 旧实现读的是 `is_sender` 列 —— WeChat 4.x 的 Msg_ 表**没有这一列**
        // （0/239 张表有），于是 `SUM('0')` 恒为 0：导出报告里写的是「发出 0 / 收到 139,362」。
        let selfRowId: number | undefined
        if (self) {
          const first = sh.tables.values().next().value
          if (first) {
            for (const [id, name] of first.name2id) {
              if (name === self) { selfRowId = id; break }
            }
            // 老分片可能把登录账号记成空 user_name 行；**只有**本分片找不到显式
            // 账号行时才沿用这条旧约定（与 `messages.ts#shardMarksSelfWithEmptyRow`
            // 同一口径）。反过来无条件认空行，真机上会把另一位群成员的发送量
            // 记成「我发出的」。
            if (selfRowId === undefined) {
              for (const [id, name] of first.name2id) if (name === '') { selfRowId = id; break }
            }
          }
        }
        for (const [table, meta] of sh.tables) {
          if (!meta.cols.has('create_time')) continue
          const talker = tableToUser.get(table)
          if (!meta.cols.has('local_type')) {
            collectDayGroups(db, table, talker, shardDays)
            continue
          }
          const sentExpr = meta.cols.has('real_sender_id') && selfRowId !== undefined
            ? 'SUM(CASE WHEN real_sender_id = ' + selfRowId + ' THEN 1 ELSE 0 END)'
            : '0'
          const grouped = db.prepare(
            'SELECT (local_type & 4294967295) AS t, (create_time / 3600) % 24 AS h, create_time / 86400 AS d, COUNT(*) AS n, ' + sentExpr + ' AS s, MAX(create_time) AS m FROM ' + table + ' GROUP BY t, h, d',
          ).all() as unknown as GroupedMessageRow[]
          const next = absorbGrouped(grouped, talker, t, { minDay, maxDay, lastActive }, shardDays)
          minDay = next.minDay
          maxDay = next.maxDay
          lastActive = next.lastActive
        }
        mergePackedTalkerDays(talkerDays, freezeTalkerDays(shardDays))
      } finally {
        db.close()
      }
    } catch { /* skip shard */ }
    // 把本分片增量入缓存（极值只在"这次真的推动了它"时记入，见 recordShard）
    recordShard(shardKey, shardSig, t, { minDay, maxDay, lastActive }, before, shardDays)
  }

  // 循环后的纯计算抽成模块级助手（单函数行数棘轮：这段搬走让本函数净变短）
  queryTraceMark('insights', 'shards')
  // 本次有新分片聚合 ⇒ 写回磁盘缓存（下次启动直接命中，不用再扫 239 张表）。
  persistShardCacheIfDirty(dec)
  queryTraceMark('insights', 'shards-persist')
  const { busyHour, busyCount, deepNight, weekend } = postProcessInsights(hourDist, dayCounts)
  const totalSafe = Math.max(1, total.n)

  // 关系浓度
  const contactRows: Array<{ username: string; isGroup: boolean; isGh: boolean }> = []
  const cp = join(dec, 'contact', 'contact.db')
  if (existsSync(cp)) {
    try {
      // withDb：原来 `new DatabaseSync` 与 `db.close()` 之间任何一句抛错（PRAGMA 读坏页、
      // SELECT 撞 SQLITE_BUSY）都会跳过 close，而外面的 catch 把它咽成「ignore」。
      withDb(cp, (db) => {
        const cols = new Set((db.prepare('PRAGMA table_info(contact)').all() as Array<{ name: string }>).map(r => r.name))
        if (!cols.has('username')) return
        const lt = cols.has('local_type') ? 'local_type' : '0'
        const df = cols.has('delete_flag') ? 'delete_flag' : '0'
        // 联系人量级（N8 评估）：随后面要建的 per-contact 统计一起用，取回后要遍历两遍
        const rows = db.prepare(`SELECT username, ${lt} AS lt, ${df} AS df FROM contact WHERE (${df} = 0 OR ${df} IS NULL)`).all() as Array<{ username: unknown; lt?: number; df?: number }>
        for (const r of rows) {
          const u = cellStr(r['username'])
          if (!u) continue
          if (u.startsWith('@')) continue
          contactRows.push({ username: u, isGroup: u.includes('@chatroom'), isGh: u.startsWith('gh_') })
        }
      })
    } catch { /* ignore */ }
  }
  queryTraceMark('insights', 'contact-rows', contactRows.length)
  const friendRows = contactRows.filter(r => !r.isGroup && !r.isGh)
  const activeFriends = friendRows.filter(r => talkerCount.has(r.username)).length
  const silentFriends = friendRows.length - activeFriends
  const groupsWithMsg = contactRows.filter(r => r.isGroup && talkerCount.has(r.username)).length
  const top = Array.from(talkerCount.entries())
    .filter(([u]) => !u.includes('@chatroom'))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([u, count]) => {
      let name = names.get(u) ?? ''
      if (!name) {
        // 联系人或会话中没有该账号的可读名称；至少给出不泄漏表 hash 的兜底。
        name = fallbackChatDisplayName(u)
      }
      const enterpriseName = enterpriseNames.get(u)?.trim()
      return { username: u, name, ...(enterpriseName ? { enterpriseName } : {}), count }
    })

  const moments = await scanMomentsStats(dec)
  queryTraceMark('insights', 'moments', moments.total)

  // 资产
  const assets = { favorites: 0, emoticons: 0, files: 0, fileBytes: 0, mediaItems: 0, mediaBytes: 0 }
  assets.favorites = countRows(join(dec, 'favorite', 'favorite.db'), 'fav_db_item')
  assets.emoticons = countRows(join(dec, 'emoticon', 'emoticon.db'), 'kNonStoreEmoticonTable')
  const hardlink = sumHardlinkAssets(dec)
  assets.files += hardlink.files
  assets.fileBytes += hardlink.fileBytes
  const rp = join(dec, 'message', 'message_resource.db')
  if (existsSync(rp)) {
    try {
      withDb(rp, (db) => {
        if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='MessageResourceDetail'").get() !== undefined) {
          const c = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS s FROM MessageResourceDetail').get() as { n: number; s: number }
          assets.mediaItems = c.n
          assets.mediaBytes = c.s
        }
      })
    } catch { /* ignore */ }
  }

  // 数据健康
  queryTraceMark('insights', 'assets')
  const dbs: Array<{ path: string; bytes: number }> = []
  walkDbFiles(dec, dbs, 0)
  const dbBytes = dbs.reduce((a, r) => a + r.bytes, 0)
  queryTraceMark('insights', 'db-walk', dbs.length)

  return {
    messages: {
      total: total.n,
      sent: total.sent,
      received: Math.max(0, total.n - total.sent),
      text: buckets.text ?? 0,
      image: buckets.image ?? 0,
      voice: buckets.voice ?? 0,
      video: buckets.video ?? 0,
      rich: buckets.rich ?? 0,
      system: buckets.system ?? 0,
      revoked: buckets.revoked ?? 0,
    },
    time: {
      activeDays: dayCounts.size,
      spanDays: maxDay >= 0 && minDay >= 0 ? maxDay - minDay + 1 : 0,
      busyHour,
      busyCount,
      hourDist,
      deepNightPct: Math.round((deepNight / totalSafe) * 1000) / 10,
      weekendPct: Math.round((weekend / totalSafe) * 1000) / 10,
      lastActive: lastActive ? new Date(lastActive * 1000).toLocaleString('zh-CN') : '',
    },
    relations: {
      total: friendRows.length,
      active: activeFriends,
      silent: silentFriends,
      groupsWithMsg,
      top,
    },
    moments,
    assets,
    health: { dbFiles: dbs.length, dbBytes, ok: total.n > 0 || contactRows.length > 0 },
    extras: queryOverviewExtras(decryptedDir, talkerDays),
  }
}

function countRows(path: string, table: string): number {
  if (!existsSync(path)) return 0
  try {
    return withDb(path, (db) => {
      const has = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`).get() !== undefined
      if (!has) return 0
      return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    })
  } catch { return 0 }
}
