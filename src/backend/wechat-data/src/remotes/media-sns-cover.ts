/**
 * 朋友圈视频封面（原 `remotes/media.ts` 第 1163–1328 行）。
 *
 * 与图片那路不同：封面**保留原来的「先网后本」**（见函数的注释），因为封面不是原图归档的
 * 对象，先改它的判据会把视频封面的缓存语义与图片原图混在一起。
 *
 * @module media-sns-cover
 */
import { weixinVersion } from '../query/config.ts'
import { wechatCdnHostAllowed } from '../query/cdn-hosts.ts'
import { lookupArchivedOriginal, originalAsDataUrl, saveOriginal } from '../query/sns-media-store.ts'
import { resolveSnsVideoCoverDataUrlAsync, resolveSnsVideoCoverDataUrlsAsync, fetchSnsCoverDataUrl } from '../query/sns-video.ts'
import type { ImageDataUrlResult } from '../types.ts'
import type { MediaRemoteCtx } from './media-context.ts'
import { saveOriginalFromDataUrl } from './media-sns-image.ts'

/**
 * 取一条朋友圈视频的封面。
 *
 * ⚠️ 图片那路已在 2026-10-19 改为**本地优先**（见 `snsImageWithCdnFirst`）；封面这条仍
 * 保留原来的「先网后本」：本机封面命中时先本机也能省一次出网，但封面不是原图归档的
 * 对象，先不改它的判据，避免把视频封面的缓存语义与图片原图混在一起。
 *
 * ⚠️ 封面地址（XML 里的 `<thumb>`）**自带 `token` 与 `idx=1`**，不像图片那样要再拼一次，
 * 所以这里不做 `snsCdnUrl` 归一，只过白名单（M23：只判协议等于「谁给后端一个地址，后端
 * 就去取谁」）。
 */
/** 一条封面请求（W2-5.6）。`md5` 是批内与返回对齐用的标识。 */
export interface SnsVideoCoverBatchItem {
  md5?: string
  timelineId?: string
  mediaId?: string
  thumb?: string
  key?: string
}

/** 批量封面请求。`offline` 整批共用（一条列表里的网络状况是同一个）。 */
export interface SnsVideoCoverBatchOptions {
  items: SnsVideoCoverBatchItem[]
  offline?: boolean
}

/** 批量封面结果：与 `items` **同序**、同长（少一条就对不上号，宁可补一条带 error 的）。 */
export interface SnsVideoCoverBatchResult {
  items: Array<{ md5: string; url?: string; error?: string }>
}

/**
 * CDN 取回的并发上限。
 *
 * 取 4 的理由与 KB 抽取那条同源：这些是**网络**往返（200ms+）不是 CPU 活，
 * 串行会把一屏 20 条封面拉成 4 秒以上；再往上就逼近厂商速率限制，得不偿失。
 */
const SNS_COVER_FETCH_CONCURRENCY = 4

/**
 * 取长期归档里的视频封面（2026-10-19：封面也按本地优先保留）。
 * @param decoded - 解码缓存根。
 * @param md5 - 视频 md5（封面与视频共键）。
 * @returns data URL；没有归档时为 null。
 */
function archivedCoverDataUrl(decoded: string, md5: string | undefined): string | null {
  const key = String(md5 ?? '').trim().toLowerCase()
  if (key === '') return null
  const hit = lookupArchivedOriginal(decoded, key)
  return hit === null ? null : originalAsDataUrl(hit)
}

/**
 * 把封面写进长期归档（本地/ CDN 取到的都写），下次先读它。
 * @param decoded - 解码缓存根。
 * @param md5 - 视频 md5。
 * @param url - data URL。
 */
function rememberCover(decoded: string, md5: string | undefined, url: string): void {
  const key = String(md5 ?? '').trim().toLowerCase()
  if (key !== '' && url.startsWith('data:image/')) saveOriginalFromDataUrl(decoded, key, url)
}

/**
 * 一批朋友圈视频封面（W2-5.6）。
 *
 * 实测（合成数据，`sns-cover-batch.measure.spec.ts`）：**批量化不改变单条解析的成本**，
 * 瓶颈在整月扫 md5，而那本来就由按月索引摊掉了。真正的差别是两条：
 *   ① `snsMonthRoots` 的列举 —— 逐条每条重列一遍 `cache/` 并 stat 每个月份，
 *      实测 240 个月时逐条 1978ms vs 批量 77ms（**25.7×**）；12 个月时只有 1.1×
 *      （月少、文件多时瓶颈换成了扫描，列举本来就便宜）。
 *   ② CDN 取回的并发 —— 逐条是串行的，一批里只发一条。
 * @param rc - 媒体域上下文。
 * @param options - 一批请求 + 是否离线。
 * @returns 与 `items` 同序同长的结果。
 */
export async function snsVideoCoversBatchIn(rc: MediaRemoteCtx, options: SnsVideoCoverBatchOptions): Promise<SnsVideoCoverBatchResult> {
  const items = Array.isArray(options?.items) ? options.items.slice(0, 200) : []
  if (items.length === 0) return { items: [] }
  const base = rc.rawWechatBase(rc.dirs().decrypted) || undefined
  const decoded = rc.dirs().decoded
  // 解析一次：一整批只列举一次月份根（这正是 25.7× 的来源）。
  const md5s = items.map((it) => String(it?.md5 ?? '').trim().toLowerCase())
  const local = await resolveSnsVideoCoverDataUrlsAsync(base, md5s)
  const offline = options.offline === true

  // 2) 本机没有的才去 CDN；白名单判在**发请求之前**（M23），离线一律不去。
  const needCdn: number[] = []
  const out = items.map((it, i) => {
    const md5 = md5s[i] ?? ''
    const archived = archivedCoverDataUrl(decoded, md5)
    if (archived !== null) return { md5, url: archived }
    const hit = local.get(md5)
    const remote = String(it?.thumb ?? '').trim()
    if (hit?.url) {
      rememberCover(decoded, md5, hit.url)
      return { md5, url: hit.url }
    }
    if (offline || remote === '' || !/^https?:\/\//i.test(remote)) {
      const why = offline ? '无网：只用本机' : (hit?.error ?? '缺封面远端地址，只能走本机')
      if (!offline && remote !== '' && !wechatCdnHostAllowed(remote)) {
        return { md5, error: `${hit?.error ?? '本机没有该封面'}；封面地址的主机不在微信 CDN 清单内，已拒绝请求` }
      }
      return { md5, error: typeof hit?.error === 'string' ? hit.error : why }
    }
    if (!wechatCdnHostAllowed(remote)) {
      return { md5, error: `${hit?.error ?? '本机没有该封面'}；封面地址的主机不在微信 CDN 清单内，已拒绝请求` }
    }
    needCdn.push(i)
    return { md5, error: hit?.error ?? '' }
  })

  // 3) 有界并发取回：worker 原子认领下一条。
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next
      next += 1
      if (i >= needCdn.length) return
      const it = items[i]
      const fetched = await fetchSnsCoverDataUrl(String(it?.thumb ?? '').trim(), { version: weixinVersion(), seed: it?.key })
      if (fetched.url) {
        rememberCover(decoded, md5s[i] ?? '', fetched.url)
        out[i] = { md5: md5s[i] ?? '', url: fetched.url }
        continue
      }
      // CDN 没取到：退回本机那条的说明（哪怕它本来就是空串也不要凭空报错）。
      const keep = out[i]
      out[i] = { md5: keep?.md5 ?? '', error: fetched.error ?? keep?.error ?? '封面取回失败' }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SNS_COVER_FETCH_CONCURRENCY, Math.max(needCdn.length, 1)) }, () => worker()))
  return { items: out }
}

export async function snsVideoCoverWithCdnFirst(
  rc: MediaRemoteCtx,
  options: { md5?: string; timelineId?: string; mediaId?: string; thumb?: string; key?: string; offline?: boolean },
): Promise<ImageDataUrlResult> {
  const base = rc.rawWechatBase(rc.dirs().decrypted) || undefined
  const decoded = rc.dirs().decoded
  const archived = archivedCoverDataUrl(decoded, options.md5)
  if (archived !== null) return { url: archived }
  const local = await resolveSnsVideoCoverDataUrlAsync(base, options.md5, options.timelineId, options.mediaId)
  const offline = options.offline === true
  const remote = typeof options.thumb === 'string' ? options.thumb.trim() : ''
  const tag = '[sns-cover] md5=' + String(options.md5 ?? '').slice(0, 8) + (offline ? ' [无网]' : '')

  if (!offline && remote !== '' && /^https?:\/\//i.test(remote)) {
    if (!wechatCdnHostAllowed(remote)) return { error: `${local.error ?? '本机没有该封面'}；封面地址的主机不在微信 CDN 清单内，已拒绝请求` }
    const fetched = await fetchSnsCoverDataUrl(remote, { version: weixinVersion(), seed: options.key })
    if (fetched.url) {
      console.error(tag + ' CDN 封面（长度 ' + String(fetched.url.length) + '）')
      rememberCover(decoded, options.md5, fetched.url)
      return fetched
    }
    console.error(tag + ' CDN 封面失败：' + String(fetched.error ?? ''))
    rc.op('task', 'sns_cover_fetch', 'fail', '', fetched.error ?? '')
  } else if (offline) {
    console.error(tag + ' 无网：只用本机')
  } else {
    console.error(tag + ' 缺封面远端地址，只能走本机')
  }
  if (local.url) rememberCover(decoded, options.md5, local.url)
  return local
}
