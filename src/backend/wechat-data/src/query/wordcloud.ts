
/**
 * 词云词频统计（2026-09-25，界面优化阶段 4）。
 *
 * 口径：CJK bigram 计数（与 annual-report 的 top_phrases 同一套生产先例），外加两道过滤——
 * 逐条正文的**实体遮罩 + 停用词过滤 + bigram 统计**都在 `word-match.ts`
 * （本文件只负责取数与组装：分片遍历、zstd 解码、剥 XML、排序取前 N）。
 * 实体保护：contactMeta 的昵称/备注名单（2-8 字）在 bigram 之前整词计数并从文本中遮罩，
 * 人名/群名不会被切成碎片、也不与 bigram 重复上榜。
 *
 * 三种 scope：global（全部消息，可带年份）/ chat（单会话）/ moments（朋友圈帖子正文）。
 * 本地计算、零出网、不落库（按数据指纹缓存 30 秒；词频统计的热路径在 `word-match.ts`）。
 */
import { DatabaseSync } from './db-open.ts'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { cachedBySigAsync, fileSigOf, shardCatalogSig } from './meta.ts'
import { buildEntityMatcher, countText, entityNamesOf, pruneFragmentWords, type EntityMatcher } from './word-match.ts'
import { YIELD_EVERY_CHARS, YIELD_EVERY_ROWS, yieldToLoop } from './search-build.ts'
import { messageTableName, resolveTalkerUsername } from './message-identity.ts'
import { createBoundedCache } from './cache-budget.ts'
import { decodeWordCloudText, MAX_SHARD_ENTITY_NAMES, scanWordCloudShard, type WordCloudShardJob, type WordCloudShardResult } from './wordcloud-shard.ts'

export interface WordCloudOptions {
  scope?: 'global' | 'chat' | 'moments'
  username?: string
  year?: number
  limit?: number
}

export interface WordCloudWord {
  text: string
  count: number
}

export interface WordCloudResult {
  words: WordCloudWord[]
  scanned: number
  /**
   * 这次是**被取消**的（`scanned` 只覆盖扫完的那一部分）—— W2-9.4。
   *
   * 取消不抛错：用户是自己切换了年份/会话，不该看到一句红色报错。
   * 界面据此**不写**这份结果（它是半成品），而调用方拿它去比缓存时也据此拒写。
   */
  canceled?: boolean
}

export type WordCloudShardScheduler = (job: WordCloudShardJob) => Promise<WordCloudShardResult>

export interface WordCloudExecutionOptions {
  scheduleShard?: WordCloudShardScheduler
  signal?: AbortSignal
  /** Optional host guard for account, root and snapshot generation changes. */
  isCurrent?: () => boolean
  /** Stable account/reset identity, excluding live revisions (which use file signatures). */
  cacheScope?: string
}

// Per-shard cache: reuse unchanged shards across catalog updates. Counts are
// keyed by root, table, year and the same contact snapshot used by the scan.
const SHARD_CACHE_MAX = 64
const SHARD_CACHE_MAX_BYTES = 32 * 1024 * 1024
const SHARD_CACHE_MAX_ENTRY_BYTES = 8 * 1024 * 1024

interface ShardScanCacheEntry {
  sig: string
  counts: Map<string, number>
  scanned: number
}

/**
 * 估算单个分片缓存的常驻成本。
 *
 * 每个词条不只是字符串本身：Map entry、字符串头和 number 槽都会占内存。这里用
 * 保守常量计入开销，避免「只限 64 个分片，但每个分片几万唯一词」仍然突破预算。
 */
function shardScanCacheBytes(entry: ShardScanCacheEntry): number {
  let bytes = 64 + entry.sig.length * 2
  for (const word of entry.counts.keys()) bytes += 32 + word.length * 2
  return bytes
}

const shardScanCache = createBoundedCache<string, ShardScanCacheEntry>({
  label: 'wordcloud-shard-scan',
  maxEntries: SHARD_CACHE_MAX,
  maxTotal: SHARD_CACHE_MAX_BYTES,
  maxEntry: SHARD_CACHE_MAX_ENTRY_BYTES,
  sizeOf: shardScanCacheBytes,
})

/** 把一个分片的词频并进总数。 */
function mergeCounts (into: Map<string, number>, from: Map<string, number>): void {
  for (const [k, v] of from) into.set(k, (into.get(k) ?? 0) + v)
}

// The pilot only pays worker startup/clone costs for at least two substantial
// cold shards. A warm shard or lone miss still takes the normal serial path.
const PARALLEL_MIN_SHARD_BYTES = 4 * 1024 * 1024
const SHARD_YIELD = { yieldRows: YIELD_EVERY_ROWS, yieldChars: YIELD_EVERY_CHARS }

type ScanRun = {
  scheduleShard?: WordCloudShardScheduler
  cacheScope?: string
  cancel: AbortController
  cancelFlag?: SharedArrayBuffer
}

interface MessageScanOptions extends ScanRun {
  username: string
  year: number | undefined
  contactSig: string
  entityNames: readonly string[]
}

function waitUnlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const abort = () => resolve(undefined)
    void work.then(value => {
      signal.removeEventListener('abort', abort)
      resolve(value)
    }, error => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

function signalShardWorkers(run: Pick<ScanRun, 'cancelFlag'>): void {
  if (run.cancelFlag) Atomics.store(new Int32Array(run.cancelFlag), 0, 1)
}

function cancelScan(run: ScanRun): void {
  signalShardWorkers(run)
  run.cancel.abort()
}

// Even a superseded request keeps its slots until its two worker calls settle.
// Do not flood the worker lane with another pair on every slider update.
let drainingShardPair: Promise<void> | undefined

async function scheduleShardPair(
  scheduler: WordCloudShardScheduler,
  jobs: readonly [WordCloudShardJob, WordCloudShardJob],
  isCancelled: () => boolean,
  run: ScanRun,
): Promise<[WordCloudShardResult, WordCloudShardResult] | undefined> {
  while (drainingShardPair) {
    await waitUnlessAborted(drainingShardPair, run.cancel.signal)
    if (isCancelled()) return undefined
  }
  if (isCancelled()) return undefined
  let workerFailed = false
  const submit = async (job: WordCloudShardJob): Promise<WordCloudShardResult> => {
    if (isCancelled()) return { status: 'canceled' }
    try {
      const result = await scheduler(job)
      if (result.status === 'canceled' && !workerFailed) cancelScan(run)
      return isCancelled() ? { status: 'canceled' } : result
    } catch (error) {
      workerFailed = true
      signalShardWorkers(run)
      throw error
    }
  }
  const first = submit(jobs[0])
  const second = submit(jobs[1])
  drainingShardPair = Promise.allSettled([first, second]).then(() => { drainingShardPair = undefined })
  const combined = Promise.all([first, second]).catch(error => {
    if (isCancelled()) return undefined
    // Keep actual failures distinct from user cancellation. No inline retry.
    throw new Error('词云计算暂时失败，请稍后重试', { cause: error })
  })
  return waitUnlessAborted(combined, run.cancel.signal)
}

function shardIsLarge(path: string): boolean {
  try { return statSync(path).size >= PARALLEL_MIN_SHARD_BYTES } catch { return false }
}

/** Message shards merge in catalog traversal order, not worker completion order. */
async function scanMessages(decryptedDir: string, opts: MessageScanOptions, counts: Map<string, number>, matcher: EntityMatcher, isCancelled: () => boolean): Promise<{ scanned: number; canceled: boolean }> {
  const msgDir = join(decryptedDir, 'message')
  if (!existsSync(msgDir)) return { scanned: 0, canceled: false }
  const { year, contactSig, entityNames, cacheScope, cancelFlag } = opts
  const start = year ? Math.floor(new Date(year, 0, 1).getTime() / 1000) : 0
  const end = year ? Math.floor(new Date(year + 1, 0, 1).getTime() / 1000) : Number.MAX_SAFE_INTEGER
  const table = opts.username ? messageTableName(opts.username) : null
  const files = readdirSync(msgDir).filter(f =>
    f.endsWith('.db') && !f.includes('_shm') && !f.includes('_wal') && !f.includes('monitor_cache')
    && !f.includes('media') && !f.includes('resource') && !f.includes('fts'))
  // The absolute/root-specific path, exact table, year and contact lexicon all
  // affect counts. Keep the contact signature in the entry instead of retaining
  // a separate cache entry for each edit of contact.db.
  const keyFor = (path: string) => JSON.stringify([path, table, String(year ?? '')])
  const signature = (fileSig: string) => JSON.stringify([fileSig, contactSig, cacheScope])
  let scheduler = entityNames.length <= MAX_SHARD_ENTITY_NAMES ? opts.scheduleShard : undefined
  const eligible = new Set<number>()
  if (scheduler) {
    for (const [i, file] of files.entries()) {
      if (isCancelled()) return { scanned: 0, canceled: true }
      const path = join(msgDir, file)
      if (shardIsLarge(path) && shardScanCache.get(keyFor(path))?.sig !== signature(fileSigOf(path))) eligible.add(i)
    }
    if (eligible.size < 2) scheduler = undefined
  }

  let scanned = 0
  let pending: { index: number; result: WordCloudShardResult; fileSig: string } | undefined
  const mergeShard = (key: string, before: string, words: Map<string, number>, rows: number): void => {
    mergeCounts(counts, words)
    scanned += rows
    if (before) shardScanCache.set(key, { sig: signature(before), counts: words, scanned: rows })
  }
  const stale = () => {
    counts.clear()
    cancelScan(opts)
    return { scanned: 0, canceled: true }
  }

  for (const [i, file] of files.entries()) {
    if (isCancelled()) return { scanned, canceled: true }
    const path = join(msgDir, file)
    const cacheKey = keyFor(path)
    const before = fileSigOf(path)
    const hit = shardScanCache.get(cacheKey)
    if (before && hit?.sig === signature(before)) {
      if (pending?.index === i) pending = undefined
      mergeCounts(counts, hit.counts)
      scanned += hit.scanned
      continue
    }

    let fromWorker: WordCloudShardResult | undefined
    let workerSig = before
    if (pending?.index === i) {
      fromWorker = pending.result
      workerSig = pending.fileSig
      pending = undefined
    } else if (scheduler && eligible.has(i)) {
      let next = i + 1
      while (next < files.length && !eligible.has(next)) next += 1
      const nextFile = files[next]
      if (nextFile !== undefined) {
        const nextPath = join(msgDir, nextFile)
        const nextSig = fileSigOf(nextPath)
        const job = (path: string): WordCloudShardJob => ({ path, table, start, end, entityNames, cancelFlag })
        const pair = await scheduleShardPair(scheduler, [job(path), job(nextPath)], isCancelled, opts)
        if (isCancelled() || !pair || pair.some(result => result.status === 'canceled')) {
          cancelScan(opts)
          return { scanned, canceled: true }
        }
        if (pair.some(result => result.status === 'overflow')) scheduler = undefined
        fromWorker = pair[0]
        pending = { index: next, result: pair[1], fileSig: nextSig }
      }
    }
    if (fromWorker && fileSigOf(path) !== workerSig) return stale()
    if (fromWorker?.status === 'ok') {
      mergeShard(cacheKey, workerSig, fromWorker.counts, fromWorker.scanned)
      continue
    }
    if (fromWorker?.status === 'skipped') continue

    // Payload overflow is an explicit handoff, not a worker/queue failure.
    // Recompute only the unmerged shard using the historical yielding path;
    // its complete, untruncated vocabulary is still needed for global pruning.
    const local = new Map<string, number>()
    const serial = scanWordCloudShard({ path, table, start, end }, local, matcher, SHARD_YIELD)
    try {
      for (;;) {
        const step = serial.next()
        if (step.done) {
          if (isCancelled()) return { scanned, canceled: true }
          if (fileSigOf(path) !== before) return stale()
          if (step.value.status === 'ok') mergeShard(cacheKey, before, local, step.value.scanned)
          break
        }
        await yieldToLoop()
        if (isCancelled()) return { scanned: scanned + step.value, canceled: true }
      }
    } finally { serial.return({ status: 'skipped' }) }
    await yieldToLoop()
  }
  return { scanned, canceled: isCancelled() }
}

/** 朋友圈 db 的候选路径（与 {@link scanMoments} 同一份清单，缓存签名要用）。 */
const MOMENTS_DB_PATHS = ['sns/db_sns/sns.db', 'sns/sns.db'] as const

/** 朋友圈扫描：sns.db 的 SnsTimeLine.content（帖子正文，剥 XML 后计词）。 */
async function scanMoments(decryptedDir: string, counts: Map<string, number>, matcher: EntityMatcher, isCancelled: () => boolean = () => false): Promise<{ scanned: number; canceled: boolean }> {
  let scanned = 0
  for (const rel of MOMENTS_DB_PATHS) {
    if (isCancelled()) return { scanned, canceled: true }
    const p = join(decryptedDir, ...rel.split('/'))
    if (!existsSync(p)) continue
    let db: DatabaseSync | null = null
    try { db = new DatabaseSync(p, { readOnly: true }) } catch { continue }
    try {
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='SnsTimeLine'").get() === undefined) return { scanned, canceled: false }
      const cols = new Set((db.prepare('PRAGMA table_info(SnsTimeLine)').all() as Array<{ name: string }>).map(r => r.name))
      const contentCol = cols.has('content') ? 'content' : (cols.has('Content') ? 'Content' : null)
      if (!contentCol) return { scanned, canceled: false }
      let sinceYieldRows = 0
      let sinceYieldChars = 0
      for (const r of db.prepare(`SELECT ${contentCol} AS c FROM SnsTimeLine`).iterate() as Iterable<{ c: unknown }>) {
        const text = decodeWordCloudText(r.c)
        if (!text) continue
        scanned += 1
        countText(text, counts, matcher)
        sinceYieldRows += 1
        sinceYieldChars += text.length
        // 行级 / 字符级**双阈值**让出（2026-09-28 实测后补）：
        // 朋友圈正文是**长文本** —— 本机真实数据实测 `wordcloud(moments)` 的最长独占
        // 是 **111ms**，而同一轮里 `global` 只有 41ms。原因就是"每 2000 行让出一次"
        // 这个只按行数的阈值：2000 条长正文和 2000 条短消息完全不是一个量级。
        // `search-build.ts:276` 早就为此立了 `YIELD_EVERY_CHARS`，这里对齐同一条口径：
        // 行多但都短、行少但都很长，两种形状都要让出。
        if (sinceYieldRows >= YIELD_EVERY_ROWS || sinceYieldChars >= YIELD_EVERY_CHARS) {
          sinceYieldRows = 0
          sinceYieldChars = 0
          await yieldToLoop()
          // W2-9.4：让出点就是检查点 —— 单个 sns.db 也能中途停，不必等它整张扫完。
          if (isCancelled()) return { scanned, canceled: true }
        }
      }
      return { scanned, canceled: false }
    } finally { db.close() }
  }
  return { scanned, canceled: false }
}

/** 缓存里保留的词数上界（大到远超前端的 limit，小到不会把内存撑起来）。 */
const MAX_CACHED_WORDS = 2000

/** 真正算一遍（不缓存）。`words` 是**全量排序后的前 MAX_CACHED_WORDS**，由调用方按 limit 切片。 */
async function computeWordCloud(decryptedDir: string, scope: Scope, username: string, year: number | undefined, contactSig: string, run: ScanRun, isCancelled: () => boolean): Promise<WordCloudResult> {
  const counts = new Map<string, number>()
  // 实体名表本身要开 contact 库读全部昵称（几百到几千条），让出一次再进主扫描。
  await yieldToLoop()
  if (isCancelled()) return emptyCanceled()
  const entityNames = entityNamesOf(decryptedDir)
  if (isCancelled() || fileSigOf(join(decryptedDir, 'contact', 'contact.db')) !== contactSig) return emptyCanceled()
  const matcher = buildEntityMatcher(entityNames)
  let scanned = 0
  let canceled = false
  //
  // W2-9.4：取消**不抛错**，返回已经算完的那一部分 —— 与本仓其它取消通道同一口径
  //（「停止生成」「取消 whisper 下载」都是这么做的）。抛错的话前端只能当成失败提示，
  // 而用户明明是自己切换了年份/会话，不该看到一句红色报错。
  if (scope === 'moments') {
    const r = await scanMoments(decryptedDir, counts, matcher, isCancelled)
    scanned = r.scanned
    canceled = r.canceled
  } else {
    const r = await scanMessages(decryptedDir, { ...run, username, year, contactSig, entityNames }, counts, matcher, isCancelled)
    scanned = r.scanned
    canceled = r.canceled
  }
  // 碎片剪枝（2026-09-30）：词表原来混着「级别最高 → 别最」这类二元切片，用户看到的是
  // 「念不出来的词条」。判据与边界写在 `word-match.ts` 的 `pruneFragmentWords` 上。
  // 这一趟是 O(不同二元组数) 的收尾计算，量级远小于扫描；让出一次再进，与上面的纪律一致。
  await yieldToLoop()
  pruneFragmentWords(counts, matcher)
  const words = Array.from(counts.entries())
    .filter(([, n]) => n >= 2) // 只出现 1 次的词对词云没有统计意义
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_CACHED_WORDS)
  return { words, scanned, canceled: canceled || isCancelled() }
}

const WORDCLOUD_TTL_MS = 30_000
type Scope = NonNullable<WordCloudOptions['scope']>

/** True until the response's account/root is no longer the caller's active one. */
function isCurrent(execution: WordCloudExecutionOptions): boolean {
  try { return !execution.signal?.aborted && execution.isCurrent?.() !== false } catch { return false }
}

interface WordCloudFlight extends ScanRun {
  key: string
  sig: string
  root: string
  result: Promise<WordCloudResult>
  callers: Set<() => boolean>
  hideResult: boolean
}

// New parameters supersede an older run in the same scope only. Identical
// requests (including fingerprint, excluding limit) share a run and its flag.
const wordcloudFlights = new Map<Scope, WordCloudFlight>()

function emptyCanceled(): WordCloudResult {
  return { words: [], scanned: 0, canceled: true }
}

/** Compute/copy a word cloud for the requested scope, keeping the 30s signature cache. */
export async function queryWordCloud(decryptedDir: string, options?: WordCloudOptions, execution: WordCloudExecutionOptions = {}): Promise<WordCloudResult> {
  if (!isCurrent(execution)) return emptyCanceled()
  const scope = options?.scope ?? 'global'
  const limit = Math.max(1, Math.min(400, Math.floor(options?.limit ?? 60)))
  const requestedUsername = (options?.username ?? '').trim()
  if (scope === 'chat' && requestedUsername === '') {
    throw new Error('scope=chat 需要 username（会话的 talker）')
  }
  const username = scope === 'chat' ? resolveTalkerUsername(decryptedDir, requestedUsername) : ''
  if (scope === 'chat' && username === '') {
    throw new Error('无法解析会话身份；旧消息表 hash 已失效')
  }
  const year = options?.year
  const contactPath = join(decryptedDir, 'contact', 'contact.db')
  const contactSig = fileSigOf(contactPath)
  const dataSig = () => scope === 'moments'
    ? MOMENTS_DB_PATHS.map((rel) => rel + ':' + fileSigOf(join(decryptedDir, ...rel.split('/')))).join('|')
    : shardCatalogSig(decryptedDir, ['message'])
  const initialDataSig = dataSig()
  const sig = JSON.stringify([initialDataSig, contactSig, execution.cacheScope])
  const key = `wordcloud:${scope}:${username}:${year ?? 'all'}:${JSON.stringify(decryptedDir)}`
  const caller = () => isCurrent(execution)
  const current = wordcloudFlights.get(scope)
  let flight: WordCloudFlight
  if (current?.key === key && current.sig === sig && !current.cancel.signal.aborted && [...current.callers].some(check => check())) {
    flight = current
    flight.callers.add(caller)
  } else {
    if (current) {
      current.hideResult = current.root !== decryptedDir || current.cacheScope !== execution.cacheScope
      cancelScan(current)
    }
    const cancel = new AbortController()
    const scheduleShard = scope === 'global' ? execution.scheduleShard : undefined
    const run = { scheduleShard, cacheScope: execution.cacheScope, cancel, cancelFlag: scheduleShard ? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT) : undefined }
    const callers = new Set([caller])
    const isCancelled = (): boolean => {
      if (cancel.signal.aborted) return true
      for (const check of callers) if (check()) return false
      cancelScan(run)
      return true
    }
    async function readCache(): Promise<WordCloudResult> {
      let loaded = false
      const read = () => cachedBySigAsync(
        key, sig,
        async () => {
          loaded = true
          const result = await computeWordCloud(decryptedDir, scope, username, year, contactSig, run, isCancelled)
          // Detect a file/catalog update that raced any already-merged shard.
          if (!result.canceled && (dataSig() !== initialDataSig || fileSigOf(contactPath) !== contactSig)) return emptyCanceled()
          return result
        },
        WORDCLOUD_TTL_MS,
        (v) => v.canceled !== true && !isCancelled() && contactSig === fileSigOf(contactPath),
      )
      // A -> B -> A can rejoin the generic cache's older A while it is
      // unwinding. Do not inherit that canceled flight or reset its flag.
      try {
        const full = await read()
        if (loaded || !full.canceled || isCancelled()) return full
      } catch (error) {
        if (loaded || isCancelled()) throw error
      }
      return read()
    }
    flight = { ...run, key, sig, root: decryptedDir, result: readCache(), callers, hideResult: false }
    wordcloudFlights.set(scope, flight)
    const remove = () => { if (wordcloudFlights.get(scope) === flight) wordcloudFlights.delete(scope) }
    void flight.result.then(remove, remove)
  }
  try {
    const full = execution.signal ? await waitUnlessAborted(flight.result, execution.signal) : await flight.result
    if (!full || !caller() || flight.hideResult) return emptyCanceled()
    return { words: full.words.slice(0, limit), scanned: full.scanned, canceled: full.canceled === true || flight.cancel.signal.aborted }
  } catch (error) {
    if (!caller() || flight.hideResult || flight.cancel.signal.aborted) return emptyCanceled()
    throw error
  } finally {
    flight.callers.delete(caller)
    if (flight.callers.size === 0 && wordcloudFlights.get(scope) === flight) cancelScan(flight)
  }
}
