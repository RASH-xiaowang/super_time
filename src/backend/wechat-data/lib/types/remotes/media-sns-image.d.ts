import { type SnsOriginalExpectation } from '../query/image-dimensions.ts';
import type { ImageDataUrlResult } from '../types.ts';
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
export declare function saveOriginalFromDataUrl(decodedDir: string, md5: string, dataUrl: string | undefined, options?: {
    expectation?: SnsOriginalExpectation;
    requireQuality?: boolean;
}): boolean;
/** `getSnsImageDataUrl` 的入参：`md5` 等为旧口径，`url`/`token`/`seed` 为 CDN 通路（可选）。 */
export interface SnsImageOptions {
    md5: string;
    timelineId?: string;
    mediaId?: string;
    /** 库里存的 CDN 地址（`http://…/0`）：给了就走 CDN 通路。 */
    url?: string;
    /** 媒体标签上的 `token`：CDN 必需（实测 `token+idx=1` 才 200）。 */
    token?: string;
    /** `<enc key>` 解密种子（即 `im.key`）：CDN 必需，否则解不出图。 */
    seed?: string;
    /** XML 外层 `<size width>`：原图期望宽度。 */
    originalWidth?: number;
    /** XML 外层 `<size height>`：原图期望高度。 */
    originalHeight?: number;
    /** XML 外层 `<size totalSize>`：原图期望字节数（可缺省）。 */
    originalBytes?: number;
    /**
     * 真实 `<uhd>` 地址与独立三件套。
     *
     * ⚠️ UHD 的 `token`/`key`/`md5` 与普通 `<url>` **不是同一份**；真实样本中
     * `/2000` 保留尺寸段才返回 200，改成 `/0` 反而 400。
     */
    uhdUrl?: string;
    uhdToken?: string;
    uhdSeed?: string;
    /**
     * 界面侧判定「当前无网」（`navigator.onLine === false`）。缺省按**有网**处理。
     *
     * 为什么缺省是有网而不是无网：判错的方向不一样 —— 误判成有网只是多走一趟网络；
     * 误判成无网会让用户永远看不到刚上传的新图，而且**没有任何报错**。
     */
    offline?: boolean;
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
export declare function snsImageWithCdnFirst(rc: {
    dirs: () => {
        decrypted: string;
        decoded: string;
    };
    rawWechatBase: (decrypted: string) => string;
}, options: SnsImageOptions, keys: {
    aesKey: string | undefined;
    xorKey: number;
}): Promise<ImageDataUrlResult>;
