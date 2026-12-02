/**
 * 局域网取图地址（原 `remotes/media.ts` 第 833–894 行）。
 *
 * 「访问没开 / 路径不合规 / 配置不全」三种情况都必须**静默保持原样** —— 局域网是可选
 * 加速通道，它坏了不该让图片本身显示不出来。
 *
 * @module media-lan
 */
import { getConfig } from '../config/wechat-config.ts'
import { pickLanIPv4 } from '../net/lan-ipv4.ts'
import {
  RPA_MEDIA_DEFAULT_TTL_MS,
  isSafeRpaMediaRel,
  rpaMediaTokenKey,
  rpaMediaUrl,
  signRpaMediaToken,
} from '../net/rpa-media.ts'
import type { ImageBatchItem } from './media-chat-image.ts'

/** 给已经落盘的图片补一条局域网地址。访问没开或路径不合规则保持原样。 */
export function attachLanImageUrls(decryptedDir: string, items: ImageBatchItem[]): ImageBatchItem[] {
  const sign = lanImageSigner(decryptedDir)
  if (sign === undefined) return items
  return items.map((item) => {
    if (item.localId <= 0 || typeof item.file !== 'string' || !isSafeRpaMediaRel(item.file)) return item
    const lanUrl = sign(item.file, item.localId)
    return lanUrl === '' ? item : { ...item, lanUrl }
  })
}

/** 当前配置能签局域网图片地址时返回签名函数。 */
function lanImageSigner(decryptedDir: string): ((rel: string, recordId: number) => string) | undefined {
  const cfg = getConfig(decryptedDir)
  const token = typeof cfg['api_token'] === 'string' ? cfg['api_token'] : ''
  if (cfg['api_enabled'] !== true || token === '') return undefined
  const configured = typeof cfg['rpa_media_base_url'] === 'string' ? cfg['rpa_media_base_url'].trim() : ''
  const baseUrl = configured === '' ? defaultLanBaseUrl(cfg) : normalizeHttpBase(configured)
  if (baseUrl === '') return undefined
  const key = rpaMediaTokenKey(token)
  const expiresAt = Date.now() + RPA_MEDIA_DEFAULT_TTL_MS
  return (rel, recordId) => {
    try {
      return rpaMediaUrl(baseUrl, signRpaMediaToken(key, { recordId, rel, expiresAt }))
    } catch {
      return ''
    }
  }
}

function defaultLanBaseUrl(cfg: Record<string, unknown>): string {
  const ip = pickLanIPv4()
  if (ip === '') return ''
  const rawPort = Number(cfg['api_port'])
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 5032
  return 'http://' + ip + ':' + String(port)
}

function normalizeHttpBase(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.origin
  } catch {
    return ''
  }
}

/**
 * `fileOnly` 模式的返回整形：有落盘文件就不再回传 base64（桌面端用 wechat-media:// 流式显示）。
 *
 * 没有 `file` 的情况（远端 CDN 取回、解码失败、老快照没写缓存）原样保留 `url`，
 * 调用方不需要再发一次请求；所以这是「能省则省」，不是另一个错误分支。
 * @param result - 单张/批量条目；不修改入参。
 * @returns 同形状结果；file 存在时删掉 url。
 */
export function withoutDataUrlWhenFile<T extends { file?: string; url?: string }>(result: T): T {
  if (result.file === undefined || result.file === '') return result
  const copy: T = { ...result }
  delete copy.url
  return copy
}
