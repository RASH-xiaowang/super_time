/**
 * Unified search across local WeChat data domains: messages (index), contacts,
 * moments, favorites, files, and records. Every domain is best-effort and
 * returns its own typed hit shape; one failed domain never blocks the others.
 *
 * 每个域的连接都经 `withDb` 打开 —— catch 分支只负责降级成空结果，
 * 句柄由 `withDb` 的 finally 关掉（P0-1：原先 catch 拿不到 try 内的 `const db`，
 * 一次查询抛错就永久泄漏一个 SQLite 句柄）。
 *
 * 2026-11-29 按域拆成四份（M21 单文件上限 1000）：本文件只剩**总控**
 * （范围预处理、域循环、快照收尾）。域实现分别在
 * `unified-search-shared/social/assets.ts`，下面 `export *` 原样转发 ⇒
 * 所有既有 import 点一行都不用改。
 */
import type { UnifiedSearchResourceDomain, UnifiedSearchSnapshot } from '../types.ts'
import { resolveTalkerUsername } from './message-identity.ts'
import { searchIndexMessages, searchIndexMessagesCancellable, type SearchControl } from './search.ts'
import { join } from 'node:path'
import { searchFiles, searchRecords } from './unified-search-assets.ts'
import type { UnifiedSearchPrepared } from './unified-search-assets.ts'
import { dayRange, searchContacts, validDay } from './unified-search-shared.ts'
import type { DomainErrorMap, DomainFailure, UnifiedSearchOptions } from './unified-search-shared.ts'
import { searchFavorites, searchMoments } from './unified-search-social.ts'

// 兼容入口：拆出去的类型与域函数全部原样转发。
export * from './unified-search-shared.ts'
export { searchFavorites, searchMoments } from './unified-search-social.ts'
export { searchFiles, searchRecords } from './unified-search-assets.ts'

function emptyUnifiedSnapshot(
  query: string,
  domainErrors: DomainErrorMap,
): UnifiedSearchSnapshot {
  return {
    query,
    messages: [],
    contacts: [],
    moments: [],
    favorites: [],
    files: [],
    records: [],
    ...(Object.keys(domainErrors).length > 0
      ? { domainErrors: domainErrors as UnifiedSearchSnapshot['domainErrors'] }
      : {}),
  }
}

/**
 * 同步与可取消入口共享同一份范围校验，避免两条链路对非法日期/会话范围给出不同答案。
 */
function prepareUnifiedSearch(
  query: string,
  limit?: number,
  options: UnifiedSearchOptions = {},
): UnifiedSearchPrepared {
  const q = (query || '').trim()
  const domains = options.domains !== undefined && options.domains.length > 0
    ? new Set(options.domains)
    : undefined
  // 工具可以一次要 60 条；全局搜索面板保持旧上限 12，避免每次按键拉回大页。
  const cap = Math.min(Math.max(limit ?? 6, 1), domains !== undefined ? 60 : 12)
  const failures: DomainFailure[] = []
  const from = (options.from ?? '').trim()
  const to = (options.to ?? '').trim()
  const fromValid = from === '' || validDay(from)
  const toValid = to === '' || validDay(to)
  const domainErrors: DomainErrorMap = {}

  if (!fromValid || !toValid || (from !== '' && to !== '' && from > to)) {
    const message = '日期范围必须是合法的 YYYY-MM-DD，且 from 不能晚于 to'
    for (const key of ['contacts', 'moments', 'favorites', 'files', 'records'] as const) {
      domainErrors[key] = { code: 'unsupported_scope', message }
    }
    return { ok: false, snapshot: emptyUnifiedSnapshot(q, domainErrors) }
  }

  const range = from !== '' || to !== '' ? dayRange(from, to) : undefined
  // 联系人没有可过滤的时间列：带日期范围时必须明确报不支持，不能返回未过滤的联系人。
  if (q && range) {
    failures.push({
      domain: '联系人',
      key: 'contacts',
      reason: 'unsupported_scope: 联系人检索没有时间列，无法应用日期范围',
    })
  }
  return { ok: true, q, cap, range, failures, domainErrors, ...(domains !== undefined ? { domains } : {}) }
}

/** 把域失败映射成统一快照诊断；同步/异步入口只共用这一份收尾逻辑。 */
function finishUnifiedSnapshot(
  snapshot: UnifiedSearchSnapshot,
  failures: DomainFailure[],
  domainErrors: DomainErrorMap,
): UnifiedSearchSnapshot {
  for (const failure of failures) {
    const unsupported = failure.reason.startsWith('unsupported_scope:')
    const notConfigured = failure.reason.startsWith('not_configured:')
    domainErrors[failure.key] = {
      code: unsupported ? 'unsupported_scope' : notConfigured ? 'not_configured' : 'read_failed',
      message: failure.reason.replace(/^(?:unsupported_scope|not_configured):\s*/, ''),
    }
  }
  if (Object.keys(domainErrors).length > 0) {
    snapshot.domainErrors = domainErrors as UnifiedSearchSnapshot['domainErrors']
  }
  const readFailures = failures.filter(failure =>
    !failure.reason.startsWith('unsupported_scope:') && !failure.reason.startsWith('not_configured:'))
  // 去重保序：朋友圈那条会连着试两个候选路径，一次失败可能记两笔。
  const domainList = (list: DomainFailure[]): string => {
    const seen = new Set<string>()
    const parts: string[] = []
    for (const f of list) {
      if (seen.has(f.domain)) continue
      seen.add(f.domain)
      parts.push(f.domain)
    }
    return parts.join('、')
  }
  if (readFailures.length > 0) {
    snapshot.readError = `${domainList(readFailures)}读取失败（${readFailures[0]?.reason ?? '库打不开'}）—— 这不是「没有结果」`
  } else {
    const notConfigured = failures.filter(failure => failure.reason.startsWith('not_configured:'))
    if (notConfigured.length > 0) {
      snapshot.readError = `${domainList(notConfigured)}尚未配置或生成（${notConfigured[0]?.reason.replace(/^not_configured:\s*/, '') ?? '库不存在'}）—— 这不是「没有结果」`
    }
  }
  return snapshot
}

/**
 * 在资源域之间让出 worker 消息泵。
 *
 * node:sqlite 是同步 API，单条查询内部无法被 AbortSignal 抢占；这里保证每个域执行前后
 * 都至少让事件循环跑一次，使 `cancelSearch` RPC 能及时进入 worker，并在进入下一个域前收尾。
 * 消息兜底扫描另有逐行取消点，见 `searchIndexMessagesCancellable`。
 */
async function yieldUnifiedSearch(ctrl?: SearchControl): Promise<boolean> {
  if (ctrl?.signal?.aborted) return true
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  return ctrl?.signal?.aborted === true
}

/**
 * Run the unified local search synchronously for existing query/tool callers.
 * @param decryptedDir - decrypted data root.
 * @param query - search term.
 * @param limit - max hits per domain (default 6).
 * @param options - optional hard scope (`from` / `to` / `username`).
 * @returns the unified snapshot.
 */
export function searchUnified(
  decryptedDir: string,
  query: string,
  limit?: number,
  options: UnifiedSearchOptions = {},
): UnifiedSearchSnapshot {
  const prepared = prepareUnifiedSearch(query, limit, options)
  if (!prepared.ok) return prepared.snapshot
  const { q, cap, range, failures, domainErrors, domains } = prepared
  const requestedUsername = (options.username ?? '').trim()
  const username = requestedUsername ? resolveTalkerUsername(decryptedDir, requestedUsername) : ''
  // A legacy hash with no owner must not silently broaden the search to every
  // conversation. Return a scoped empty result instead.
  if (requestedUsername && !username) {
    return finishUnifiedSnapshot(emptyUnifiedSnapshot(q, domainErrors), failures, domainErrors)
  }
  // 没有显式指定域时保持旧语义：空查询不打开任何资源库。
  // 指定了域（工具路径）时，空查询 = 列该域最近的条目。
  const runAll = domains === undefined
  const shouldRun = (domain: UnifiedSearchResourceDomain): boolean =>
    domains !== undefined ? domains.has(domain) : q !== ''
  // 时间过滤在消息层是后置的：先多取一些原始命中，避免前 cap 条全在范围外
  // 时把范围内的结果错误地截掉。
  const messageCap = range ? Math.min(Math.max(cap * 10, cap), 300) : cap
  const messages = runAll && q
    ? searchIndexMessages(decryptedDir, q, messageCap, username || undefined).hits
    : []
  const filteredMessages = range
    ? messages.filter(hit =>
      (range.fromSec === 0 || hit.create_time >= range.fromSec)
      && (range.toSec === 0 || hit.create_time <= range.toSec),
    ).slice(0, cap)
    : messages
  const snapshot: UnifiedSearchSnapshot = {
    query: q,
    messages: filteredMessages,
    contacts: runAll && q && !range ? searchContacts(failures, decryptedDir, q, cap, username || undefined) : [],
    moments: shouldRun('moments') ? searchMoments(failures, decryptedDir, q, cap, range, username || undefined, options) : [],
    favorites: shouldRun('favorites') ? searchFavorites(failures, decryptedDir, q, cap, range, username || undefined, options) : [],
    files: shouldRun('files') ? searchFiles(failures, decryptedDir, q, cap, range, username || undefined, options) : [],
    records: shouldRun('records') ? searchRecords(failures, decryptedDir, q, cap, range, username || undefined, options) : [],
  }
  return finishUnifiedSnapshot(snapshot, failures, domainErrors)
}

/**
 * 可取消的全局搜索（界面链路专用）。
 *
 * 取消后返回**已扫描域的部分结果**并带 `cancelled: true`，不会把未扫描域伪装成
 * 「确实没有命中」。不带令牌时结果与 {@link searchUnified} 相同，只是异步执行。
 * @param decryptedDir - decrypted data root.
 * @param query - search term.
 * @param limit - max hits per domain (default 6).
 * @param options - optional hard scope (`from` / `to` / `username`).
 * @param ctrl - optional AbortSignal-backed search control.
 * @returns unified snapshot, with `cancelled: true` when interrupted.
 */
export async function searchUnifiedCancellable(
  decryptedDir: string,
  query: string,
  limit?: number,
  options: UnifiedSearchOptions = {},
  ctrl?: SearchControl,
): Promise<UnifiedSearchSnapshot> {
  const prepared = prepareUnifiedSearch(query, limit, options)
  if (!prepared.ok) return prepared.snapshot
  const { q, cap, range, failures, domainErrors, domains } = prepared
  const runAll = domains === undefined
  const shouldRun = (domain: UnifiedSearchResourceDomain): boolean =>
    domains !== undefined ? domains.has(domain) : q !== ''
  const snapshot = emptyUnifiedSnapshot(q, domainErrors)
  if (q === '' && runAll) return finishUnifiedSnapshot(snapshot, failures, domainErrors)

  if (ctrl?.signal?.aborted) {
    snapshot.cancelled = true
    return finishUnifiedSnapshot(snapshot, failures, domainErrors)
  }

  const requestedUsername = (options.username ?? '').trim()
  const username = requestedUsername ? resolveTalkerUsername(decryptedDir, requestedUsername) : ''
  if (requestedUsername && !username) {
    return finishUnifiedSnapshot(snapshot, failures, domainErrors)
  }
  let cancelled = false
  if (runAll && q !== '') {
    const messageCap = range ? Math.min(Math.max(cap * 10, cap), 300) : cap
    const messageResult = await searchIndexMessagesCancellable(
      decryptedDir,
      q,
      messageCap,
      username || undefined,
      ctrl,
    )
    snapshot.messages = range
      ? messageResult.hits.filter(hit =>
        (range.fromSec === 0 || hit.create_time >= range.fromSec)
        && (range.toSec === 0 || hit.create_time <= range.toSec),
      ).slice(0, cap)
      : messageResult.hits
    cancelled = messageResult.cancelled === true
    if (!cancelled) cancelled = await yieldUnifiedSearch(ctrl)
    if (!cancelled && q && !range) {
      snapshot.contacts = searchContacts(failures, decryptedDir, q, cap, username || undefined)
      cancelled = await yieldUnifiedSearch(ctrl)
    }
  }
  if (!cancelled && shouldRun('moments')) {
    snapshot.moments = searchMoments(failures, decryptedDir, q, cap, range, username || undefined, options)
    cancelled = await yieldUnifiedSearch(ctrl)
  }
  if (!cancelled && shouldRun('favorites')) {
    snapshot.favorites = searchFavorites(failures, decryptedDir, q, cap, range, username || undefined, options)
    cancelled = await yieldUnifiedSearch(ctrl)
  }
  if (!cancelled && shouldRun('files')) {
    snapshot.files = searchFiles(failures, decryptedDir, q, cap, range, username || undefined, options)
    cancelled = await yieldUnifiedSearch(ctrl)
  }
  if (!cancelled && shouldRun('records')) {
    snapshot.records = searchRecords(failures, decryptedDir, q, cap, range, username || undefined, options)
    cancelled = await yieldUnifiedSearch(ctrl)
  }
  if (cancelled) snapshot.cancelled = true
  return finishUnifiedSnapshot(snapshot, failures, domainErrors)
}

/** hardlink 表 → 文件大类。 */
function fileCategory(table: string): string {
  if (table.startsWith('image_')) return 'image'
  if (table.startsWith('video_')) return 'video'
  return 'file'
}

