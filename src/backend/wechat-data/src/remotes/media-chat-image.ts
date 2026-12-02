/**
 * 聊天图片：单张 / 批量取图，都自动尝试升级为原图（原 `remotes/media.ts` 第 76–116、
 * 173–229、743–831 行）。
 *
 * 两条路径共用 {@link imageWithAutoUpgrade}，区别只在 `allowNetwork`：单张可以出网
 * （用户就点那一下），批量只走本机重解（一屏几十张，每张一次 CDN 往返会把首屏拖到分钟级）。
 *
 * @module media-chat-image
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { resolveImageKeyPair } from '../query/image-key.ts'
import { tryUpgradeToOriginal, forgetAutoUpgradeAttempt } from '../query/image-auto-upgrade.ts'
import { IMAGE_BATCH_CONCURRENCY, mapWithConcurrency } from '../query/concurrency.ts'
import { decodeImageDataUrlAsync, type DecodeImageOptions } from '../query/media-image-async.ts'
import { resolveImageResourceHint, resolveImageResourceHintsBatch, type ImageResourceHint } from '../query/media-image.ts'
import { dataUrlToBuffer } from '../query/export-io.ts'
import { sniffExportMediaBytes } from '../query/export-sns-media.ts'
import { canonicalChatReference } from '../query/message-identity.ts'
import type { ImageDataUrlResult } from '../types.ts'
import type { MediaRemoteCtx } from './media-context.ts'
import { attachLanImageUrls } from './media-lan.ts'

/** 一次批量取图最多几张（IPC 载荷与单次解码耗时的折中；超出的条目按单张语义回错误）。 */
export const IMAGE_BATCH_MAX = 200

/** 批量取图的返回条目（`url`/`error` 与单张入口同义）。 */
export interface ImageBatchItem {
  username: string
  localId: number
  url?: string
  format?: string
  /**
   * true = 这一份是缩略/中图（本机还没有更大的）——与单张入口的 `ImageDataUrlResult.thumb` 同义。
   * 声明它是因为**运行期一直就有**：下面 `items.map` 里展开的正是 `decodeImageDataUrl(...)`
   * 的返回值。前端预取要把结果写进内存缓存，缓存里少了这个标记，「本机只有缩略图」那句
   * 提示就会在命中缓存时凭空消失。
   */
  thumb?: boolean
  /** 相对 decoded_images 的落盘路径（与单张入口同义）；前端据此拼 wechat-media:// 省 base64。 */
  file?: string
  /** 局域网取图地址。局域网访问开着且文件已落盘时才有。 */
  lanUrl?: string
  error?: string
}

/**
 * Resolve one chat image for disk export without ever accepting a thumbnail.
 * If the first decode is the `.t.` tier, force the normal original-upgrade
 * route and re-check the result before returning bytes.
 */
export async function resolveChatOriginalImage(
  rc: MediaRemoteCtx,
  username: string,
  localId: number,
): Promise<{ bytes?: Buffer; format?: string; error?: string }> {
  const decrypted = rc.dirs().decrypted
  const decoded = rc.dirs().decoded
  const base = rc.rawWechatBase(decrypted) || undefined
  const { aesKey, xorKey } = resolveImageKeyPair(decrypted)
  const read = async () => decodeImageDataUrlAsync(
    decrypted, decoded, username, localId, base, aesKey, xorKey, { fileOnly: true },
  )

  let result = await read()
  let upgradeError = ''
  if (result.thumb === true) {
    forgetAutoUpgradeAttempt(username, localId)
    const upgraded = await tryUpgradeToOriginal(
      decrypted, decoded, username, localId, base, aesKey, xorKey, true, { fileOnly: true },
    )
    if (upgraded.format) result = await read()
    else upgradeError = upgraded.error ?? ''
  }
  if (result.thumb === true) {
    return { error: '本机只有缩略图，未导出任何文件' + (upgradeError ? '：' + upgradeError : '') }
  }

  let bytes: Buffer | null = null
  if (result.file) {
    const absolute = isAbsolute(result.file) ? result.file : join(decoded, result.file)
    const rel = relative(decoded, absolute)
    if (rel.startsWith('..') || isAbsolute(rel)) return { error: '图片缓存路径越界，已拒绝读取' }
    try {
      bytes = readFileSync(absolute)
    } catch (e) {
      return { error: '读取原图失败：' + ((e as Error)?.message ?? String(e)) }
    }
  } else if (result.url) {
    bytes = dataUrlToBuffer(result.url)
  }
  if (!bytes) return { error: result.error ?? '本机未找到可导出的原图' }
  const media = sniffExportMediaBytes(bytes, 'image')
  if (!media) return { error: '解码结果不是可识别的图片，已拒绝写入' }
  const expectedMd5 = resolveImageResourceHint(decrypted, username, localId).md5
  if (expectedMd5 && /^[a-f0-9]{32}$/i.test(expectedMd5)) {
    const actualMd5 = createHash('md5').update(bytes).digest('hex')
    if (actualMd5 !== expectedMd5.toLowerCase()) {
      return { error: '图片内容 MD5 与消息记录不一致，已拒绝导出' }
    }
  }
  return { bytes, format: media.format }
}

/**
 * 取一张图并**自动尝试升级为原图**（模块级算法体）。
 *
 * 解出来是缩略图时再试一次升级：本机重解（几十毫秒）→ CDN 直链（一次网络往返）。
 * 升级成功就重新解一次（缓存槽已被原图占住，这次一定命中原图）；失败原样返回缩略图。
 *
 * 为什么放在后端而不是前端：前端虚拟列表一屏几十张，让前端在拿到 `thumb: true` 后再发
 * 一次 RPC 就是每张图两个请求，还要管「这张试过了别再试」的状态。放这里只有一个 RPC。
 * @param rc - 媒体域上下文。
 * @param username - 会话 username。
 * @param localId - 消息 local_id。
 * @param allowNetwork - 是否允许走 CDN 直链（批量路径传 false，避免拖慢首屏）。
 * @returns data URL + 格式；`thumb: true` 表示这次仍是缩略图。
 */
export async function imageWithAutoUpgrade(
  rc: MediaRemoteCtx,
  username: string,
  localId: number,
  base: string | undefined,
  aesKey: string | undefined,
  xorKey: number | undefined,
  allowNetwork: boolean,
  decodeOptions?: DecodeImageOptions,
): Promise<ImageDataUrlResult> {
  const decrypted = rc.dirs().decrypted
  const decoded = rc.dirs().decoded
  const r = await decodeImageDataUrlAsync(decrypted, decoded, username, localId, base, aesKey, xorKey, decodeOptions)
  // 只有「解出来是缩略图」才值得再试一次；已经是原图 / 出错都不动。
  if (r.thumb !== true || (r.url === undefined && r.file === undefined)) return r
  const up = await tryUpgradeToOriginal(
    decrypted, decoded, username, localId, base, aesKey, xorKey ?? 0xff, allowNetwork,
    { hint: decodeOptions?.hint, fileOnly: decodeOptions?.fileOnly },
  )
  if (up.format === undefined) return r
  const again = await decodeImageDataUrlAsync(decrypted, decoded, username, localId, base, aesKey, xorKey, decodeOptions)
  return again.url !== undefined || again.file !== undefined ? again : r
}

/**
 * 批量取图并自动升级（模块级算法体）。
 *
 * **只走本机重解**（`allowNetwork=false`）：一屏几十张，每张都发一次 CDN 请求会把首屏拖到分钟级。
 * @param rc - 媒体域上下文。
 * @param rawItems - 屏上待取的图片（会被截断到 `IMAGE_BATCH_MAX`）。
 * @returns 逐条结果，顺序与入参一致。
 */
export async function imagesBatchWithAutoUpgrade(
  rc: MediaRemoteCtx,
  rawItems: Array<{ username: string; localId: number }> | undefined,
  base: string | undefined,
  aesKey: string | undefined,
  xorKey: number | undefined,
  fileOnly: boolean,
): Promise<{ items: ImageBatchItem[] }> {
  const decrypted = rc.dirs().decrypted
  const decoded = rc.dirs().decoded
  const prepared = (Array.isArray(rawItems) ? rawItems : [])
    .slice(0, IMAGE_BATCH_MAX)
    .map((item) => {
      const chat = canonicalChatReference(decrypted, item.username, '图片会话')
      return {
        username: chat.username,
        localId: item.localId,
        ...(chat.error === undefined ? {} : { error: chat.error }),
      }
    })
  const validIndexes: number[] = []
  const validItems: Array<{ username: string; localId: number }> = []
  prepared.forEach((item, index) => {
    if (item.error !== undefined || item.username === '') return
    validIndexes.push(index)
    validItems.push({ username: item.username, localId: item.localId })
  })
  const hints: ImageResourceHint[] = resolveImageResourceHintsBatch(decrypted, validItems)
  const hintAt = new Map(validIndexes.map((index, at) => [index, hints[at]]))
  const md5s = hints.map(hint => hint.md5 ?? '')
  if (base) await rc.warmDecodedImages(decrypted, decoded, base, validItems, aesKey, xorKey ?? 0xff, md5s)
  const items = await mapWithConcurrency(prepared, IMAGE_BATCH_CONCURRENCY, async (it, index) => {
    if (it.error !== undefined || it.username === '') {
      return { username: it.username, localId: it.localId, error: it.error ?? '缺少会话 username' }
    }
    const r = await imageWithAutoUpgrade(rc, it.username, it.localId, base, aesKey, xorKey, false, {
      hint: hintAt.get(index),
      fileOnly,
    })
    return { username: it.username, localId: it.localId, ...r }
  })
  return { items: attachLanImageUrls(decrypted, items) }
}
