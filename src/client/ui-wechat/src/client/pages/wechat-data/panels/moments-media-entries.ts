/**
 * 已解析图片的落表规则（原 `moments-media.ts` 的第 741–742、762–805 行）。
 *
 * 「原图不许被迟到的缩略图降级」这条约定只在这里实现一次：网格与灯箱并发回包时，
 * 谁先到谁后到都会经过 {@link mergeSnsImageEntries}。
 *
 * @module moments-media-entries
 */
import { SNS_IMG_CACHE_MAX } from './moments-support.tsx'
import type { SnsImageEntries, SnsImageEntry } from './moments-media-types.ts'
import { readSnsQuality, snsQualitySatisfies } from './moments-media-spec.ts'

/** Conservative UTF-16 URL residency estimate, not decoded/GPU memory. One oversized newest image may stand alone. */
export const SNS_RESIDENT_ESTIMATED_BYTES = 64 * 1024 * 1024

export function mergeSnsImageEntries(current: SnsImageEntries, incoming: SnsImageEntries, pinned: ReadonlySet<string> = new Set()): SnsImageEntries {
  let next = current
  let changed = false
  for (const [key, entry] of Object.entries(incoming)) {
    const previous = next[key]
    // 原图不能被迟到的缩略图降级；这是网格与灯箱并发回包时最容易出现的覆盖。
    if (previous?.original === true && !entry.original) continue
    // Reject weaker/incomparable or unlabelled arrivals; validated requirements may replace unknown provenance.
    if (previous?.original === true && entry.original) {
      if (!readSnsQuality(entry.quality)) continue
      if (readSnsQuality(previous.quality) && !snsQualitySatisfies(entry.quality, previous.quality)) continue
    }
    if (previous?.url === entry.url && previous.original === entry.original && previous.quality === entry.quality) continue
    if (!changed) {
      next = { ...current }
      changed = true
    }
    delete next[key]
    next[key] = entry
  }
  if (!changed) return current
  const entries = Object.entries(next)
  let bytes = entries.reduce((sum, [, entry]) => sum + entry.url.length * 2, 0)
  const newest = entries[entries.length - 1]?.[0]
  // Prefer to evict offscreen items, but keep a hard aggregate budget except for one oversized image.
  const victims = [...entries.filter(([key]) => !pinned.has(key)), ...entries.filter(([key]) => pinned.has(key))]
  for (const [key, entry] of victims) {
    if ((bytes <= SNS_RESIDENT_ESTIMATED_BYTES && Object.keys(next).length <= SNS_IMG_CACHE_MAX) || Object.keys(next).length <= 1) break
    if (key === newest) continue
    delete next[key]
    bytes -= entry.url.length * 2
  }
  return next
}

export function imageUrlsOf(entries: SnsImageEntries): Record<string, string> {
  return Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, entry.url]))
}

export function originalKeysOf(entries: SnsImageEntries): ReadonlySet<string> {
  return new Set(Object.entries(entries)
    .filter(([, entry]) => entry.original)
    .map(([key]) => key))
}
