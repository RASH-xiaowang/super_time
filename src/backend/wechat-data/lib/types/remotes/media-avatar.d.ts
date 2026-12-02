import type { AvatarResult, ImageDataUrlResult } from '../types.ts';
import type { MediaRemoteCtx } from './media-context.ts';
/**
 * 取头像并顺手归档（2026-10-19）：好友被删/清缓存后，朋友圈仍能靠归档头像对上号。
 * 抽成独立函数是因为 `createMediaRemotes` 那一大对象已顶到函数行数棘轮，不能再长。
 * @param rc - 媒体域上下文。
 * @param options - username + 可选昵称。
 * @returns AvatarResult；本机没有时先查归档，再回原结果。
 */
export declare function avatarWithArchive(rc: MediaRemoteCtx, options: {
    username: string;
    nickname?: string;
}): AvatarResult;
/**
 * 批量取本地头像并归档；本机没有的用归档补（好友删除后的兜底）。
 * @param rc - 媒体域上下文。
 * @param options - username 列表。
 * @returns username → data URL。
 */
export declare function avatarsLocalWithArchive(rc: MediaRemoteCtx, options: {
    usernames: string[];
}): Record<string, string>;
/** 消息文件解析的模块级转发，避免媒体 Remote 对象继续膨胀。 */
export declare function messageFileDataUrl(rc: MediaRemoteCtx, options: {
    fileName: string;
    size?: number;
    createTime?: number;
    fileMd5?: string;
}): ImageDataUrlResult;
