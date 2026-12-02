/**
 * 朋友圈媒体层的 React 侧：封面兜底、IndexedDB 恢复、网格排空与灯箱接线
 * （原 `moments-media.ts` 的第 927–1316 行）。
 *
 * @module moments-media-hook
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MomentItem } from '@deepseek-ai/dsh-wechat-data/types'
import {
  apiGetArticleCovers,
  apiGetSnsImageDataUrl,
  apiGetSnsVideoCoverDataUrl,
  snsMediaCacheGet,
  snsMediaCacheGetMany,
  snsMediaCacheSet,
} from '../api.ts'
import { getDataIdentitySnapshot } from '../cache.ts'
import { drainSnsWorkPool, createSnsRequestJoiner } from './moments-media-scheduler.ts'
import { capRecord } from '../utils/misc.ts'
import { ARTICLE_COVER_CACHE_MAX, SNS_IMG_CACHE_MAX, imgKey } from './moments-support.tsx'
import type { MomentRow } from './moments-rows.ts'
import {
  COVER_BATCH,
  MEDIA_BATCH,
  MEDIA_RETRY_MAX,
  MOMENTS_COVER_ATTEMPT_MAX,
  MOMENTS_MEDIA_KEY_CACHE_MAX,
  MOMENTS_MEDIA_QUEUE_MAX,
  SNS_ERR_CACHE_MAX,
  SNS_IMG_RESTORE_MAX,
  isOffline,
} from './moments-media-limits.ts'
import { BoundedMediaMap, BoundedMediaSet } from './moments-media-sets.ts'
import type {
  MediaKeySpec,
  MomentsMediaInput,
  SnsImageEntries,
  SnsImageEntry,
  SnsImageRequestOptions,
  SnsOriginalResolverDeps,
  ViewerImage,
} from './moments-media-types.ts'
import {
  buildSnsImageRequestOptions,
  collectMediaKeys,
  momentImageSpec,
  momentGridImages,
  pendingCovers,
  snsImageQuality,
  snsQualitySatisfies,
  snsStorageKey,
  videoCoverKey,
} from './moments-media-spec.ts'
import {
  createCancellableHeavyRpcLane,
  enqueueIntersecting,
  enqueueMomentsAhead,
  gridSource,
  isInViewport,
  needsHeavyRpcLane,
  queueMediaSpec,
  requeueAfterDelay,
  sweepSnsKeys,
  syncObservedSnsKeys,
} from './moments-media-queue.ts'
import { imageUrlsOf, mergeSnsImageEntries, originalKeysOf } from './moments-media-entries.ts'
import { createCommitBuffer } from './moments-media-commit-buffer.ts'
import { runDrainMedia } from './moments-media-drain.ts'
import { createSnsOriginalResolver, snsOriginalAttemptKey } from './moments-media-resolver.ts'

function useArticleCoverFallback(
  moments: readonly MomentItem[],
  snsImgs: Record<string, string>,
  unmountedRef: React.MutableRefObject<boolean>,
): Record<string, string> {
  const [articleCovers, setArticleCovers] = useState<Record<string, string>>({})
  // `snsImgs` 每次有新图上屏都会换对象；它只用于判断本机是否已有封面，
  // 不能进 effect 依赖，否则一屏图片陆续完成时会把正在进行的封面请求反复取消。
  const snsImgsRef = useRef(snsImgs)
  snsImgsRef.current = snsImgs
  const attempts = useRef<Map<string, number>>(new BoundedMediaMap(MOMENTS_COVER_ATTEMPT_MAX))
  const inflight = useRef<Set<string>>(new BoundedMediaSet(MOMENTS_COVER_ATTEMPT_MAX))
  const retryTimer = useRef<number | null>(null)
  const [coverTick, setCoverTick] = useState(0)

  const scheduleRetry = useCallback((): void => {
    if (unmountedRef.current || retryTimer.current !== null) return
    retryTimer.current = window.setTimeout(() => {
      retryTimer.current = null
      if (!unmountedRef.current) setCoverTick(t => t + 1)
    }, 2500)
  }, [unmountedRef])

  useEffect(() => () => {
    if (retryTimer.current !== null) window.clearTimeout(retryTimer.current)
  }, [])

  useEffect(() => {
    const todo = pendingCovers(moments, snsImgsRef.current, articleCovers, attempts.current, inflight.current)
    if (todo.length === 0) return
    let cancelled = false
    const run = async (): Promise<void> => {
      for (let i = 0; i < todo.length; i += COVER_BATCH) {
        if (cancelled || unmountedRef.current) return
        const batch = todo.slice(i, i + COVER_BATCH)
        for (const url of batch) {
          inflight.current.add(url)
          attempts.current.set(url, (attempts.current.get(url) ?? 0) + 1)
        }
        try {
          const r = await apiGetArticleCovers({ urls: batch })
          if (unmountedRef.current) return
          if (cancelled) {
            for (const url of batch) inflight.current.delete(url)
            setCoverTick(t => t + 1)
            return
          }
          const found: Record<string, string> = {}
          let missed = false
          for (const it of r.items ?? []) {
            if (it.dataUrl) found[it.url] = it.dataUrl
            else missed = true
          }
          if (Object.keys(found).length > 0) {
            setArticleCovers(prev => capRecord({ ...prev, ...found }, ARTICLE_COVER_CACHE_MAX))
          }
          if (missed) scheduleRetry()
        } catch {
          if (unmountedRef.current) return
          if (cancelled) {
            for (const url of batch) inflight.current.delete(url)
            setCoverTick(t => t + 1)
          } else {
            scheduleRetry()
          }
        } finally {
          for (const url of batch) inflight.current.delete(url)
        }
      }
    }
    void run()
    return () => { cancelled = true }
  }, [moments, articleCovers, coverTick, scheduleRetry, unmountedRef])

  return articleCovers
}

function useRestoreCachedSnsImages(
  moments: readonly MomentItem[],
  snsFetched: React.MutableRefObject<Set<string>>,
  commit: (entries: SnsImageEntries) => void,
  storageKey: (key: string) => string,
  qualityOf: (key: string) => string,
): void {
  useEffect(() => {
    const scope = getDataIdentitySnapshot()
    const keys = collectMediaKeys(moments)
      .filter((k) => !snsFetched.current.has(k))
      .slice(0, SNS_IMG_RESTORE_MAX)
    if (keys.length === 0) return
    let cancelled = false
    const names = new Map(keys.map((key) => [storageKey(key), key]))
    // Freeze the requirements together with the persistent names, before any asynchronous read.
    const qualities = new Map(keys.map((key) => [key, qualityOf(key)]))
    void snsMediaCacheGetMany([...names.keys()], true).then((stored) => {
      const cached = Object.fromEntries(Object.entries(stored).flatMap(([name, url]) => {
        const key = names.get(name)
        return key === undefined ? [] : [[key, url]]
      }))
      if (cancelled || getDataIdentitySnapshot() !== scope) return
      const found = Object.keys(cached)
      if (found.length === 0) return
      for (const k of found) snsFetched.current.add(k)
      commit(Object.fromEntries(found.map((key) => [key, { url: cached[key] as string, original: true, quality: qualities.get(key) }])))
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [moments, snsFetched, commit])
}


/** One grid task, separate from queue/retry ownership. Local original remains the first choice. */
async function loadSnsMediaItem(
  item: { key: string } & MediaKeySpec, scope: string,
  request: (options: SnsImageRequestOptions) => ReturnType<typeof apiGetSnsImageDataUrl>,
  runHeavy: SnsOriginalResolverDeps['runHeavy'], stale: () => boolean,
): Promise<{ entry: SnsImageEntry; storageKey: string; fromCache: boolean } | undefined> {
  if (stale()) return undefined
  const storageKey = snsStorageKey(scope, item.key, item)
  const quality = snsImageQuality(item)
  const cached = await snsMediaCacheGet(storageKey, true)
  if (stale()) return undefined
  if (cached) return { entry: { url: cached, original: true, quality }, storageKey, fromCache: true }
  const offline = isOffline()
  const rpc = () => item.kind === 'video'
    ? apiGetSnsVideoCoverDataUrl({ md5: item.md5,
      ...(item.timelineId ? { timelineId: item.timelineId } : {}),
      ...(item.mediaId ? { mediaId: item.mediaId } : {}),
      ...(item.seed ? { key: item.seed } : {}), ...(item.thumb ? { thumb: item.thumb } : {}), offline })
    : request(buildSnsImageRequestOptions(gridSource(item), offline))
  const result = item.kind === 'video' && needsHeavyRpcLane(item, offline) ? await runHeavy(rpc) : await rpc()
  if (stale()) return undefined
  if (!result.url) throw new Error(result.error ?? '后端未返回图片地址')
  return { entry: { url: result.url, original: result.thumb !== true, quality }, storageKey, fromCache: false }
}

/**
 * 朋友圈媒体层钩子：滚动懒解密 + 封面兜底 + IDB 恢复 + 灯箱按需解析。
 * @param input - 见 {@link MomentsMediaInput}。
 * @returns 面板与卡片要用的两份状态与一个引用。
 */
export function useMomentsMedia(input: MomentsMediaInput): {
  snsImgs: Record<string, string>
  /** 已确认是原图的键；`snsImgs` 里其余值可能只是缩略图。 */
  snsOriginals: ReadonlySet<string>
  articleCovers: Record<string, string>
  mediaKeySpec: React.MutableRefObject<Map<string, MediaKeySpec>>
  /** 取图**失败**的原因（key → 后端给的原因）。空对象 = 没有失败。 */
  snsErrs: Record<string, string>
  /** 灯箱专用：按原图语义取图；失败时返回当前缩略图。 */
  resolveSnsOriginal: (image: ViewerImage, options?: { retry?: boolean }) => Promise<string>
} {
  const { moments, viewer, scrollRef, groups, renderKey, detailKey, rows, windowEnd } = input
  const prefetchRows = useRef(rows); const prefetchEnd = useRef(windowEnd)
  prefetchRows.current = rows; prefetchEnd.current = windowEnd
  const dataScope = useRef(getDataIdentitySnapshot()).current
  const [snsImageEntries, setSnsImageEntries] = useState<SnsImageEntries>({})
  const snsImageEntriesRef = useRef(snsImageEntries)
  snsImageEntriesRef.current = snsImageEntries
  const snsImgs = useMemo(() => imageUrlsOf(snsImageEntries), [snsImageEntries])
  const snsOriginals = useMemo(() => originalKeysOf(snsImageEntries), [snsImageEntries])
  /** 已在队列、请求中或等待重试的键；snsFetched 淘汰时必须跳过这些保护项。 */
  const mediaActive = useRef<Set<string>>(new Set())
  /** 已经取过（或已经决定不再取）的键 —— 去重靠它，别改成 state（每次 render 都换身份会让效果重跑）。 */
  const snsFetched = useRef<Set<string>>(
    new BoundedMediaSet(MOMENTS_MEDIA_KEY_CACHE_MAX, () => mediaActive.current),
  )

  const mediaKeySpec = useRef<Map<string, MediaKeySpec>>(new BoundedMediaMap(MOMENTS_MEDIA_KEY_CACHE_MAX))
  const mediaQueue = useRef<Array<{ key: string } & MediaKeySpec>>([])
  const mediaFetching = useRef(false)
  // Terminal failure history is independent of resident URLs and of requests in flight.
  const mediaFailed = useRef(new BoundedMediaMap<string, string>(MOMENTS_MEDIA_KEY_CACHE_MAX))
  const mediaEpoch = useRef(0)
  const drainEpoch = useRef(-1)
  const poolWake = useRef<(() => void) | undefined>(undefined)
  const mediaObserved = useRef<IntersectionObserver | null>(null)
  /** 当前**已观察**的元素（FR-5 差量同步的去重依据；`observe`/`unobserve` 时同步增删）。 */
  const mediaTracked = useRef<Set<Element>>(new Set())
  /** 只属于当前挂载实例的重试计数；与媒体键表同界，卸载即释放。 */
  const mediaRetryCount = useRef<Map<string, number>>(new BoundedMediaMap(MOMENTS_MEDIA_KEY_CACHE_MAX))
  /** 延迟重试的 timer；卸载时必须主动清掉，回调闭包不能继续持有面板与队列。 */
  const mediaRetryTimers = useRef<Set<number>>(new Set())
  /** 组件是否已卸载：延迟重试的 `setTimeout` 回调据此早退，避免卸载后自激（见 catch 分支）。 */
  const mediaUnmounted = useRef(false)
  /** 重活 RPC 串行链：一次只发一个，且卸载后跳过尚未开始的排队任务。 */
  const runHeavyRpc = useRef(createCancellableHeavyRpcLane(() => mediaUnmounted.current)).current
  const requestImage = useRef(createSnsRequestJoiner((options: SnsImageRequestOptions) => {
    const epoch = mediaEpoch.current
    const request = (): ReturnType<typeof apiGetSnsImageDataUrl> => {
      if (mediaUnmounted.current || mediaEpoch.current !== epoch || getDataIdentitySnapshot() !== dataScope) return Promise.reject(new Error('朋友圈媒体请求已取消'))
      return apiGetSnsImageDataUrl(options)
    }
    return options.offline ? runHeavyRpc(request) : request()
  }, () => mediaEpoch.current)).current
  /**
   * 提交已解码的图（可批量）。
   *
   * 必须批量，不能每张一次：每次调用要 `querySelectorAll` + 逐格 `isInViewport`
   * （每格 2 次 rect），一屏 30 张 ⇒ ≈6,480 次 rect + 卡片全量重渲 ≈3,000 次/屏。
   * 详见 `moments-media-commit-buffer.ts` 与 `moments-media-drain.ts` 的头注释。
   *
   * `pinned` 只影响淘汰顺序（`mergeSnsImageEntries:41`），不影响正确性。
   */
  const commitSnsImages = useCallback((incoming: SnsImageEntries): void => {
    if (getDataIdentitySnapshot() !== dataScope) return
    const root = scrollRef.current
    const pinned = new Set(Array.from(root?.querySelectorAll<HTMLElement>('[data-sns-key]') ?? [])
      .filter((el) => isInViewport(el, root)).map((el) => el.dataset.snsKey ?? ''))
    const next = mergeSnsImageEntries(snsImageEntriesRef.current, incoming, pinned)
    if (next === snsImageEntriesRef.current) return
    snsImageEntriesRef.current = next
    setSnsImageEntries(next)
  }, [])
  const resolveSnsOriginal = useRef(createSnsOriginalResolver({
    current: (key) => snsImageEntriesRef.current[key],
    commit: (key, url, original, quality) => { mediaFailed.current.delete(key); commitSnsImages({ [key]: { url, original, ...(quality === undefined ? {} : { quality }) } }) },
    alive: () => !mediaUnmounted.current && getDataIdentitySnapshot() === dataScope,
    runHeavy: runHeavyRpc,
    epoch: () => mediaEpoch.current,
    request: requestImage,
  })).current
  const articleCovers = useArticleCoverFallback(moments, snsImgs, mediaUnmounted)
  useRestoreCachedSnsImages(moments, snsFetched, commitSnsImages,
    (key) => snsStorageKey(dataScope, key, mediaKeySpec.current.get(key) ?? {}),
    (key) => snsImageQuality(mediaKeySpec.current.get(key) ?? {}))

  const canQueueMedia = (key: string): boolean => {
    const spec = mediaKeySpec.current.get(key)
    if (!spec || mediaFailed.current.get(key) === snsOriginalAttemptKey(spec)) return false
    const resident = snsImageEntriesRef.current[key]
    return !resident || !snsQualitySatisfies(resident.quality, snsImageQuality(spec))
  }
  const drainMedia = async (): Promise<void> => {
    const epoch = mediaEpoch.current
    if (mediaFetching.current && drainEpoch.current === epoch) { poolWake.current?.(); return }
    drainEpoch.current = epoch
    mediaFetching.current = true
    const stale = (): boolean => mediaUnmounted.current || mediaEpoch.current !== epoch || getDataIdentitySnapshot() !== dataScope
    try {
      // 泵驱动 + 每项结果处理 + 收尾 flush 全在 `moments-media-drain.ts`（见其头注释）。
      await runDrainMedia({
        batch: MEDIA_BATCH,
        stale,
        commit: (batch) => { commitSnsImages(batch) },
        load: (it) => loadSnsMediaItem(it as never, dataScope, requestImage, runHeavyRpc, stale),
        clearError: (key) => setSnsErrs((prev) => { const next = { ...prev }; delete next[key]; return next }),
        cacheSet: (storageKey, url, isThumb) => { void snsMediaCacheSet(storageKey, url, isThumb) },
        // 单一收口：三张「这张图还没搞定」的表一起摘（漏一个就永远不再请求，见 drain 模块的类型注释）。
        settleOk: (key) => {
          mediaActive.current.delete(key)
          mediaFailed.current.delete(key)
          mediaRetryCount.current.delete(key)
        },
        requeue: (it) => requeueAfterDelay(it as never, mediaQueue, mediaActive.current, snsFetched.current, mediaUnmounted, mediaRetryTimers, () => { void drainMedia() }),
        fail: (key, reason) => {
          // 失败标记用**原图尝试键**（与 `canQueueMedia` 同口径）。
          const spec = mediaKeySpec.current.get(key)
          mediaFailed.current.set(key, spec === undefined ? key : snsOriginalAttemptKey(gridSource(spec as never)))
          setSnsErrs((prev) => capRecord({ ...prev, [key]: reason }, SNS_ERR_CACHE_MAX))
        },
        retryCount: (key) => mediaRetryCount.current.get(key) ?? 0,
        setRetryCount: (key, n) => { if (n === 0) mediaRetryCount.current.delete(key); else mediaRetryCount.current.set(key, n) },
        retryMax: MEDIA_RETRY_MAX,
        drainPool: (run, _onWake) => drainSnsWorkPool(
          mediaQueue.current, MEDIA_BATCH, stale, (it) => run(it as never),
          (wake) => { if (drainEpoch.current === epoch) poolWake.current = wake },
        ),
        hasQueued: () => mediaQueue.current.length > 0,
        again: () => { void drainMedia() },
      })
    } finally {
      if (drainEpoch.current === epoch) mediaFetching.current = false
    }
  }

  // 懒加载媒体：只有图片/视频封面的占位块接近视口时才解密（IntersectionObserver），
  // 避免一次性解密数百张离线图片造成卡顿；已取到的 data URL 通过 snsImgs 合入。
  useEffect(() => {
    // StrictMode 会 effect → cleanup → effect；重新 setup 必须恢复可重试状态。
    mediaUnmounted.current = false
    mediaEpoch.current += 1
    const cleanup = (): void => {
      mediaUnmounted.current = true
      mediaEpoch.current += 1
      mediaActive.current.clear()
      mediaQueue.current.length = 0
      for (const timer of mediaRetryTimers.current) window.clearTimeout(timer)
      mediaRetryTimers.current.clear()
      mediaRetryCount.current.clear()
    }
    if (typeof IntersectionObserver === 'undefined') {
      // 兜底：不支持 IO 时退回整页解密已挂载的媒体。
      const all = Array.from(mediaKeySpec.current.entries())
      for (const [key, spec] of all) {
        if (mediaQueue.current.length >= MOMENTS_MEDIA_QUEUE_MAX) break
        if (!canQueueMedia(key) || mediaActive.current.has(key)) continue
        mediaActive.current.add(key)
        snsFetched.current.add(key)
        mediaQueue.current.push(queueMediaSpec(key, spec))
      }
      void drainMedia()
      return cleanup
    }
    const ob = new IntersectionObserver((entries) => {
      // 视口内的插队到队首、预取区的排到队尾（理由见 `enqueueIntersecting`）。
      if (enqueueIntersecting(
        entries,
        mediaKeySpec.current,
        snsFetched.current,
        mediaActive.current,
        mediaQueue,
        scrollRef.current,
        canQueueMedia,
      )) {
        void drainMedia()
      }
    }, { root: scrollRef.current, rootMargin: '1400px 0px' })
    mediaObserved.current = ob
    return () => {
      ob.disconnect()
      // 观察器已整体断开 ⇒ 跟踪表必须跟着清空，否则 StrictMode 的 setup→cleanup→setup
      // 会让新观察器以为这些元素「已经观察过了」，滚到它们时永远不发回调。
      mediaTracked.current.clear()
      mediaObserved.current = null
      cleanup()
    }
  }, [])

  /** 观察新出现的格子；为什么必须扫 `document`、为什么还要一个 `detailKey`，见 {@link sweepSnsKeys}。 */
  useEffect(() => {
    const ob = mediaObserved.current
    if (!ob || !scrollRef.current) return
    sweepSnsKeys(ob, mediaTracked.current)
  }, [moments, detailKey])

  /** 窗口位移 ⇒ **差量**同步观察集合（FR-5）：只 observe 新增、unobserve 移除，不再 `disconnect()` + 整批重挂。 */
  useEffect(() => {
    const root = scrollRef.current
    const ob = mediaObserved.current
    if (!root || !ob) return
    const cells = Array.from(root.querySelectorAll<HTMLElement>('[data-sns-key]'))
    syncObservedSnsKeys(ob, mediaTracked.current, cells)
    if (enqueueMomentsAhead(prefetchRows.current, prefetchEnd.current, mediaKeySpec.current, snsFetched.current, mediaActive.current, mediaQueue, canQueueMedia)) void drainMedia()
  }, [groups, renderKey])

  const viewerImage = viewer ? viewer.images[viewer.index] as ViewerImage | undefined : undefined
  const viewerRequestKey = viewerImage
    ? JSON.stringify([
        imgKey(viewerImage),
        viewerImage.md5 ?? '',
        viewerImage.timelineId ?? '',
        viewerImage.id ?? '',
        viewerImage.url ?? '',
        viewerImage.token ?? '',
        viewerImage.seed ?? viewerImage.key ?? '',
        viewerImage.thumb ?? '',
        viewerImage.originalWidth ?? 0,
        viewerImage.originalHeight ?? 0,
        viewerImage.originalBytes ?? 0,
        viewerImage.uhdUrl ?? '',
        viewerImage.uhdToken ?? '',
        viewerImage.uhdSeed ?? '',
      ])
    : ''
  const viewerKey = viewerImage ? imgKey(viewerImage) : ''
  // 「有图」不等于「原图」：网格可能只写进了 thumb。只有原图确认表能阻止灯箱回源。
  const viewerResolved = viewerKey !== '' && snsOriginals.has(viewerKey)
    && snsQualitySatisfies(snsImageEntries[viewerKey]?.quality, snsImageQuality(viewerImage ?? {}))

  // 灯箱当前图独立回源；网格的 snsFetched 只负责网格去重，不能挡住这里。
  useEffect(() => {
    const im = viewerImage
    if (!im) return
    if (viewerResolved) return
    void resolveSnsOriginal(im).catch(() => undefined)
  }, [viewerRequestKey, viewerResolved])

  /* 取图失败的原因（key → 后端给的原因）。**可加性**输出：调用方暂时可以不理会，
     下一条改动会在占位上把它显示出来（用户："朋友圈图片加载不出来" —— 不该只看到空白）。 */
  const [snsErrs, setSnsErrs] = useState<Record<string, string>>({})

  return { snsImgs, snsOriginals, articleCovers, mediaKeySpec, snsErrs, resolveSnsOriginal }
}
