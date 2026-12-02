/**
 * 找正在运行的微信进程，并在安装目录里定位 Weixin.dll 的内部密钥。
 * 这两步只读进程列表和文件，不写密钥库。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { extractXorKeysFromDll } from './dll-key-scan.ts'

/** WeChat main executable names. */
const WECHAT_EXECUTABLE_NAMES = ['weixin.exe', 'wechat.exe']

/** Default WeChat install paths to probe for Weixin.dll. */
function defaultWeixinDllCandidates(): string[] {
  const out = [
    'C:/Program Files/Tencent/Weixin/Weixin.dll',
    'C:/Program Files (x86)/Tencent/Weixin/Weixin.dll',
  ]
  const userProfile = process.env.USERPROFILE
  if (userProfile) out.push(join(userProfile, 'AppData', 'Roaming', 'Tencent', 'Weixin', 'Weixin.dll'))
  return out
}

/**
 * Find the running WeChat main-process pid via tasklist.
 * @returns the first matching pid, or null.
 */
export function findWechatPid(): number | null {
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
    for (const line of out.split(/\r?\n/)) {
      const match = /^"([^"]+)"\s*,\s*"(\d+)"/.exec(line.trim())
      if (!match) continue
      const name = (match[1] ?? '').toLowerCase()
      if (WECHAT_EXECUTABLE_NAMES.includes(name)) return parseInt(match[2] ?? '', 10)
    }
    return null
  } catch {
    return null
  }
}

/**
 * Scan Weixin.dll for the internal DB key used to unmask V4 candidates.
 * @param wechatInstallDir - optional explicit install dir (may be the version
 * folder or its parent; version subdirectories are probed too).
 * @returns the first 32-byte internal key, or null.
 */
export function scanDllInternalKey(wechatInstallDir?: string): Buffer | null {
  const candidates: string[] = []
  if (wechatInstallDir) {
    candidates.push(join(wechatInstallDir, 'Weixin.dll'))
    try {
      for (const entry of readdirSync(wechatInstallDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\d+\.\d+\.\d+/.test(entry.name)) {
          candidates.push(join(wechatInstallDir, entry.name, 'Weixin.dll'))
        }
      }
    } catch { /* unreadable install dir, keep the base candidate */ }
  }
  const base = process.env.DSH_WECHAT_BASE_DIR
  if (base) candidates.push(join(base, 'Weixin.dll'))
  candidates.push(...defaultWeixinDllCandidates())
  for (const p of candidates) {
    if (!existsSync(p)) continue
    try {
      const hits = extractXorKeysFromDll(p)
      const first = hits[0]
      if (first?.keyHex) return Buffer.from(first.keyHex, 'hex')
    } catch {
      // try the next candidate path
    }
  }
  return null
}
