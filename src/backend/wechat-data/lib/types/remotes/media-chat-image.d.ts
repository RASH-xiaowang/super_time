import { type DecodeImageOptions } from '../query/media-image-async.ts';
import type { ImageDataUrlResult } from '../types.ts';
import type { MediaRemoteCtx } from './media-context.ts';
/** 一次批量取图最多几张（IPC 载荷与单次解码耗时的折中；超出的条目按单张语义回错误）。 */
export declare const IMAGE_BATCH_MAX = 200;
/** 批量取图的返回条目（`url`/`error` 与单张入口同义）。 */
export interface ImageBatchItem {
    username: string;
    localId: number;
    url?: string;
    format?: string;
    /**
     * true = 这一份是缩略/中图（本机还没有更大的）——与单张入口的 `ImageDataUrlResult.thumb` 同义。
     * 声明它是因为**运行期一直就有**：下面 `items.map` 里展开的正是 `decodeImageDataUrl(...)`
     * 的返回值。前端预取要把结果写进内存缓存，缓存里少了这个标记，「本机只有缩略图」那句
     * 提示就会在命中缓存时凭空消失。
     */
    thumb?: boolean;
    /** 相对 decoded_images 的落盘路径（与单张入口同义）；前端据此拼 wechat-media:// 省 base64。 */
    file?: string;
    /** 局域网取图地址。局域网访问开着且文件已落盘时才有。 */
    lanUrl?: string;
    error?: string;
}
/**
 * Resolve one chat image for disk export without ever accepting a thumbnail.
 * If the first decode is the `.t.` tier, force the normal original-upgrade
 * route and re-check the result before returning bytes.
 */
export declare function resolveChatOriginalImage(rc: MediaRemoteCtx, username: string, localId: number): Promise<{
    bytes?: Buffer;
    format?: string;
    error?: string;
}>;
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
export declare function imageWithAutoUpgrade(rc: MediaRemoteCtx, username: string, localId: number, base: string | undefined, aesKey: string | undefined, xorKey: number | undefined, allowNetwork: boolean, decodeOptions?: DecodeImageOptions): Promise<ImageDataUrlResult>;
/**
 * 批量取图并自动升级（模块级算法体）。
 *
 * **只走本机重解**（`allowNetwork=false`）：一屏几十张，每张都发一次 CDN 请求会把首屏拖到分钟级。
 * @param rc - 媒体域上下文。
 * @param rawItems - 屏上待取的图片（会被截断到 `IMAGE_BATCH_MAX`）。
 * @returns 逐条结果，顺序与入参一致。
 */
export declare function imagesBatchWithAutoUpgrade(rc: MediaRemoteCtx, rawItems: Array<{
    username: string;
    localId: number;
}> | undefined, base: string | undefined, aesKey: string | undefined, xorKey: number | undefined, fileOnly: boolean): Promise<{
    items: ImageBatchItem[];
}>;
