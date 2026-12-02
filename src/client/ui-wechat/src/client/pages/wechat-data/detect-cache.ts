/**
 * 本机账号检测的短时缓存。
 *
 * 设置页和账号切换页都会检测同一台机器。检测要扫磁盘，结果在几十秒内不会变，
 * 第二次打开不应该再把后端单线程占住。
 */
import type { WechatAccount } from '@deepseek-ai/dsh-wechat-data/types'

const TTL_MS = 60_000

export interface DetectCacheEntry {
  at: number
  accounts: readonly WechatAccount[]
  info: { version?: string; install_dir?: string }
  total: number
}

let cache: DetectCacheEntry | null = null

export function readDetectCache(): DetectCacheEntry | null {
  if (!cache || Date.now() - cache.at > TTL_MS) return null
  return cache
}

export function writeDetectCache(entry: Omit<DetectCacheEntry, 'at'>): void {
  cache = { ...entry, at: Date.now() }
}
