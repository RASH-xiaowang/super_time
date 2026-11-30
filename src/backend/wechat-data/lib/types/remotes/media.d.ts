import { type HarvestResult, type HarvestStatus } from '../query/original-harvester.ts';
import { type WxcdnQuota } from '../query/wxcdn-original.ts';
import type { RemoteImageResult } from '../query/remote-image.ts';
import { type SnsMediaInput } from '../query/export-sns-media.ts';
import { type StreamControl } from '../query/zip.ts';
import type { AvatarResult, EmoticonDataUrlsResult, EmoticonsSnapshot, FilesSnapshot, ImageDataUrlResult, OriginalBatchResult, OriginalFetchPlan } from '../types.ts';
import type { MediaRemoteCtx } from './media-context.ts';
import { type ImageBatchItem } from './media-chat-image.ts';
import { type SnsImageOptions } from './media-sns-image.ts';
import { type SnsVideoCoverBatchOptions, type SnsVideoCoverBatchResult } from './media-sns-cover.ts';
export { IMAGE_BATCH_CONCURRENCY, mapWithConcurrency } from '../query/concurrency.ts';
export type { MediaRemoteCtx } from './media-context.ts';
export type { ImageBatchItem } from './media-chat-image.ts';
export { withoutDataUrlWhenFile } from './media-lan.ts';
export type { SnsVideoCoverBatchItem, SnsVideoCoverBatchOptions, SnsVideoCoverBatchResult } from './media-sns-cover.ts';
export type { SnsImageOptions } from './media-sns-image.ts';
export declare function createMediaRemotes(rc: MediaRemoteCtx): {
    getEmoticonDataUrl(options: {
        md5: string;
        emojiUrl?: string;
    }): Promise<ImageDataUrlResult>;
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
    getEmoticonDataUrls(options: {
        items: Array<{
            md5: string;
            emojiUrl?: string;
        }>;
        localOnly?: boolean;
    }): Promise<EmoticonDataUrlsResult>;
    getImageOriginal(options: {
        username?: string;
        localId?: number;
    }): Promise<{
        ok: boolean;
        format?: string;
        bytes?: number;
        note?: string;
        error?: string;
    }>;
    /**
     * 盘点「每条图片消息的原图能不能拿到」——**纯本机扫描，不联网**。
     *
     * 存在的原因：用户问得出「为什么这张没有原图」，而答案分三类（本机已有 / 可联网取 /
     * 只有登录态才拿得到）。不给这个数，界面上只能给一句「取不到」。
     * 计划与执行的计数同源（都是 `scanImageOriginalPlan`），不会出现「报 8000 张、实际取 7000 张」。
     * @returns 覆盖率盘点（见 `OriginalFetchPlan`）；未配置原始目录时全 0。
     */
    planOriginalFetch(): Promise<OriginalFetchPlan>;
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
    fetchOriginalImagesBatch(options?: {
        limit?: number;
        concurrency?: number;
    }): Promise<OriginalBatchResult>;
    /**
     * 原图自动收割：`start` 挂监控 / `stop` 停止 / `now` 手动扫一遍。
     * 这是拿到高清原图唯一不越界的通路（`tpurl` 全 403、内存 JPEG 与 md5 交集为 0）：
     * 微信负责下载，我们负责收割 —— 不联网、不碰凭据、不注入进程。
     */
    originalHarvest(action: "start" | "stop" | "now"): Promise<HarvestResult | HarvestStatus>;
    getOriginalHarvestStatus: () => Promise<HarvestStatus>;
    getWxcdnQuota: () => Promise<{
        quota?: WxcdnQuota;
        error?: string;
    }>;
    getRemoteImages(options: {
        urls?: string[];
    }): Promise<{
        items: RemoteImageResult[];
    }>;
    getMapGeoJson: (options?: {
        urls?: string[];
    }) => Promise<import("../types-panels.ts").MapGeoJsonResult>;
    getMessageFile(options: {
        fileName: string;
        size?: number;
        createTime?: number;
        fileMd5?: string;
    }): ImageDataUrlResult;
    getSnsVideoCoverDataUrl(options: {
        md5?: string;
        timelineId?: string;
        mediaId?: string;
        thumb?: string;
        key?: string;
        offline?: boolean;
    }): Promise<ImageDataUrlResult>;
    /** W2-5.6：一批封面。解析走一次列举，CDN 取回走有界并发。 */
    getSnsVideoCoversBatch(options: SnsVideoCoverBatchOptions): Promise<SnsVideoCoverBatchResult>;
    getSnsVideoDataUrl(options: {
        md5?: string;
        timelineId?: string;
        mediaId?: string;
        url?: string;
        key?: string;
    }): Promise<ImageDataUrlResult>;
    exportSnsVideo(options: {
        md5?: string;
        timelineId?: string;
        mediaId?: string;
        url?: string;
        key?: string;
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl): Promise<{
        ok: boolean;
        path?: string;
        bytes?: number;
        format?: string;
        source?: "local" | "cdn";
        error?: string;
    }>;
    /**
     * Save one Moments still image at its original quality.
     *
     * The long-term archive and decoded original cache are checked first; the
     * CDN fallback is the `/0` original endpoint and its decrypted bytes must
     * pass an image magic check before anything is written.
     */
    exportSnsImage(options: SnsMediaInput & {
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl): Promise<{
        ok: boolean;
        path?: string;
        bytes?: number;
        format?: string;
        source?: "local" | "cdn";
        error?: string;
    }>;
    /**
     * Save one chat image after proving the decoded result is not a thumbnail.
     * The existing best local tier and the user-authorized original fetch are
     * tried first; if only a thumbnail remains, nothing is written.
     */
    exportChatImage(options: {
        username: string;
        localId: number;
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl): Promise<{
        ok: boolean;
        path?: string;
        bytes?: number;
        format?: string;
        source?: string;
        error?: string;
    }>;
    getFavoriteMediaDataUrl: (options: import("./media-favorites.ts").FavoriteMediaOptions) => ImageDataUrlResult;
    exportFavoriteImage: (options: import("./media-favorites.ts").FavoriteMediaOptions & {
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    exportFavoriteVideo: (options: import("./media-favorites.ts").FavoriteMediaOptions & {
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    exportFavoriteFile: (options: import("./media-favorites.ts").FavoriteMediaOptions & {
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    getFileImageDataUrl: (options: {
        md5: string;
        thumbFirst?: boolean;
    }) => Promise<ImageDataUrlResult>;
    getFileImageDataUrls: (options: {
        keys: string[];
        thumbFirst?: boolean;
    }) => Promise<import("../types-panels.ts").FileImageDataUrlsResult>;
    getAvatar(options: {
        username: string;
        nickname?: string;
    }): AvatarResult;
    getAvatarsLocal(options: {
        usernames: string[];
    }): Record<string, string>;
    /**
     * 取一条消息的图片（data URL），**自动取原图**：解出来是缩略图时会自己再试一次升级
     * （本机重解 → CDN 直链），不需要用户点按钮。算法体在 `imageWithAutoUpgrade`。
     * @param options - `username` 会话；`localId` 消息 id。
     * @returns data URL + 格式；`thumb: true` 表示这次仍是缩略图（升级没成功）。
     */
    getImageDataUrl(options: {
        username: string;
        localId: number;
    }): Promise<ImageDataUrlResult>;
    /** 批量取图：同样自动取原图，但**只走本机重解**（不联网，否则首屏拖到分钟级）。 */
    getImageDataUrlsBatch(options: {
        items: Array<{
            username: string;
            localId: number;
        }>;
        fileOnly?: boolean;
    }): Promise<{
        items: ImageBatchItem[];
    }>;
    /** 密钥只在 `resolveImageKeyPair` 一处判定；CDN/本机两条路见 `snsImageWithCdnFirst`。 */
    getSnsImageDataUrl(options: SnsImageOptions): Promise<ImageDataUrlResult>;
    exportChatVideo: (options: {
        username: string;
        localId: number;
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    exportChatFile: (options: {
        username: string;
        localId: number;
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    exportFileImage: (options: {
        md5: string;
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    exportFileVideo: (options: {
        md5: string;
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    exportFileAttachment: (options: {
        fileName: string;
        size?: number;
        createTime?: number;
        md5?: string;
        dest: string;
        jobId?: string;
    }, ctrl?: StreamControl) => Promise<import("../types-moments.ts").MediaOriginalExportResult>;
    getVoiceInfo: (options: {
        username: string;
        localId: number;
        svrId?: string;
    }) => import("../types-panels.ts").VoiceInfoResult;
    getVoiceDataUrl: (options: {
        username?: string;
        localId?: number;
        svrId?: string;
    }) => Promise<import("../types-ask-export.ts").VoiceDataUrlResult>;
    getVideoInfo: (options: {
        username?: string;
        localId?: number;
        md5?: string;
    }) => import("../types-panels.ts").VideoInfoResult;
    getEmoticons(options?: {
        limit?: number;
        offset?: number;
        includeOthers?: boolean;
    }): Promise<EmoticonsSnapshot>;
    getFiles(options?: {
        limit?: number;
        offset?: number;
        category?: string;
        q?: string;
    }): FilesSnapshot;
};
