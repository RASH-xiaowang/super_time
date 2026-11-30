/**
 * 朋友圈取图描述的构造与质量判据（原 `moments-media.ts` 的第 198–344、387–446、743–761 行）。
 *
 * 这一族是**纯函数**：不碰 React、不碰队列、不作 async。网格、灯箱、预取三处都从这里
 * 拿同一份请求形状 —— 三处各写一遍是「某些图永远只有缩略图」的头号成因。
 *
 * @module moments-media-spec
 */
import type { MomentItem } from '@deepseek-ai/dsh-wechat-data/types'
import { imgKey } from './moments-support.tsx'
import { isOffline } from './moments-media-limits.ts'
import type { MediaKeySpec, SnsImageEntries, SnsImageRequestOptions, SnsImageSource } from './moments-media-types.ts'

/** Quality requirements are namespaced independently from media identity; never persist URL tokens in keys. */
export function snsImageQuality(source: SnsImageSource): string {
  return JSON.stringify([positiveCount(source.originalWidth) ?? 0, positiveCount(source.originalHeight) ?? 0,
    positiveCount(source.originalBytes) ?? 0, Boolean(nonEmpty(source.uhdUrl))])
}
export function snsStorageKey(scope: string, key: string, source: SnsImageSource): string {
  return scope + ':' + key + ':q' + snsImageQuality(source)
}

export function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function positiveCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined
}

/**
 * 把图片记录里的原图元数据收成请求字段。
 *
 * 网格与灯箱都必须走这里：UHD 的 md5/token/seed 与普通图不同，尤其 `uhdSeed`
 * 必须来自 `<uhd key>`；漏一个字段后端就只能退到低清图。
 */
export function snsImageMetadata(source: SnsImageSource): Pick<
  MediaKeySpec,
  'originalWidth' | 'originalHeight' | 'originalBytes' | 'uhdUrl' | 'uhdToken' | 'uhdSeed'
> {
  const originalWidth = positiveCount(source.originalWidth)
  const originalHeight = positiveCount(source.originalHeight)
  const originalBytes = positiveCount(source.originalBytes)
  const uhdUrl = nonEmpty(source.uhdUrl)
  const uhdToken = nonEmpty(source.uhdToken)
  const uhdSeed = nonEmpty(source.uhdSeed)
  return {
    ...(originalWidth !== undefined ? { originalWidth } : {}),
    ...(originalHeight !== undefined ? { originalHeight } : {}),
    ...(originalBytes !== undefined ? { originalBytes } : {}),
    ...(uhdUrl !== undefined ? { uhdUrl } : {}),
    ...(uhdToken !== undefined ? { uhdToken } : {}),
    ...(uhdSeed !== undefined ? { uhdSeed } : {}),
  }
}

/**
 * 把一条朋友圈图片记录登记成取图描述。
 *
 * 文章链接卡会隐藏九宫格，但 `images[0]` 仍是公众号封面的 SNS 副本；它同样需要
 * `timelineId + id + url + token + seed` 才能被后端定位。卡片与详情共用这一份，
 * 避免某一处漏字段后静默退化成空白封面。
 * @param im - 朋友圈图片记录。
 * @returns 有可用媒体键时返回取图描述，否则 null。
 */
export function momentImageSpec(im: MomentItem['images'][number]): MediaKeySpec | null {
  if (imgKey(im) === '') return null
  return {
    md5: im.md5 || '',
    kind: 'img',
    ...(im.timelineId ? { timelineId: im.timelineId } : {}),
    ...(im.id ? { mediaId: im.id } : {}),
    ...(im.url ? { url: im.url } : {}),
    ...(im.token ? { token: im.token } : {}),
    ...(im.key ? { seed: im.key } : {}),
    ...(im.uhdMd5 ? { uhdMd5: im.uhdMd5 } : {}),
    ...snsImageMetadata(im),
  }
}

/**
 * 只保留能定位的九宫格图片。
 *
 * 视频号分享的 `<finderFeed><media>` 没有 md5/id，旧解析器会把它塞进 `images`，
 * 界面于是显示「这条媒体没有 md5/id，无法定位」的假图片格。这里按 `imgKey`
 * 过滤，既挡住新数据，也让尚未重放归档的旧数据不再出现伪图片。
 * @param m - 至少带 `images` 的动态。
 * @returns 有可用媒体键的图片列表。
 */
export function momentGridImages(m: Pick<MomentItem, 'images'>): MomentItem['images'] {
  return m.images.filter((im) => imgKey(im) !== '')
}

/**
 * 朋友圈链接卡片的展示规则。
 *
 * 视频号分享（`contentType === 28`）的 `<finderFeed>` 里也有 `<media>`，但那是视频
 * 播放源/封面，不是九宫格图片；旧解析器会把它误挂到 `images`，于是界面出现
 * 「这条媒体没有 md5/id」的假图片格。这里把视频号从图片网格中排除，并优先使用
 * `<finderFeed>` 的封面地址；普通动态仍保持九宫格。
 */
export function momentLinkCardView(
  m: Pick<MomentItem, 'images' | 'link_url' | 'sourceNickName'>
    & Partial<Pick<MomentItem, 'contentType' | 'link_thumb' | 'link_title'>>,
  snsImgs: Readonly<Record<string, string>>,
  articleCovers: Readonly<Record<string, string>> = {},
): { showImages: boolean; coverSrc: string; label: string; title: string } {
  // `sourceNickName === '视频号'` 是对旧归档的兜底：更早的 payload 可能没有 contentType。
  const videoChannel = m.contentType === 28 || (m.sourceNickName ?? '').trim() === '视频号'
  const images = momentGridImages(m)
  const cover = images[0]
  const coverKey = cover ? imgKey(cover) : ''
  const localCover = coverKey !== '' ? (snsImgs[coverKey] ?? '') : ''
  const articleCover = m.link_url ? (articleCovers[m.link_url] ?? '') : ''
  const rawTitle = m.link_title ?? ''
  // 微信旧客户端会把视频号标题写成兼容性占位；归档还没重放时也不要把它当正文标题。
  const title = videoChannel && (rawTitle === '' || /当前微信版本不支持展示该内容|请升级至最新版本/.test(rawTitle))
    ? '视频号内容'
    : rawTitle
  // 文章页封面是公众号的正式封面；已经拿到时优先它，未拿到时仍可用本机 SNS 副本先顶上。
  const coverSrc = m.contentType === 3 && articleCover !== ''
    ? articleCover
    : (localCover || articleCover || m.link_thumb || '')
  return {
    showImages: images.length > 0 && m.contentType !== 3 && !videoChannel,
    coverSrc,
    label: videoChannel ? '视频号' : (m.sourceNickName ? '公众号 · ' + m.sourceNickName : '链接'),
    title,
  }
}

/**
 * 构造朋友圈单图请求。主图三件套与 `<uhd>` 三件套分别透传，绝不互相顶替。
 * @param source - 卡片/灯箱里的图片记录。
 * @param offline - 取图时的网络状态。
 */
export function buildSnsImageRequestOptions(
  source: SnsImageSource,
  offline = isOffline(),
): SnsImageRequestOptions {
  const timelineId = nonEmpty(source.timelineId)
  const mediaId = nonEmpty(source.id) ?? nonEmpty(source.mediaId)
  const url = nonEmpty(source.url)
  const token = nonEmpty(source.token)
  const seed = nonEmpty(source.seed) ?? nonEmpty(source.key)
  const thumb = nonEmpty(source.thumb)
  return {
    md5: nonEmpty(source.md5) ?? '',
    ...(timelineId !== undefined ? { timelineId } : {}),
    ...(mediaId !== undefined ? { mediaId } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(thumb !== undefined ? { thumb } : {}),
    ...snsImageMetadata(source),
    offline,
  }
}

/**
 * 视频（及其封面）的缓存键。
 * **这是 DOM 契约的一部分**：卡片把它挂到 `data-sns-key`，观察器再按同一个键反查 spec，
 * 灯箱与详情也用它取 `videoSrcs` —— 三处必须一字不差，所以只允许这一份实现。
 * @param v - 视频项（`md5` 优先，其次 `timelineId`+`id`）。
 * @returns `v:<md5>` / `v:<timelineId>:<id>` / 空串（两者都没有）。
 */
export function videoCoverKey(v: { md5?: string; timelineId?: string; id?: string }): string {
  return v.md5 ? 'v:' + v.md5 : (v.timelineId && v.id ? 'v:' + v.timelineId + ':' + v.id : '')
}

/**
 * 收集列表里所有「可能已经在本机解出过」的媒体键，用于进面板时先从 IndexedDB 捞一遍。
 * @param moments - 已加载的动态。
 * @returns 去重后的键列表（顺序稳定，便于测试对照）。
 */
export function collectMediaKeys(moments: readonly MomentItem[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (k: string): void => {
    if (k && !seen.has(k)) { seen.add(k); out.push(k) }
  }
  for (const m of moments) {
    for (const im of m.images) push(imgKey(im))
    for (const v of m.videos) push(videoCoverKey(v))
    for (const c of m.comments) push(c.image?.md5 || '')
  }
  return out
}

/**
 * 找出「本地 SNS 缓存没有、又还没试过（或试不满 3 次）」的公众号文章链接。
 * @param moments - 已加载的动态。
 * @param snsImgs - 已解出的本地媒体。
 * @param articleCovers - 已抓到的封面。
 * @param attempts - 各链接已试次数（只读；调用方在实际发送请求时累加）。
 * @returns 本轮要抓的链接列表。
 */
export function pendingCovers(
  moments: readonly MomentItem[],
  snsImgs: Record<string, string>,
  articleCovers: Record<string, string>,
  attempts: Map<string, number>,
  inflight?: ReadonlySet<string>,
): string[] {
  const todo: string[] = []
  for (const m of moments) {
    if (m.contentType !== 3 || !m.link_url) continue
    const cover = m.images[0]
    const localKey = cover ? imgKey(cover) : ''
    // 本机能解出就别去打网络（隐私闸门关着时这条尤其重要）。
    if (localKey && snsImgs[localKey]) continue
    if (articleCovers[m.link_url]) continue
    if (inflight?.has(m.link_url)) continue
    const attempt = attempts.get(m.link_url) ?? 0
    if (attempt >= 3) continue
    todo.push(m.link_url)
  }
  return todo
}

type SnsQuality = [number, number, number, boolean]
export function readSnsQuality(value: string | undefined): SnsQuality | undefined {
  if (value === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 4 || typeof parsed[3] !== 'boolean') return undefined
    if (!parsed.slice(0, 3).every((n: unknown) => typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && n >= 0)) return undefined
    return parsed as SnsQuality
  } catch { return undefined }
}
/** Requirements form a partial order, not a guessed pixel/byte/UHD score. */
export function snsQualitySatisfies(actual: string | undefined, required: string | undefined): boolean {
  const need = readSnsQuality(required)
  if (!need) return false
  // Legacy unlabelled originals may serve only an unconstrained request; never relabel them.
  if (actual === undefined) return need[0] === 0 && need[1] === 0 && need[2] === 0 && !need[3]
  const have = readSnsQuality(actual)
  return have !== undefined && have[0] >= need[0] && have[1] >= need[1] && have[2] >= need[2] && (!need[3] || have[3])
}
