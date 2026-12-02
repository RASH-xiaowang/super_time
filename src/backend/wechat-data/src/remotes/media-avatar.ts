/**
 * 头像：本机取 + 归档兜底（原 `remotes/media.ts` 第 118–171 行）。
 *
 * 好友被删/清缓存后，朋友圈仍要能靠归档头像对上号，所以「取到就归档、取不到先查归档」
 * 这一对必须在一起（分开写就会有人只搬一半）。
 *
 * @module media-avatar
 */
import { resolveAvatar, resolveAvatarsLocal } from '../query/avatar.ts'
import { readArchivedAvatar, readArchivedAvatars, saveArchivedAvatar, saveArchivedAvatars } from '../query/moments-archive.ts'
import { resolveMessageFileDataUrl } from '../query/media-file.ts'
import type { AvatarResult, ImageDataUrlResult } from '../types.ts'
import type { MediaRemoteCtx } from './media-context.ts'

/**
 * 取头像并顺手归档（2026-10-19）：好友被删/清缓存后，朋友圈仍能靠归档头像对上号。
 * 抽成独立函数是因为 `createMediaRemotes` 那一大对象已顶到函数行数棘轮，不能再长。
 * @param rc - 媒体域上下文。
 * @param options - username + 可选昵称。
 * @returns AvatarResult；本机没有时先查归档，再回原结果。
 */
export function avatarWithArchive(rc: MediaRemoteCtx, options: { username: string; nickname?: string }): AvatarResult {
  const decrypted = rc.dirs().decrypted
  const live = resolveAvatar(decrypted, options.username, rc.rawWechatBase(decrypted) || undefined, options.nickname)
  if (live.kind === 'data' && typeof live.data === 'string' && live.data !== '') {
    saveArchivedAvatar(decrypted, options.username, options.nickname ?? '', live.data)
    return live
  }
  const archived = readArchivedAvatar(decrypted, options.username)
  if (archived === null) return live
  // 归档里既可能是 data URL（head_image/temp 缓存解出来的），也可能是 https 地址
  // （contact 表只有地址、当时没本地缓存）。后者必须按 `kind:'url'` 返回，交给前端
  // 的后端图片代理去取 —— 标成 `data` 会让渲染层把 `https://…` 塞进 `<img src>`，
  // CSP 的 `img-src` 只放行本机来源，于是头像静默退成首字。
  if (archived.startsWith('data:image/')) return { kind: 'data', data: archived }
  if (/^https:\/\//i.test(archived)) return { kind: 'url', url: archived }
  return live
}

/**
 * 批量取本地头像并归档；本机没有的用归档补（好友删除后的兜底）。
 * @param rc - 媒体域上下文。
 * @param options - username 列表。
 * @returns username → data URL。
 */
export function avatarsLocalWithArchive(rc: MediaRemoteCtx, options: { usernames: string[] }): Record<string, string> {
  const decrypted = rc.dirs().decrypted
  const usernames = Array.isArray(options.usernames) ? options.usernames : []
  const local = resolveAvatarsLocal(decrypted, usernames, {
    wechatBaseDir: rc.rawWechatBase(decrypted) || undefined,
  })
  saveArchivedAvatars(decrypted, Object.entries(local).map(([username, avatar]) => ({ username, name: '', avatar })))
  const missing = usernames.filter((u) => (local[u] ?? '') === '')
  const archived = readArchivedAvatars(decrypted, missing)
  return Object.keys(archived).length > 0 ? { ...local, ...archived } : local
}

/** 消息文件解析的模块级转发，避免媒体 Remote 对象继续膨胀。 */
export function messageFileDataUrl(
  rc: MediaRemoteCtx,
  options: { fileName: string; size?: number; createTime?: number; fileMd5?: string },
): ImageDataUrlResult {
  return resolveMessageFileDataUrl(rc.rawWechatBase(rc.dirs().decrypted) || undefined, options.fileName, {
    ...(options.size !== undefined ? { size: options.size } : {}),
    ...(options.createTime !== undefined ? { createTime: options.createTime } : {}),
    ...(options.fileMd5 !== undefined ? { fileMd5: options.fileMd5 } : {}),
  })
}
