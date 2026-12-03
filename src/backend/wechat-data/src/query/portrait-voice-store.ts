/**
 * 人物风格的本机存档。
 *
 * 按好友落在数据根旁边的 `portrait-voice/`。下次打开直接读文件。
 * 只有用户点「重新生成」才覆盖。失败或没写全的结果不写入。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../config/atomic-json.ts'
import type { PortraitVoiceResult } from '../types.ts'
import { missingVoiceSections } from './portrait-voice.ts'

interface StoredPortraitVoice {
  version: number
  username: string
  savedAt: number
  text: string
  messages: number
  moments: number
}

const STORE_VERSION = 1
const indexed = new Set<string>()
const memory = new Map<string, Map<string, PortraitVoiceResult>>()

function memoryOf(decryptedDir: string): Map<string, PortraitVoiceResult> {
  let bucket = memory.get(decryptedDir)
  if (bucket === undefined) {
    bucket = new Map()
    memory.set(decryptedDir, bucket)
  }
  return bucket
}

/** 存档目录：解密库的兄弟目录，换数据根时跟账号走。 */
export function portraitVoiceDir(decryptedDir: string): string {
  return join(dirname(decryptedDir), 'portrait-voice')
}

function fileOf(decryptedDir: string, username: string): string {
  const name = createHash('sha256').update(username, 'utf8').digest('hex').slice(0, 32)
  return join(portraitVoiceDir(decryptedDir), `${name}.json`)
}

function asStored(value: unknown, username: string): StoredPortraitVoice | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Partial<StoredPortraitVoice>
  if (row.username !== username) return undefined
  if (typeof row.text !== 'string' || row.text.trim() === '') return undefined
  if (!Number.isFinite(row.savedAt) || !Number.isFinite(row.messages) || !Number.isFinite(row.moments)) return undefined
  return {
    version: Number.isFinite(row.version) ? Math.floor(Number(row.version)) : 0,
    username,
    savedAt: Math.floor(Number(row.savedAt)),
    text: row.text.trim(),
    messages: Math.max(0, Math.floor(Number(row.messages))),
    moments: Math.max(0, Math.floor(Number(row.moments))),
  }
}

function resultOf(stored: StoredPortraitVoice): PortraitVoiceResult {
  return {
    ok: true,
    text: stored.text,
    messages: stored.messages,
    moments: stored.moments,
    savedAt: stored.savedAt,
    cached: true,
  }
}

function ensureIndex(decryptedDir: string): Map<string, PortraitVoiceResult> {
  const bucket = memoryOf(decryptedDir)
  if (indexed.has(decryptedDir)) return bucket
  indexed.add(decryptedDir)
  const dir = portraitVoiceDir(decryptedDir)
  if (!existsSync(dir)) return bucket
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return bucket }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { username?: unknown }
      const username = typeof parsed.username === 'string' ? parsed.username : ''
      const stored = asStored(parsed, username)
      if (stored === undefined) continue
      bucket.set(username, resultOf(stored))
    } catch { /* 一份坏档跳过 */ }
  }
  return bucket
}

/** 读取已保存的人物风格。没有存档时返回 undefined，不在这里生成。 */
export function readPortraitVoice(decryptedDir: string, username: string): PortraitVoiceResult | undefined {
  const talker = username.trim()
  if (talker === '' || decryptedDir.trim() === '') return undefined
  const bucket = ensureIndex(decryptedDir)
  const hit = bucket.get(talker)
  if (hit !== undefined) return hit
  const path = fileOf(decryptedDir, talker)
  if (!existsSync(path)) return undefined
  try {
    const stored = asStored(JSON.parse(readFileSync(path, 'utf8')) as unknown, talker)
    if (stored === undefined) return undefined
    const result = resultOf(stored)
    bucket.set(talker, result)
    return result
  } catch {
    return undefined
  }
}

/**
 * 把一次写全的人物风格写到硬盘。
 * @returns 写入时间（Unix 秒）。写失败或正文缺段时 undefined。
 */
export function savePortraitVoice(
  decryptedDir: string,
  username: string,
  result: PortraitVoiceResult,
): number | undefined {
  const talker = username.trim()
  if (talker === '' || decryptedDir.trim() === '' || result.ok !== true) return undefined
  if (missingVoiceSections(result.text).length > 0) return undefined
  const savedAt = Math.floor(Date.now() / 1000)
  const stored: StoredPortraitVoice = {
    version: STORE_VERSION,
    username: talker,
    savedAt,
    text: result.text.trim(),
    messages: result.messages,
    moments: result.moments,
  }
  try {
    const path = fileOf(decryptedDir, talker)
    mkdirSync(dirname(path), { recursive: true })
    writeFileAtomic(path, JSON.stringify(stored))
    memoryOf(decryptedDir).set(talker, {
      ok: true,
      text: stored.text,
      messages: stored.messages,
      moments: stored.moments,
      savedAt,
      cached: true,
    })
    return savedAt
  } catch {
    return undefined
  }
}
