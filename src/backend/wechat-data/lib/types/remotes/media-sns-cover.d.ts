import type { ImageDataUrlResult } from '../types.ts';
import type { MediaRemoteCtx } from './media-context.ts';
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
    md5?: string;
    timelineId?: string;
    mediaId?: string;
    thumb?: string;
    key?: string;
}
/** 批量封面请求。`offline` 整批共用（一条列表里的网络状况是同一个）。 */
export interface SnsVideoCoverBatchOptions {
    items: SnsVideoCoverBatchItem[];
    offline?: boolean;
}
/** 批量封面结果：与 `items` **同序**、同长（少一条就对不上号，宁可补一条带 error 的）。 */
export interface SnsVideoCoverBatchResult {
    items: Array<{
        md5: string;
        url?: string;
        error?: string;
    }>;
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
export declare function snsVideoCoversBatchIn(rc: MediaRemoteCtx, options: SnsVideoCoverBatchOptions): Promise<SnsVideoCoverBatchResult>;
export declare function snsVideoCoverWithCdnFirst(rc: MediaRemoteCtx, options: {
    md5?: string;
    timelineId?: string;
    mediaId?: string;
    thumb?: string;
    key?: string;
    offline?: boolean;
}): Promise<ImageDataUrlResult>;
