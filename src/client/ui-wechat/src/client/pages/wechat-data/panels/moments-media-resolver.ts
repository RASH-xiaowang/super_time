/**
 * 灯箱的「按需解析原图」通道（原 `moments-media.ts` 的第 816–925 行）。
 *
 * 与网格的 `snsFetched` 完全分开：网格写过缩略图只代表「有图可显示」，不阻塞这里回源。
 *
 * @module moments-media-resolver
 */
import { apiGetSnsImageDataUrl, snsMediaCacheGet, snsMediaCacheSet } from '../api.ts'
import { getDataIdentitySnapshot } from '../cache.ts'
import { imgKey } from './moments-support.tsx'
import { MOMENTS_MEDIA_KEY_CACHE_MAX, isOffline } from './moments-media-limits.ts'
import { BoundedMediaSet } from './moments-media-sets.ts'
import type { MediaKeySpec, SnsOriginalResolverDeps, ViewerImage } from './moments-media-types.ts'
import {
  buildSnsImageRequestOptions,
  snsImageQuality,
  snsQualitySatisfies,
  snsStorageKey,
} from './moments-media-spec.ts'
import { needsHeavyRpcLane } from './moments-media-queue.ts'

/**
 * 原图请求的身份。不能只用 md5：同一张图第一次可能只有普通三件套，随后
 * 归档 payload 才补上 `<uhd>`/`<size>`。这些字段一变就应允许重新回源，
 * 否则早先一次缩略图结果会把补齐后的高清元数据永久挡住。
 */
export function snsOriginalAttemptKey(image: ViewerImage): string {
  return JSON.stringify([
    imgKey(image),
    image.md5 ?? '',
    image.timelineId ?? '',
    image.id ?? image.mediaId ?? '',
    image.url ?? '',
    image.token ?? '',
    image.seed ?? image.key ?? '',
    image.originalWidth ?? 0,
    image.originalHeight ?? 0,
    image.originalBytes ?? 0,
    image.uhdUrl ?? '',
    image.uhdToken ?? '',
    image.uhdSeed ?? '',
  ])
}

/**
 * 为灯箱创建一次性的原图解析器。
 *
 * 与网格的 `snsFetched` 完全分开：网格写过缩略图只代表「有图可显示」，不阻塞这里回源。
 * `attempted` 是失败闸门——原图请求失败后只回退当前缩略图，自动渲染或重试都不会无限打后端。
 */
export function createSnsOriginalResolver(
  deps: SnsOriginalResolverDeps,
): (image: ViewerImage, options?: { retry?: boolean }) => Promise<string> {
  // 用户可能看很多张；失败闸门跟媒体键表同界，避免长时间浏览后无界增长。
  const attempted = new BoundedMediaSet<string>(MOMENTS_MEDIA_KEY_CACHE_MAX)
  const inflight = new Map<string, Promise<string>>()
  // 只回退已经解出来的本地图；`image.thumb` 是 CDN 密文地址，不能交给灯箱渲染。
  const fallbackOf = (key: string): string => deps.current(key)?.url ?? ''

  return async (image: ViewerImage, options?: { retry?: boolean }): Promise<string> => {
    if (!deps.alive()) throw new Error('朋友圈媒体请求已取消')
    const key = imgKey(image)
    if (key === '') throw new Error('缺少朋友圈图片标识，无法取原图')
    const scope = getDataIdentitySnapshot()
    const quality = snsImageQuality(image)
    const storageKey = snsStorageKey(scope, key, image)
    const epoch = deps.epoch?.()
    const alive = (): boolean => deps.alive() && deps.epoch?.() === epoch && getDataIdentitySnapshot() === scope
    const offlineAtEntry = isOffline()
    const attemptKey = JSON.stringify([scope, epoch, offlineAtEntry, snsOriginalAttemptKey(image)])
    const pending = inflight.get(attemptKey)
    if (pending !== undefined) return pending
    const retry = options?.retry === true
    const known = deps.current(key)
    if (!retry && known?.original === true && snsQualitySatisfies(known.quality, quality)) return known.url
    if (retry) attempted.delete(attemptKey)
    const fallback = fallbackOf(key)
    if (attempted.has(attemptKey)) {
      if (fallback !== '') return fallback
      throw new Error('朋友圈原图已尝试获取，本次不再自动重试')
    }
    attempted.add(attemptKey)

    const task = (async (): Promise<string> => {
      const cached = retry ? null : await snsMediaCacheGet(storageKey, true)
      if (cached !== null) {
        if (!alive()) throw new Error('朋友圈媒体请求已取消')
        deps.commit(key, cached, true, quality)
        attempted.delete(attemptKey)
        const best = deps.current(key)
        return best?.original === true && snsQualitySatisfies(best.quality, quality) ? best.url : cached
      }
      const offline = offlineAtEntry || isOffline()
      // A request tightened during IDB lookup must no longer occupy the online pending/failure slot.
      if (offline && !offlineAtEntry) { inflight.delete(attemptKey); attempted.delete(attemptKey) }
      const options = buildSnsImageRequestOptions(image, offline)
      const request = (): ReturnType<typeof apiGetSnsImageDataUrl> => (deps.request ?? apiGetSnsImageDataUrl)(options)
      const spec: MediaKeySpec = {
        md5: options.md5,
        kind: 'img',
        ...(options.url !== undefined ? { url: options.url } : {}),
        ...(options.token !== undefined ? { token: options.token } : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
      }
      const result = deps.request ? await request() : needsHeavyRpcLane(spec, offline)
        ? await deps.runHeavy(request)
        : await request()
      if (!alive()) throw new Error('朋友圈媒体请求已取消')
      if (!result.url) throw new Error(result.error ?? '后端未返回原图')
      const original = result.thumb !== true
      deps.commit(key, result.url, original, quality)
      void snsMediaCacheSet(storageKey, result.url, !original)
      if (original) {
        attempted.delete(attemptKey)
        const best = deps.current(key)
        return best?.original === true && snsQualitySatisfies(best.quality, quality) ? best.url : result.url
      }
      const best = deps.current(key)
      return best?.original === true ? best.url : result.url
    })().catch((error: unknown): string => {
      if (!alive()) throw error
      const fallback = fallbackOf(key)
      if (fallback !== '') return fallback
      throw error
    }).finally(() => {
      if (inflight.get(attemptKey) === task) inflight.delete(attemptKey)
    })
    inflight.set(attemptKey, task)
    return task
  }
}
