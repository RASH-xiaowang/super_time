
/**
 * 媒体域的 @Remote 处理器（M21 第三十九刀自 `gateway.ts` 搬出）。
 *
 * 域范围：表情/文件/头像、图片与表情的离线解码取回、朋友圈图片与视频（含导出）、
 * 语音与视频的信息与数据 URL。**语音转写（transcribeVoice*）不在这里** —— 它要写
 * `whisperTranscribing` 这类可变字段，等「语音」那一刀一起搬（ctx 要 get/set 一对）。
 * 机制同 KB 那一刀：类里保留 Remote 装饰器与签名，方法体改成一行转发。
 *
 * ## 2026-11-29：拆成子模块（M21 单文件 ≤1000 行）
 *
 * 本文件从此只保留 {@link createMediaRemotes} 这张「Remote 签名表」与公开导出面；
 * 算法体按读者关心的东西分到 `media-avatar` / `media-chat-image` / `media-lan` /
 * `media-ops` / `media-sns-image` / `media-sns-cover`，宿主能力接口在 `media-context`。
 * 既有 import 点一行都不用改。
 *
 * @module media
 */
import { createVoiceVideoRemotes } from './media-voice.ts'
import { createOriginalMediaExportRemotes, originalExportDestination } from './media-original-exports.ts'
import { createFileImageRemotes } from './media-file-images.ts'
import { createFavoriteMediaRemotes } from './media-favorites.ts'
import { queryEmoticons } from '../query/emoticons.ts'
import { queryFiles } from '../query/files.ts'
import { resolveImageKeyPair } from '../query/image-key.ts'
import { resolveImageOriginalLink, fetchImageOriginalToCache } from '../query/image-original.ts'
import { forgetAutoUpgradeAttempt } from '../query/image-auto-upgrade.ts'
import { scanImageOriginalPlanAsync, fetchOriginalImagesBatch as runOriginalImagesBatch, emptyOriginalBatchResult, recordFetchedOriginal } from '../query/image-original-batch.ts'
import { getOriginalHarvestStatus, stopOriginalHarvester, type HarvestResult, type HarvestStatus } from '../query/original-harvester.ts'
import { fetchQuota, type WxcdnQuota } from '../query/wxcdn-original.ts'
import type { RemoteImageResult } from '../query/remote-image.ts'
import { weixinVersion } from '../query/config.ts'
import { wechatCdnHostAllowed } from '../query/cdn-hosts.ts'
import { fetchSnsVideoDataUrl, resolveSnsVideoDataUrlAsync } from '../query/sns-video.ts'
import { clearDecodedImageCache, fetchEmoticonRemote, resolveImageResourceHint } from '../query/media-image.ts'
import { decodeEmoticonDataUrlAsync, decodeImageDataUrlAsync } from '../query/media-image-async.ts'
import { fetchEmoticonDataUrlsBatch } from '../query/emoticon-batch.ts'
import { loadSnsVideoBytes } from '../query/sns-video.ts'
import { loadSnsImageOriginalBytes, sniffExportMediaBytes, type SnsMediaInput } from '../query/export-sns-media.ts'
import { reportProgress, throwIfCancelled, type StreamControl } from '../query/zip.ts'
import { writeFileAtomicWithProgress } from '../query/export-io.ts'
import { canonicalChatReference } from '../query/message-identity.ts'
import { yieldToLoop } from '../query/search-build.ts'
import type {
  AvatarResult,
  EmoticonDataUrlsResult,
  EmoticonsSnapshot,
  FilesSnapshot,
  ImageDataUrlResult,
  OperationCategory,
  OperationStatus,
  OriginalBatchResult,
  OriginalFetchPlan,
} from '../types.ts'
import type { MediaRemoteCtx } from './media-context.ts'
import { avatarWithArchive, avatarsLocalWithArchive, messageFileDataUrl } from './media-avatar.ts'
import {
  IMAGE_BATCH_MAX,
  imagesBatchWithAutoUpgrade,
  imageWithAutoUpgrade,
  resolveChatOriginalImage,
  type ImageBatchItem,
} from './media-chat-image.ts'
import { remoteImagesWithOp, harvestWithOp, wxcdnQuotaWithOp, mapGeoJsonWithOp } from './media-ops.ts'
import { snsImageWithCdnFirst, type SnsImageOptions } from './media-sns-image.ts'
import { snsVideoCoverWithCdnFirst, snsVideoCoversBatchIn, type SnsVideoCoverBatchOptions, type SnsVideoCoverBatchResult } from './media-sns-cover.ts'
export { IMAGE_BATCH_CONCURRENCY, mapWithConcurrency } from '../query/concurrency.ts'
export type { MediaRemoteCtx } from './media-context.ts'
export type { ImageBatchItem } from './media-chat-image.ts'
export { withoutDataUrlWhenFile } from './media-lan.ts'
export type { SnsVideoCoverBatchItem, SnsVideoCoverBatchOptions, SnsVideoCoverBatchResult } from './media-sns-cover.ts'
export type { SnsImageOptions } from './media-sns-image.ts'

export function createMediaRemotes(rc: MediaRemoteCtx) {
  // 网关本地的类型（delegation 签名也用它）—— 纯类型导入，无运行期环
  const rawWechatBase = rc.rawWechatBase
  return {
    getEmoticons(options?: { limit?: number; offset?: number; includeOthers?: boolean }): Promise<EmoticonsSnapshot> {
      return queryEmoticons(rc.dirs().decrypted, options?.limit, options?.offset, rawWechatBase(rc.dirs().decrypted) || undefined, options?.includeOthers, rc.dirs().decoded)
    },

    getFiles(options?: { limit?: number; offset?: number; category?: string; q?: string }): FilesSnapshot {
      return queryFiles(rc.dirs().decrypted, options?.limit, options?.offset, options?.category, options?.q)
    },

    ...createVoiceVideoRemotes(rc),
    ...createOriginalMediaExportRemotes(rc),

    getAvatar(options: { username: string; nickname?: string }): AvatarResult {
      return avatarWithArchive(rc, options)
    },

    getAvatarsLocal(options: { usernames: string[] }): Record<string, string> {
      return avatarsLocalWithArchive(rc, options)
    },

    /**
     * 取一条消息的图片（data URL），**自动取原图**：解出来是缩略图时会自己再试一次升级
     * （本机重解 → CDN 直链），不需要用户点按钮。算法体在 `imageWithAutoUpgrade`。
     * @param options - `username` 会话；`localId` 消息 id。
     * @returns data URL + 格式；`thumb: true` 表示这次仍是缩略图（升级没成功）。
     */
    async getImageDataUrl(options: { username: string; localId: number }): Promise<ImageDataUrlResult> {
      const base = rawWechatBase(rc.dirs().decrypted) || undefined
      const { aesKey, xorKey } = resolveImageKeyPair(rc.dirs().decrypted)
      return imageWithAutoUpgrade(rc, options.username, options.localId, base, aesKey, xorKey, true)
    },

    /** 批量取图：同样自动取原图，但**只走本机重解**（不联网，否则首屏拖到分钟级）。 */
    async getImageDataUrlsBatch(options: { items: Array<{ username: string; localId: number }>; fileOnly?: boolean }): Promise<{ items: ImageBatchItem[] }> {
      const base = rawWechatBase(rc.dirs().decrypted) || undefined
      const { aesKey, xorKey } = resolveImageKeyPair(rc.dirs().decrypted)
      return imagesBatchWithAutoUpgrade(rc, options?.items, base, aesKey, xorKey, options?.fileOnly === true)
    },
    /** 密钥只在 `resolveImageKeyPair` 一处判定；CDN/本机两条路见 `snsImageWithCdnFirst`。 */
    getSnsImageDataUrl(options: SnsImageOptions): Promise<ImageDataUrlResult> {
      const pair = resolveImageKeyPair(rc.dirs().decrypted)
      return snsImageWithCdnFirst(rc, options, pair)
    },

    ...createFileImageRemotes(rc),

    ...createFavoriteMediaRemotes(rc),

    async getEmoticonDataUrl(options: { md5: string; emojiUrl?: string }): Promise<ImageDataUrlResult> {
      const base = rawWechatBase(rc.dirs().decrypted) || undefined
      const { aesKey, xorKey } = resolveImageKeyPair(rc.dirs().decrypted)
      const local = await decodeEmoticonDataUrlAsync(rc.dirs().decrypted, rc.dirs().decoded, base, options.md5, aesKey, xorKey)
      if (local.url) return local
      if (!options.emojiUrl) return local
      const remote = await fetchEmoticonRemote(options.emojiUrl, rc.dirs().decoded, options.md5.toLowerCase(),
        base ? { wechatBaseDir: base } : {})
      // 远端也失败时把两条原因都带上，便于区分「没走远端」与「远端失败」
      return remote.url ? remote : { error: (local.error ?? '本地解码失败') + '；' + (remote.error ?? '远端取图失败') }
    },

    /**
     * 批量取表情（E1，2026-09-28 性能修复）。
     *
     * 现场日志里 `getEmoticonDataUrl` 13 次、**均 27,253ms、峰值 71,909ms** ——
     * 两个原因叠在一起：① 前端逐张发 RPC（与封面的 A1 同病）；② 后端每次未命中都
     * 递归扫整棵 `msg/attach`（E2 已改成查索引）。这里解决 ①。
     *
     * ## 为什么顺序是「先本地全过一遍，再对剩下的并发取远端」
     *
     * 不能「逐条走完整链」—— 那样每条都要等一次网络往返，N 条就是 N 个往返的时间。
     * 拆成两趟之后：第一趟纯本地（查索引 + 解码，无网络，很快），把命中的直接定下来；
     * 第二趟只对剩下的并发出网，并按 `emoticon-batch.ts` 里的并发上限限流。
     * 算法整体搬在 `query/emoticon-batch.ts`（本函数只留签名 + 一行转发）。
     *
     * @param options - `items` 为屏上待取的表情（自动去重、忽略空 md5）。
     * @returns 逐条结果，`md5` 回信；顺序 = 去重后的入参顺序。
     */
    async getEmoticonDataUrls(options: { items: Array<{ md5: string; emojiUrl?: string }>; localOnly?: boolean }): Promise<EmoticonDataUrlsResult> {
      return fetchEmoticonDataUrlsBatch(rc.dirs().decrypted, rc.dirs().decoded, rawWechatBase(rc.dirs().decrypted) || undefined, options?.items, options?.localOnly === true)
    },

    async getImageOriginal(options: { username?: string; localId?: number }): Promise<{ ok: boolean; format?: string; bytes?: number; note?: string; error?: string }> {
      const chat = canonicalChatReference(
        rc.dirs().decrypted,
        String(options.username ?? ''),
        '图片会话',
      )
      if (chat.error !== undefined) return { ok: false, error: chat.error }
      const talker = chat.username
      const localId = Math.trunc(Number(options.localId))
      if (talker === '' || !Number.isFinite(localId)) return { ok: false, error: '缺少会话或消息 id' }
      // 用户显式点了「取原图」⇒ 清掉自动升级的「已试过」记忆，让这次一定真的重试
      // （否则 10 分钟 TTL 内会直接跳过，用户会觉得按钮没反应）。
      forgetAutoUpgradeAttempt(talker, localId)
      /**
       * 本机兜底：丢掉这张图的缓存条目、按本机现存最好的一档重解一次。
       *
       * 「取不到原图」有三条互不相同的原因，其中**两条都能靠这一步救回来**：
       *   ① 没有免登录直链（XML 里只有 CDN 文件标识）—— 但用户可能已经在微信里点开过，
       *      attach 里就有更大的那份 `.dat`；原先那种情况下槽位被先解出来的缩略图占住，
       *      后到的原图永远读不到（实测 106 条缓存里 35 条如此）。
       *   ② 直链**过期**（回 403/404）—— 同理，本机那份可能反而是有的。
       * 只有「本机确实只有缩略图」这一种才需要用户回微信里点一次。所以两条路径都先试它，
       * 否则用户会看到「取不到原图」而实际本机就有。
       * @returns 重解到非缩略图时的 format；否则 null（此时缓存条目会在下次读图时自动重建）。
       */
      const localFallback = async (): Promise<{ format?: string } | null> => {
        const hint = resolveImageResourceHint(rc.dirs().decrypted, talker, localId)
        if (!hint.md5) return null
        clearDecodedImageCache(rc.dirs().decoded, talker, hint.md5)
        const { aesKey, xorKey } = resolveImageKeyPair(rc.dirs().decrypted)
        const redone = await decodeImageDataUrlAsync(rc.dirs().decrypted, rc.dirs().decoded, talker, localId,
          rawWechatBase(rc.dirs().decrypted) || undefined, aesKey, xorKey)
        if (redone.url && !redone.thumb) return { format: redone.format }
        return null
      }
      const link = resolveImageOriginalLink(rc.dirs().decrypted, talker, localId)
      if (link === null) {
        const local = await localFallback()
        if (local !== null) {
          rc.op('task', 'image_original_fetch', 'ok', talker, '本机重解到更大的那一份（' + (local.format ?? '?') + '）')
          return { ok: true, format: local.format, note: '本机已重解到更大的那一份，这次没有联网' }
        }
        return { ok: false, error: '本机只有缩略图，请先在微信中查看原图，再回来重试。' }
      }
      const r = await fetchImageOriginalToCache(link, rc.dirs().decoded)
      if (r.bytes === undefined) {
        // 取回失败里最常见的一种是**直链过期**（预签名 URL 有有效期）—— 那时本机很可能
        // 已经有了更大的那一份（用户点开过），所以先试本机，再如实回报两条原因。
        const local = await localFallback()
        if (local !== null) {
          rc.op('task', 'image_original_fetch', 'ok', talker, '直链失效，改用本机那份（' + (local.format ?? '?') + '）')
          return { ok: true, format: local.format, note: '直链已失效，已改用本机更清晰的一份' }
        }
        rc.op('task', 'image_original_fetch', 'fail', talker, r.error ?? '取回失败')
        return { ok: false, error: '原图暂不可用，请稍后重试。' }
      }
      // 记进续跑索引：批量入口据此跳过「已经取回过」的图，不会为了同一张反复联网。
      recordFetchedOriginal(rc.dirs().decoded, link.md5)
      rc.op('task', 'image_original_fetch', 'ok', talker, String(r.bytes) + ' 字节 · ' + (r.format ?? '?'))
      return { ok: true, format: r.format, bytes: r.bytes }
    },

    /**
     * 盘点「每条图片消息的原图能不能拿到」——**纯本机扫描，不联网**。
     *
     * 存在的原因：用户问得出「为什么这张没有原图」，而答案分三类（本机已有 / 可联网取 /
     * 只有登录态才拿得到）。不给这个数，界面上只能给一句「取不到」。
     * 计划与执行的计数同源（都是 `scanImageOriginalPlan`），不会出现「报 8000 张、实际取 7000 张」。
     * @returns 覆盖率盘点（见 `OriginalFetchPlan`）；未配置原始目录时全 0。
     */
    async planOriginalFetch(): Promise<OriginalFetchPlan> {
      const decrypted = rc.dirs().decrypted
      const empty: OriginalFetchPlan = {
        messages: 0, uniqueMd5: 0, alreadyHd: 0, alreadyFetched: 0,
        candidates: 0, declaredBytes: 0, loginRequired: 0, wecomDirectLink: 0, noPointer: 0,
      }
      const rawRoot = rawWechatBase(decrypted)
      if (!rawRoot) return empty
      return (await scanImageOriginalPlanAsync(decrypted, rawRoot, rc.dirs().decoded, yieldToLoop)).plan
    },

    /**
     * 批量取回原图（免登录直链）：把全库那 16.6% 的一次取完，**可续跑**。
     *
     * 与单张路径一致：已有解密类任务在跑时不并发（回 `blocked`）、逐条失败不中断整批。
     * 成功的写进 `<decoded>/.originals-index.json` ⇒ 下次点一下接着走，不会重下。
     *
     * **明确不做的**：XML 里只有 `cdnbigimgurl`/`cdnmidimgurl` 的那 83.4% 需要微信登录态凭据
     * （见 `query/image-original.ts` 的边界说明），本接口不碰它们；那部分只能在微信里点开后
     * 用「升级为原图」收进来。
     * @param options - `limit`（0/不传 = 本次不限）、`concurrency`（默认 4）。
     * @returns 计数/字节/耗时/逐条失败原因；`blocked` 非空表示一张都没发请求。
     */
    async fetchOriginalImagesBatch(options?: { limit?: number; concurrency?: number }): Promise<OriginalBatchResult> {
      const decrypted = rc.dirs().decrypted
      const decoded = rc.dirs().decoded
      if (rc.decryptState.active) return emptyOriginalBatchResult('已有解密任务进行中')
      const rawRoot = rawWechatBase(decrypted)
      if (!rawRoot) return emptyOriginalBatchResult('未配置数据库目录，无法定位微信原始数据')
      rc.decryptState.op = 'image-original-batch'
      rc.decryptState.active = true
      rc.decryptState.done = 0
      rc.decryptState.total = 0
      rc.decryptState.failed = 0
      rc.decryptState.skipped = 0
      rc.decryptState.message = ''
      try {
        const r = await runOriginalImagesBatch(decrypted, rawRoot, decoded, {
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
          ...(options?.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
          onProgress: (done, total, fetched, failed, message) => {
            rc.decryptState.done = done
            rc.decryptState.total = total
            rc.decryptState.failed = failed
            rc.decryptState.message = message
          },
        })
        rc.decryptState.skipped = Math.max(0, r.candidates - r.attempted)
        const mb = (r.bytes / 1024 / 1024).toFixed(1)
        rc.op('task', 'image_original_fetch', r.failed === 0 ? 'ok' : 'fail', '批量',
          `取回 ${r.fetched}/${r.attempted} 张（${mb} MB），失败 ${r.failed}，剩余候选 ${r.remaining}`)
        return r
      } finally {
        rc.decryptState.active = false
        rc.decryptState.message = ''
      }
    },

    /**
     * 原图自动收割：`start` 挂监控 / `stop` 停止 / `now` 手动扫一遍。
     * 这是拿到高清原图唯一不越界的通路（`tpurl` 全 403、内存 JPEG 与 md5 交集为 0）：
     * 微信负责下载，我们负责收割 —— 不联网、不碰凭据、不注入进程。
     */
    async originalHarvest(action: 'start' | 'stop' | 'now'): Promise<HarvestResult | HarvestStatus> {
      if (action === 'stop') {
        stopOriginalHarvester()
        return getOriginalHarvestStatus()
      }
      return harvestWithOp(rc, action)
    },

    // 纯内存读取，单独一个 Remote 才不会被归成重任务（混进 originalHarvest 会被队列拒）。
    getOriginalHarvestStatus: async (): Promise<HarvestStatus> => getOriginalHarvestStatus(),
    // 第三方原图服务额度（本机唯一能覆盖那 81.6% 的通路；按流量计费）。
    getWxcdnQuota: async (): Promise<{ quota?: WxcdnQuota; error?: string }> => wxcdnQuotaWithOp(rc),
    // 算法体在模块级 `remoteImagesWithOp`；这里只保留签名 + 一行转发。
    async getRemoteImages(options: { urls?: string[] }): Promise<{ items: RemoteImageResult[] }> {
      return remoteImagesWithOp(rc, Array.isArray(options?.urls) ? options.urls : [])
    },

    // 算法体在模块级 `mapGeoJsonWithOp`；这里只保留签名 + 一行转发。
    getMapGeoJson: (options: { urls?: string[] } = {}) =>
      mapGeoJsonWithOp(rc, Array.isArray(options?.urls) ? options.urls : []),

    getMessageFile(options: { fileName: string; size?: number; createTime?: number; fileMd5?: string }): ImageDataUrlResult {
      return messageFileDataUrl(rc, options)
    },

    async getSnsVideoCoverDataUrl(options: { md5?: string; timelineId?: string; mediaId?: string; thumb?: string; key?: string; offline?: boolean }): Promise<ImageDataUrlResult> {
      return snsVideoCoverWithCdnFirst(rc, options)
    },

    /** W2-5.6：一批封面。解析走一次列举，CDN 取回走有界并发。 */
    async getSnsVideoCoversBatch(options: SnsVideoCoverBatchOptions): Promise<SnsVideoCoverBatchResult> {
      return snsVideoCoversBatchIn(rc, options)
    },

    async getSnsVideoDataUrl(options: { md5?: string; timelineId?: string; mediaId?: string; url?: string; key?: string }): Promise<ImageDataUrlResult> {
      const base = rawWechatBase(rc.dirs().decrypted) || undefined
      const local = await resolveSnsVideoDataUrlAsync(base, options.md5, options.timelineId, options.mediaId)
      if (local.url) return local
      const remote = typeof options.url === 'string' ? options.url.trim() : ''
      if (!remote || !/^https?:\/\//i.test(remote)) return local
      // 同封面：白名单判在发请求之前（M23）
      if (!wechatCdnHostAllowed(remote)) return { error: `${local.error ?? '本机没有该视频'}；视频地址的主机不在微信 CDN 清单内，已拒绝请求` }
      const fetched = await fetchSnsVideoDataUrl(remote, options.md5, { version: weixinVersion(), seed: options.key })
      if (fetched.url) {
        rc.op('task', 'sns_video_fetch', 'ok', '', `从 CDN 取回并解密朋友圈视频（${options.md5?.slice(0, 8) ?? '?'}…）`)
        return fetched
      }
      rc.op('task', 'sns_video_fetch', 'fail', '', fetched.error ?? '')
      return { error: fetched.error }
    },

    async exportSnsVideo(options: {
      md5?: string; timelineId?: string; mediaId?: string; url?: string; key?: string; dest: string; jobId?: string
    }, ctrl?: StreamControl): Promise<{ ok: boolean; path?: string; bytes?: number; format?: string; source?: 'local' | 'cdn'; error?: string }> {
      throwIfCancelled(ctrl?.signal)
      reportProgress(ctrl, 'locate', 0, 1)
      const dest = typeof options.dest === 'string' ? options.dest.trim() : ''
      if (!dest) return { ok: false, error: '未指定保存路径' }
      reportProgress(ctrl, 'read', 0, 0)
      const loaded = await loadSnsVideoBytes({
        base: rawWechatBase(rc.dirs().decrypted) || undefined,
        md5: options.md5,
        timelineId: options.timelineId,
        mediaId: options.mediaId,
        url: options.url,
        seed: options.key,
        version: weixinVersion(),
      })
      throwIfCancelled(ctrl?.signal)
      reportProgress(ctrl, 'read', 1, 1)
      if (loaded.error || !loaded.bytes) {
        rc.op('task', 'export_sns_video', 'fail', options.md5?.slice(0, 8) ?? '', loaded.error ?? '')
        return { ok: false, error: loaded.error ?? '取不到视频字节' }
      }
      const media = sniffExportMediaBytes(loaded.bytes, 'video')
      if (!media) {
        rc.op('task', 'export_sns_video', 'fail', options.md5?.slice(0, 8) ?? '', '取回内容不是视频容器')
        return { ok: false, error: '取回内容不是 MP4/MOV/M4V 视频容器，已拒绝写入' }
      }
      const finalDest = originalExportDestination(dest, media.format)
      try {
        await writeFileAtomicWithProgress(finalDest, loaded.bytes, ctrl)
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e)
        rc.op('task', 'export_sns_video', 'fail', options.md5?.slice(0, 8) ?? '', msg)
        return { ok: false, error: `写入失败：${msg}` }
      }
      const source = loaded.source === 'remote' ? 'cdn' : 'local'
      rc.op('task', 'export_sns_video', 'ok', options.md5?.slice(0, 8) ?? '', `${loaded.bytes.length} 字节 · ${loaded.source}`)
      return { ok: true, path: finalDest, bytes: loaded.bytes.length, format: media.format, source }
    },

    /**
     * Save one Moments still image at its original quality.
     *
     * The long-term archive and decoded original cache are checked first; the
     * CDN fallback is the `/0` original endpoint and its decrypted bytes must
     * pass an image magic check before anything is written.
     */
    async exportSnsImage(options: SnsMediaInput & { dest: string; jobId?: string }, ctrl?: StreamControl): Promise<{
      ok: boolean; path?: string; bytes?: number; format?: string; source?: 'local' | 'cdn'; error?: string
    }> {
      throwIfCancelled(ctrl?.signal)
      reportProgress(ctrl, 'locate', 0, 1)
      const dest = typeof options.dest === 'string' ? options.dest.trim() : ''
      if (!dest) return { ok: false, error: '未指定保存路径' }
      reportProgress(ctrl, 'read', 0, 0)
      const { aesKey, xorKey } = resolveImageKeyPair(rc.dirs().decrypted)
      const loaded = await loadSnsImageOriginalBytes({
        base: rawWechatBase(rc.dirs().decrypted) || undefined,
        decodedDir: rc.dirs().decoded,
        ...(aesKey ? { aesKey } : {}),
        xorKey,
        weixinVersion: weixinVersion(),
      }, options)
      throwIfCancelled(ctrl?.signal)
      reportProgress(ctrl, 'read', 1, 1)
      if (!loaded.bytes) {
        rc.op('task', 'export_sns_image', 'fail', String(options.md5 ?? '').slice(0, 8), loaded.error ?? '')
        return { ok: false, error: loaded.error ?? '取不到朋友圈原图' }
      }
      const finalDest = originalExportDestination(dest, loaded.format ?? 'bin')
      try {
        await writeFileAtomicWithProgress(finalDest, loaded.bytes, ctrl)
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e)
        rc.op('task', 'export_sns_image', 'fail', String(options.md5 ?? '').slice(0, 8), msg)
        return { ok: false, error: `写入失败：${msg}` }
      }
      rc.op('task', 'export_sns_image', 'ok', String(options.md5 ?? '').slice(0, 8),
        `${loaded.bytes.length} 字节 · ${loaded.source ?? 'unknown'} · ${loaded.format ?? '?'}`)
      return {
        ok: true,
        path: finalDest,
        bytes: loaded.bytes.length,
        ...(loaded.format ? { format: loaded.format } : {}),
        ...(loaded.source ? { source: loaded.source } : {}),
      }
    },

    /**
     * Save one chat image after proving the decoded result is not a thumbnail.
     * The existing best local tier and the user-authorized original fetch are
     * tried first; if only a thumbnail remains, nothing is written.
     */
    async exportChatImage(options: { username: string; localId: number; dest: string; jobId?: string }, ctrl?: StreamControl): Promise<{
      ok: boolean; path?: string; bytes?: number; format?: string; source?: string; error?: string
    }> {
      throwIfCancelled(ctrl?.signal)
      reportProgress(ctrl, 'locate', 0, 1)
      const dest = typeof options.dest === 'string' ? options.dest.trim() : ''
      if (!dest) return { ok: false, error: '未指定保存路径' }
      const chat = canonicalChatReference(rc.dirs().decrypted, String(options.username ?? ''), '图片会话')
      if (chat.error !== undefined) return { ok: false, error: chat.error }
      const localId = Math.trunc(Number(options.localId))
      if (chat.username === '' || !Number.isFinite(localId)) return { ok: false, error: '缺少会话或消息 id' }
      reportProgress(ctrl, 'read', 0, 0)
      const resolved = await resolveChatOriginalImage(rc, chat.username, localId)
      throwIfCancelled(ctrl?.signal)
      reportProgress(ctrl, 'read', 1, 1)
      if (!resolved.bytes) {
        rc.op('task', 'export_chat_image', 'fail', chat.username, resolved.error ?? '')
        return { ok: false, error: resolved.error ?? '取不到聊天原图' }
      }
      const finalDest = originalExportDestination(dest, resolved.format ?? 'bin')
      try {
        await writeFileAtomicWithProgress(finalDest, resolved.bytes, ctrl)
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e)
        rc.op('task', 'export_chat_image', 'fail', chat.username, msg)
        return { ok: false, error: `写入失败：${msg}` }
      }
      rc.op('task', 'export_chat_image', 'ok', chat.username,
        `${resolved.bytes.length} 字节 · ${resolved.format ?? '?'}`)
      return {
        ok: true,
        path: finalDest,
        bytes: resolved.bytes.length,
        ...(resolved.format ? { format: resolved.format } : {}),
        source: 'local',
      }
    },

  }
}
