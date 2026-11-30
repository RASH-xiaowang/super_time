import type { ImageBatchItem } from './media-chat-image.ts';
/** 给已经落盘的图片补一条局域网地址。访问没开或路径不合规则保持原样。 */
export declare function attachLanImageUrls(decryptedDir: string, items: ImageBatchItem[]): ImageBatchItem[];
/**
 * `fileOnly` 模式的返回整形：有落盘文件就不再回传 base64（桌面端用 wechat-media:// 流式显示）。
 *
 * 没有 `file` 的情况（远端 CDN 取回、解码失败、老快照没写缓存）原样保留 `url`，
 * 调用方不需要再发一次请求；所以这是「能省则省」，不是另一个错误分支。
 * @param result - 单张/批量条目；不修改入参。
 * @returns 同形状结果；file 存在时删掉 url。
 */
export declare function withoutDataUrlWhenFile<T extends {
    file?: string;
    url?: string;
}>(result: T): T;
