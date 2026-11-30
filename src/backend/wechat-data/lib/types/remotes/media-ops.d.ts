import { type WxcdnQuota } from '../query/wxcdn-original.ts';
import { type HarvestResult } from '../query/original-harvester.ts';
import { type RemoteImageResult } from '../query/remote-image.ts';
import type { MapGeoJsonResult } from '../types.ts';
import type { MediaRemoteCtx } from './media-context.ts';
/**
 * 远程图片代理（M23）：渲染层要看一张只存在于微信 CDN 上的图时，改由后端取回 + 落盘缓存。
 *
 * 为什么这一条值得单独存在：卡片缩略图 / 朋友圈远程图 / 视频号封面这些地址今天**由渲染层
 * 直接向消息 XML 里的 https 地址发请求** —— 不进操作记录、没有缓存（同一次滚动反复要同一张）。
 * 把它收到后端之后那两件事才成立，而 CSP `img-src` 里的 `https:` 通配也才可能拿掉。
 *
 * 只代取**腾讯系主机**（判据与原因见 `query/cdn-hosts.ts`）：站外图床会被拒，界面上表现为
 * 没有封面而不是破图。这条口径同时写进隐私声明，别让它成为只在代码里的隐藏规则。
 * @param rc - 媒体域上下文。
 * @param urls - 一批图片地址（去重后最多 40 张，超出的条目回错误让调用方分批）。
 * @returns `{items}`：每条带原请求的 `url`、可画的 `dataUrl`（或 `error`）、以及这次是否
 *   来自本机缓存。
 */
export declare function remoteImagesWithOp(rc: MediaRemoteCtx, urls: string[]): Promise<{
    items: RemoteImageResult[];
}>;
/**
 * 公共地图 GeoJSON 代理：渲染层不再直接出网，改由这里固定白名单取回。
 *
 * `urls` 只是候选顺序；真正能发出请求的地址由 `query/map-geo.ts` 再次校验。
 * 只含公开行政区划数据，不含任何用户消息、联系人或账号信息。
 * @param rc - 媒体域上下文（用于把取回结果写进操作记录）。
 * @param urls - 候选 GeoJSON 地址。
 * @returns 第一份可用的 GeoJSON，或首条可展示的失败原因。
 */
export declare function mapGeoJsonWithOp(rc: MediaRemoteCtx, urls: string[]): Promise<MapGeoJsonResult>;
/**
 * 原图自动收割的算法体（`start` 挂监控 / `now` 手动扫一遍）。
 *
 * 两个动作合成一个函数是为了守住 `createMediaRemotes` 的行数棘轮（250 行上限）。
 *
 * 这是**拿到高清原图唯一不越界的通路**（2026-10-17 实测：`tpurl` 全 403、
 * 内存里的 `tpauthkey` 拼进 URL 也全 403、内存里的 JPEG 与数据库 md5 交集为 0）。
 * 微信负责下载，我们负责收割：不联网、不碰凭据、不注入进程。
 * @param rc - 媒体域上下文。
 * @param action - `start` 只挂监控（毫秒级返回）/ `now` 扫一遍 `msg/attach` 下所有 `_h.dat`。
 * @returns 收割结果（`start` 恒为空结果）。
 */
export declare function harvestWithOp(rc: MediaRemoteCtx, action: 'start' | 'now'): Promise<HarvestResult>;
/**
 * 读第三方原图服务的额度（模块级算法体）。
 * @param rc - 媒体域上下文。
 * @returns 套餐名、总量、已用、剩余、重置时间；失败时 `{ error }`。
 */
export declare function wxcdnQuotaWithOp(rc: MediaRemoteCtx): Promise<{
    quota?: WxcdnQuota;
    error?: string;
}>;
