/**
 * 朋友圈图片：本地优先、CDN 兜底（原 `remotes/media.ts` 第 906–1161 行）。
 *
 * 这是「缩略图不许被当成高清沉淀下来」那条约定的**唯一实现处**：四路（长期归档 →
 * 解码缓存 → 本机原图 → CDN）每一路命中前都要过 {@link evaluateSnsOriginal} 的尺寸/字节校验，
 * 而本机缩略图那条刻意**不写穿**缓存。
 *
 * @module media-sns-image
 */
import { resolveImageKeyPair } from '../query/image-key.ts'
import { lookupOriginal, lookupArchivedOriginal, originalAsDataUrl, saveArchivedOriginal, saveOriginal } from '../query/sns-media-store.ts'
import { evaluateSnsOriginal, type SnsOriginalExpectation } from '../query/image-dimensions.ts'
import { fetchSnsCdnImage } from '../query/sns-cdn-image.ts'
import { resolveSnsImageDataUrl } from '../query/sns-image.ts'
import { dataUrlToBuffer } from '../query/export-io.ts'
import type { ImageDataUrlResult } from '../types.ts'

/**
 * 把一份 data URL 写进落盘原图缓存（best-effort）。
 *
 * 为什么单独一个小助手而不是让调用方传字节：两条产出路（本机解密、CDN 解密）给的都是
 * `data:` URL，拆 base64 的逻辑只该有一份 —— 拆错了会**静默存进一份坏原图**，
 * 而坏原图比没有原图更坏：它会被永久缓存，此后每次进入都返回它且永不重抓。
 * 所以 `saveOriginal` 会再嗅一次魔数，认不出就拒绝落盘。
 *
 * 2026-10-19 起同时写**长期归档**（`<数据根>/moments-media/`）：解码缓存会被密钥变更
 * 清空，长期归档不会；用户要求「CDN 原图落盘后请保留在本地」。
 *
 * @param decodedDir - `decoded_images` 目录。
 * @param md5 - 32 位媒体 md5。
 * @param dataUrl - `data:image/...;base64,...`；形态不对就静默跳过。
 * @param options - 原图预期与质量闸门。朋友圈原图必须走 `requireQuality`，
 *   视频封面等小图保持旧行为。
 * @returns 至少写进一处缓存时为 true。
 */
export function saveOriginalFromDataUrl(
  decodedDir: string,
  md5: string,
  dataUrl: string | undefined,
  options: { expectation?: SnsOriginalExpectation; requireQuality?: boolean } = {},
): boolean {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return false
  const comma = dataUrl.indexOf(',')
  if (comma < 0 || !dataUrl.slice(0, comma).includes(';base64')) return false
  try {
    const bytes = Buffer.from(dataUrl.slice(comma + 1), 'base64')
    if (options.requireQuality === true
      && !evaluateSnsOriginal(bytes, options.expectation).accepted) {
      return false
    }
    const saveOptions = {
      ...(options.expectation !== undefined ? { expectation: options.expectation } : {}),
      ...(options.requireQuality === true ? { requireQuality: true } : {}),
      ...(options.requireQuality === true ? { replaceIfLarger: true } : {}),
    }
    const stored = saveOriginal(decodedDir, md5, bytes, saveOptions)
    const archived = saveArchivedOriginal(decodedDir, md5, bytes, saveOptions)
    return stored !== null || archived !== null
  } catch {
    // 落盘失败不影响本次展示（磁盘满 / 只读目录 / 权限不足）
    return false
  }
}

/** `getSnsImageDataUrl` 的入参：`md5` 等为旧口径，`url`/`token`/`seed` 为 CDN 通路（可选）。 */
export interface SnsImageOptions {
  md5: string
  timelineId?: string
  mediaId?: string
  /** 库里存的 CDN 地址（`http://…/0`）：给了就走 CDN 通路。 */
  url?: string
  /** 媒体标签上的 `token`：CDN 必需（实测 `token+idx=1` 才 200）。 */
  token?: string
  /** `<enc key>` 解密种子（即 `im.key`）：CDN 必需，否则解不出图。 */
  seed?: string
  /** XML 外层 `<size width>`：原图期望宽度。 */
  originalWidth?: number
  /** XML 外层 `<size height>`：原图期望高度。 */
  originalHeight?: number
  /** XML 外层 `<size totalSize>`：原图期望字节数（可缺省）。 */
  originalBytes?: number
  /**
   * 真实 `<uhd>` 地址与独立三件套。
   *
   * ⚠️ UHD 的 `token`/`key`/`md5` 与普通 `<url>` **不是同一份**；真实样本中
   * `/2000` 保留尺寸段才返回 200，改成 `/0` 反而 400。
   */
  uhdUrl?: string
  uhdToken?: string
  uhdSeed?: string
  /**
   * 界面侧判定「当前无网」（`navigator.onLine === false`）。缺省按**有网**处理。
   *
   * 为什么缺省是有网而不是无网：判错的方向不一样 —— 误判成有网只是多走一趟网络；
   * 误判成无网会让用户永远看不到刚上传的新图，而且**没有任何报错**。
   */
  offline?: boolean
}

function snsOriginalExpectation(options: {
  originalWidth?: number
  originalHeight?: number
  originalBytes?: number
}): SnsOriginalExpectation {
  const positive = (value: number | undefined): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
  const width = positive(options.originalWidth)
  const height = positive(options.originalHeight)
  const bytes = positive(options.originalBytes)
  return {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
  }
}

/**
 * 朋友圈取图：**本地优先、CDN 兜底**（2026-10-19 用户口径变更）。
 *
 * ## 顺序（改前先读，别退回 CDN 优先）
 *
 *  ⓪ **长期归档** `<数据根>/moments-media/<md5 前两位>/<md5>.<ext>`：跨重启、跨密钥
 *    保留；只要拿到过原图就直接显示，不再联网（这就是「下次进入先用本地」）。
 *  ① `decoded_images/sns-media` 的落盘原图（本机快路径）→ 显示，并补写长期归档；
 *  ② 微信原始目录里的原图（`cache/<月>/Sns/Img`）→ 显示，写入两处缓存；
 *  ③ **只有以上都没有**且在线 → 向 CDN 要 `/0` 原图；取回写两处；
 *  ④ 本机缩略图兜底 —— 刻意放在最后，且 `thumb: true` 永不覆盖原图。
 *
 * 为什么不再「有网先 CDN」：用户明确要求「先用本地显示，然后再使用 CDN」。而 md5 是
 * 内容寻址，本地那份一旦是原图就与 CDN 同一张，先看本地不会看到「旧的、缩略的图」；
 * 只有本地没有原图时才需要出网。无网时跳过 ③，行为与之前一致。
 *
 * ## 缩略图为什么仍放最后
 *
 * `msg/attach` 里的 `_t/_h/_b` 缩略图一旦排在原图/ CDN 之前，就会永久遮住高清图；
 * 这里只有 ①②③ 都失败才拿它，且前端按 `thumb` 标记，下一轮仍会来要原图。
 *
 * @param rc - 运行上下文（只用 `dirs()` 与 `rawWechatBase()`）。
 * @param options - 见 {@link SnsImageOptions}。
 * @returns 图片 data URL；各路都失败时把原因合并，便于区分「本地没有」与「CDN 失败」。
 */
export async function snsImageWithCdnFirst(
  rc: { dirs: () => { decrypted: string; decoded: string }; rawWechatBase: (decrypted: string) => string },
  options: SnsImageOptions,
  keys: { aesKey: string | undefined; xorKey: number },
): Promise<ImageDataUrlResult> {
  const dirs = rc.dirs()
  const base = rc.rawWechatBase(dirs.decrypted) || undefined
  const { aesKey, xorKey } = keys
  const url = String(options.url ?? '')
  const token = String(options.token ?? '')
  const seed = String(options.seed ?? '')
  const uhdUrl = String(options.uhdUrl ?? '')
  const uhdToken = String(options.uhdToken ?? '')
  const uhdSeed = String(options.uhdSeed ?? '')
  const decoded = dirs.decoded
  const offline = options.offline === true
  const expectation = snsOriginalExpectation(options)
  // 追踪：卡片只显示默认文案时，唯一能取证的地方就是这里（应用日志 app.log）
  const tag = '[sns-image] md5=' + options.md5.slice(0, 8) + (offline ? ' [无网]' : '')
  const hasCdn = url !== '' && token !== '' && seed !== ''
  const hasUhd = uhdUrl !== '' && uhdToken !== '' && uhdSeed !== ''

  /** 本机那条：`allowThumb=false` 只要原图，`true` 连缩略图一起收。 */
  const local = async (allowThumb: boolean) =>
    resolveSnsImageDataUrl(base, aesKey, xorKey, options.md5, options.timelineId, options.mediaId, allowThumb)

  // ⓪ 长期归档：跨密钥/重启保留的那份。历史归档里可能混进 200x300 预览图，
  // 所以命中后仍要过尺寸校验；不合格就继续往下找，绝不再无条件短路。
  const archived = lookupArchivedOriginal(decoded, options.md5)
  if (archived !== null) {
    const evaluation = evaluateSnsOriginal(archived.bytes, expectation)
    if (evaluation.accepted) {
      console.error(tag + ' 长期归档原图（长度 ' + String(archived.bytes.length) + '）')
      return { url: originalAsDataUrl(archived) }
    }
    console.error(tag + ' 长期归档被拒绝：' + String(evaluation.reason))
  }

  // ① 解码缓存里的原图（同一台机器的快路径），顺手补写长期归档。
  const stored = lookupOriginal(decoded, options.md5)
  if (stored !== null) {
    const evaluation = evaluateSnsOriginal(stored.bytes, expectation)
    if (evaluation.accepted) {
      saveArchivedOriginal(decoded, options.md5, stored.bytes, {
        expectation,
        requireQuality: true,
        replaceIfLarger: true,
      })
      console.error(tag + ' 已下载的原图（长度 ' + String(stored.bytes.length) + '，已补写长期归档）')
      return { url: originalAsDataUrl(stored) }
    }
    console.error(tag + ' 解码缓存被拒绝：' + String(evaluation.reason))
  }

  // ② 微信原始目录里的原图：落地即写穿两处缓存。
  const localOriginal = await local(false)
  if (localOriginal.url) {
    const bytes = dataUrlToBuffer(localOriginal.url)
    const evaluation = bytes === null ? null : evaluateSnsOriginal(bytes, expectation)
    if (evaluation?.accepted === true) {
      console.error(tag + ' 本机原图（长度 ' + String(localOriginal.url.length) + '）')
      saveOriginalFromDataUrl(decoded, options.md5, localOriginal.url, {
        expectation,
        requireQuality: true,
      })
      return localOriginal
    }
    console.error(tag + ' 本机原图被拒绝：' + String(evaluation?.reason ?? '返回的不是 base64 图片'))
  }

  // ③ 本地确实没有可用的高清原图，才出网。UHD 优先；离线时两档都跳过。
  if (!offline && hasUhd) {
    const uhd = await fetchSnsCdnImage(uhdUrl, uhdToken, uhdSeed)
    if (uhd.dataUrl) {
      const bytes = dataUrlToBuffer(uhd.dataUrl)
      const evaluation = bytes === null ? null : evaluateSnsOriginal(bytes, expectation)
      if (evaluation?.accepted === true) {
        saveOriginalFromDataUrl(decoded, options.md5, uhd.dataUrl, {
          expectation,
          requireQuality: true,
        })
        console.error(tag + ' UHD CDN 原图（长度 ' + String(uhd.dataUrl.length) + '，已落盘）')
        return { url: uhd.dataUrl }
      }
      console.error(tag + ' UHD CDN 结果被拒绝：' + String(evaluation?.reason ?? '返回的不是 base64 图片'))
    } else {
      console.error(tag + ' UHD CDN 失败：' + String(uhd.error))
    }
  } else if (!offline && (uhdUrl !== '' || uhdToken !== '' || uhdSeed !== '')) {
    console.error(tag + ' UHD 三件套不完整（url/token/seed），跳过 UHD')
  }

  if (!offline && hasCdn) {
    // ⚠️ 这里原先跟着一句「整份 XOR 用我们这份 WxIsaac64 构建做不到」的断言，那是错的：
    // 2026-10-08 真库/真网/真 WASM 测过两份 WASM 同一份、分块与一次性生成逐字节相同、
    // 9/9 张都解出合法 JPEG。真正病因曾是 `sns-cdn-image.ts` 的结尾判据过严（CDN 在
    // EOI 后挂 24 字节签名块），已修。别再照那句旧断言去换二进制。
    const cdn = await fetchSnsCdnImage(url, token, seed)
    if (cdn.dataUrl) {
      const bytes = dataUrlToBuffer(cdn.dataUrl)
      const evaluation = bytes === null ? null : evaluateSnsOriginal(bytes, expectation)
      if (evaluation?.accepted === true) {
        saveOriginalFromDataUrl(decoded, options.md5, cdn.dataUrl, {
          expectation,
          requireQuality: true,
        })
        console.error(tag + ' CDN 原图（长度 ' + String(cdn.dataUrl.length) + '，已落盘）')
        return { url: cdn.dataUrl }
      }
      console.error(tag + ' CDN 结果被拒绝：' + String(evaluation?.reason ?? '返回的不是 base64 图片'))
    } else {
      console.error(tag + ' CDN 失败：' + String(cdn.error))
    }
  } else if (!offline) {
    console.error(tag + ' 缺 CDN 三件套（url/token/seed），只能走本机')
  }

  // ④ 本机缩略图兜底 —— 顺序上刻意放在最后。
  const localThumb = await local(true)
  if (localThumb.url) {
    console.error(tag + ' 本机缩略图兜底（长度 ' + String(localThumb.url.length) + '）')
    // ⚠️ 刻意**不**写穿：缩略图进了落盘缓存就会变成永久的「高清」，正好毁掉这次的目的。
    // `thumb: true` 让前端**不把它当高清缓存**，于是原图下次取到时能覆盖它。
    return { url: localThumb.url, thumb: true }
  }

  console.error(tag + ' 各路都失败：本机原图=' + String(localOriginal.error)
    + ' / CDN=' + (hasCdn ? '见上' : '未配置')
    + ' / 本机缩略图=' + String(localThumb.error))
  return { error: (localOriginal.error ?? '本地解码失败')
    + '；CDN：' + (hasCdn ? '取图失败' : '缺少 CDN 三件套') }
}
