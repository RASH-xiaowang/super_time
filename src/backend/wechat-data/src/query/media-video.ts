/**
 * WeChat video message lookup, rewritten from st_control hevc/momentVideo
 * surface. The raw video files live in the WeChat install dir (not the
 * static decrypted snapshot), so this resolves the message MD5 and any
 * decodable cover thumbnail from decoded_images; playback degrades to a
 * placeholder when no cover/file is available.
 */
import { DatabaseSync } from './db-open.ts'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { extractMd5FromPacked } from './media-image.ts'
import { cachedBySig, fileSigOf, shardCatalog } from './meta.ts'
import { messageTableName, resolveTalkerUsername } from './message-identity.ts'

/** Msg_<md5(username)> table name for a talker. */
function msgTableName(username: string): string {
  return messageTableName(username)
}

/**
 * Resolve one video message: MD5 from packed_info_data, then the cover +
 * the video body from wherever they actually live.
 *
 * 封面与实体都在**真实微信目录**里，不在解密快照中：
 *   <base>/msg/video/<YYYY-MM>/<md5>_thumb.jpg  ← 封面（明文 JPG，直接可读）
 *   <base>/msg/video/<YYYY-MM>/<md5>.mp4        ← 实体（只有本机播放/下载过才有）
 * 只查 decoded_images/<username>/<md5> 是找不到的 —— 实测本机 6771 个封面里
 * 绝大多数都不在解码缓存里，于是每个视频消息都退化成「不在本地快照」的纯文本。
 *
 * @param decryptedDir - decrypted data root.
 * @param decodedDir - decoded image cache root.
 * @param username - conversation username; empty when only an MD5 hint is available.
 * @param localId - message local id; 0 when only an MD5 hint is available.
 * @param wechatBaseDir - raw WeChat data root (…/xwechat_files/<wxid>_<hash>)，用来定位 msg/video。
 * @param md5Hint - revoked record's media md5; used only after the message locator misses.
 * @returns cover data URL (jpg) when available, plus the on-disk video path.
 */
export function resolveVideoInfo(
  decryptedDir: string,
  decodedDir: string,
  username: string,
  localId: number,
  wechatBaseDir?: string,
  md5Hint?: string,
): {
  available: boolean
  md5?: string
  coverUrl?: string
  coverPath?: string
  videoPath?: string
  error?: string
} {
  const canonical = username.trim() !== '' ? resolveTalkerUsername(decryptedDir, username) : ''
  const hasLocator = canonical !== '' && Number.isFinite(localId) && localId > 0
  const locatorMd5 = hasLocator ? normalizeMd5(resolveVideoMd5(decryptedDir, canonical, localId)) : undefined
  const md5 = locatorMd5 ?? normalizeMd5(md5Hint)
  if (!md5) {
    return {
      available: false,
      error: hasLocator ? '未找到视频 MD5' : '缺少视频 MD5 或消息定位信息',
    }
  }
  const found = findVideoArtifacts(wechatBaseDir, md5)
  // 1. 全局解码缓存（与图片同源：批量解密产物，md5 独占、与用户名无关）
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const p = join(decodedDir, md5 + '.' + ext)
    if (!existsSync(p)) continue
    try { return { available: true, md5, coverUrl: toJpegDataUrl(readFileSync(p), ext), coverPath: p, ...(found.video ? { videoPath: found.video } : {}) } } catch { /* 继续往下找 */ }
  }
  // 2. 会话内的解码缓存（旧产物路径）
  const userDir = canonical !== '' ? join(decodedDir, canonical) : ''
  if (userDir !== '' && existsSync(userDir)) {
    for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
      const p = join(userDir, md5 + '.' + ext)
      if (!existsSync(p)) continue
      try { return { available: true, md5, coverUrl: toJpegDataUrl(readFileSync(p), ext), coverPath: p, ...(found.video ? { videoPath: found.video } : {}) } } catch { /* 继续往下找 */ }
    }
    if (existsSync(join(userDir, md5 + '.hevc'))) {
      if (found.video) return { available: false, md5, videoPath: found.video, error: 'hevc-unsupported' }
      return { available: false, md5, error: 'hevc-unsupported' }
    }
  }
  // 3. 真实微信目录的封面（最强来源）
  if (found.thumb) {
    try {
      return { available: true, md5, coverUrl: toJpegDataUrl(readFileSync(found.thumb), 'jpg'), coverPath: found.thumb, ...(found.video ? { videoPath: found.video } : {}) }
    } catch { /* 落到兜底 */ }
  }
  // 4. 没有封面但有实体：仍把路径交出去，界面可以交给系统播放器
  if (found.video) return { available: false, md5, videoPath: found.video, error: '封面不在本地' }
  return { available: false, md5, error: '封面与视频文件都不在本地，在微信里打开一次后会缓存' }
}

/** Normalize a caller-provided MD5; reject anything that is not a 32-char hex digest. */
function normalizeMd5(value: string | null | undefined): string | undefined {
  const md5 = String(value ?? '').trim().toLowerCase()
  return /^[a-f0-9]{32}$/.test(md5) ? md5 : undefined
}

/**
 * Message MD5 for one video message.
 *
 * The shard catalog already records which `Msg_<hash>` tables each database
 * owns. Use that index instead of opening every shard just to discover that
 * most of them do not contain the conversation at all.
 */
function resolveVideoMd5(decryptedDir: string, username: string, localId: number): string | null {
  const canonical = resolveTalkerUsername(decryptedDir, username)
  if (!canonical) return null
  const table = msgTableName(canonical)
  const candidates = shardCatalog(decryptedDir).filter(shard => shard.tables.has(table))
  if (candidates.length === 0) return null
  const sig = candidates.map(shard => shard.file + ':' + fileSigOf(shard.file)).join('|')
  const key = 'video-md5:' + decryptedDir + ':' + canonical + ':' + String(localId)
  return cachedBySig(key, sig, () => {
    for (const shard of candidates) {
      const cols = shard.tables.get(table)?.cols
      if (!cols) continue
      const packed = [...cols].find(c => c.toLowerCase().includes('packed'))
      if (!packed) continue
      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(shard.file, { readOnly: true })
        const row = db.prepare('SELECT "' + packed + '" AS p FROM "' + table + '" WHERE local_id = ? AND (local_type = 43 OR local_type % 4294967296 = 43) LIMIT 1').get(localId) as { p?: unknown } | undefined
        const md5 = row ? extractMd5FromPacked(row.p) : null
        if (md5) return normalizeMd5(md5) ?? null
      } catch {
        // A shard can disappear between catalog construction and the query.
      } finally {
        try { db?.close() } catch { /* ignore */ }
      }
    }
    return null
  })
}

/** Directory entries keyed by the directory signature, so newly added media is visible. */
function cachedDirectoryEntries(dir: string): Set<string> {
  return cachedBySig('directory-index:' + dir, fileSigOf(dir), () => {
    try {
      return new Set(readdirSync(dir))
    } catch {
      return new Set<string>()
    }
  })
}

const VIDEO_CONTAINER_EXTS = ['mp4', 'mov', 'm4v'] as const

type VideoArtifacts = { thumb?: string; video?: string }

function videoMonths(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
}

function videoArtifactPath(dir: string, name: string, entries?: ReadonlySet<string>): string | undefined {
  if (entries && !entries.has(name)) return undefined
  const path = join(dir, name)
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ? path : undefined
  } catch {
    return undefined
  }
}

function scanVideoMonths(root: string, months: readonly string[], md5: string, indexed: boolean, found: VideoArtifacts): void {
  for (const month of months) {
    const dir = join(root, month)
    const entries = indexed ? cachedDirectoryEntries(dir) : undefined
    const thumb = found.thumb ?? videoArtifactPath(dir, md5 + '_thumb.jpg', entries)
    if (thumb) found.thumb = thumb
    if (!found.video) {
      for (const ext of VIDEO_CONTAINER_EXTS) {
        const video = videoArtifactPath(dir, md5 + '.' + ext, entries)
        if (video) { found.video = video; break }
      }
    }
    if (found.thumb && found.video) break
  }
}

/**
 * Cache hits avoid enumerating files, but NTFS can leave directory signatures
 * unchanged after creation/removal. Confirm hits, and for either missing part
 * probe only the expected names in the current month list (no full file scan).
 */
function findVideoArtifacts(baseDir: string | undefined, md5: string): VideoArtifacts {
  if (!baseDir) return {}
  const root = join(baseDir, 'msg', 'video')
  if (!existsSync(root)) return {}
  const months = cachedBySig('video-months:' + root, fileSigOf(root), () => videoMonths(root))
  const found: VideoArtifacts = {}
  scanVideoMonths(root, months, md5, true, found)
  if (!found.thumb || !found.video) scanVideoMonths(root, videoMonths(root), md5, false, found)
  return found
}

/** JPEG/PNG bytes → data URL. */
function toJpegDataUrl(bytes: Buffer, ext: string): string {
  const mime = ext === 'jpg' ? 'jpeg' : ext
  return 'data:image/' + mime + ';base64,' + Buffer.from(bytes).toString('base64')
}
