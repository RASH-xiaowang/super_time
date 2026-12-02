import { decompress } from 'fzstd'
import { DatabaseSync } from './db-open.ts'
import { buildEntityMatcher, countText, type EntityMatcher } from './word-match.ts'

/** Internal worker payload. Never send message rows or a mutable matcher across threads. */
export interface WordCloudShardJob {
  path: string
  table: string | null
  start: number
  end: number
  entityNames: readonly string[]
  cancelFlag?: SharedArrayBuffer
}

export type WordCloudShardResult =
  | { status: 'ok'; counts: Map<string, number>; scanned: number }
  | { status: 'skipped' | 'canceled' | 'overflow' }

export const MAX_SHARD_ENTITY_NAMES = 8192 // entityNamesOf emits names of at most 8 code units
const MAX_SHARD_WORDS = 65_536
const MAX_WORKER_BODY_BYTES = 128 * 1024
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function asBuffer(v: Uint8Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
}

function isZstd(raw: Buffer): boolean {
  return raw.length >= 4 && raw.subarray(0, 4).equals(ZSTD_MAGIC)
}

/** Bound fzstd's allocation before decoding, including concatenated/unknown-size frames. */
function fitsWorkerDecode(v: unknown): boolean {
  if (!(v instanceof Uint8Array)) return true
  const raw = asBuffer(v)
  if (!isZstd(raw)) return true
  // The pilot handles a single, size-declared frame. Other encodings go through
  // the existing decoder on the yielding path; they are not treated as empty.
  const flags = raw[4] ?? 0
  const sizeLength = 1 << (flags >>> 6)
  if ((flags & 0x20) === 0 || sizeLength > 4) return false
  const dictLength = flags & 3
  const sizeOffset = 5 + (dictLength === 3 ? 4 : dictLength)
  let pos = sizeOffset + sizeLength
  if (pos > raw.length || raw.readUIntLE(sizeOffset, sizeLength) + (sizeLength === 2 ? 256 : 0) > MAX_WORKER_BODY_BYTES) return false
  while (pos + 3 <= raw.length) {
    const block = raw.readUIntLE(pos, 3)
    const type = (block >>> 1) & 3
    const bytes = block >>> 3
    if (type === 3 || bytes > MAX_WORKER_BODY_BYTES) return false
    pos += 3 + (type === 1 ? 1 : bytes)
    if (block & 1) return pos + ((flags & 4) !== 0 ? 4 : 0) === raw.length
  }
  return false
}

function decodeCell(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' || typeof v === 'symbol') return String(v)
  if (!(v instanceof Uint8Array)) return ''
  const raw = asBuffer(v)
  if (isZstd(raw)) {
    try { return Buffer.from(decompress(raw)).toString('utf8') } catch { return '' }
  }
  return raw.toString('utf8')
}

function stripXml(text: string): string {
  // An unmatched tail cannot be a tag. Don't repeatedly search it for a '>'.
  const end = text.lastIndexOf('>') + 1
  const body = end > 0 ? text.slice(0, end).replace(/<[^>]*>/g, ' ') + text.slice(end) : text
  return body.replace(/\s+/g, ' ').trim()
}

export function decodeWordCloudText(v: unknown): string {
  return stripXml(decodeCell(v))
}

interface ShardScanOptions {
  yieldRows: number
  yieldChars: number
  maxWords?: number
}

type ShardScan =
  | { status: 'ok'; scanned: number }
  | { status: 'skipped' | 'overflow' }

/**
 * Stream one read-only shard, in SQLite's existing table/row order. The serial
 * caller yields to the loop at checkpoints; the worker polls its cancellation
 * flag there. `counts` preserves first-seen order for the final stable sort.
 */
export function* scanWordCloudShard(
  job: Pick<WordCloudShardJob, 'path' | 'table' | 'start' | 'end'>,
  counts: Map<string, number>,
  matcher: EntityMatcher,
  options: ShardScanOptions,
): Generator<number, ShardScan, void> {
  let db: DatabaseSync
  try { db = new DatabaseSync(job.path, { readOnly: true }) } catch { return { status: 'skipped' } }
  let scanned = 0
  let sinceYieldRows = 0
  let sinceYieldChars = 0
  try {
    // Only the small schema list is materialized; don't keep a sqlite_master
    // cursor (and its read transaction) open while walking all message tables.
    const tables = (job.table === null
      ? db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'").all()
      : db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").all(job.table)) as Array<{ name: string }>
    for (const { name } of tables) {
      try {
        // Both local_type representations of plain text count. Filter before decoding.
        const table = '"' + name.replace(/"/g, '""') + '"'
        const overLimit = `octet_length(message_content) > ${MAX_WORKER_BODY_BYTES}`
        const columns = options.maxWords === undefined ? 'local_type, message_content'
          : `local_type, CASE WHEN ${overLimit} THEN NULL ELSE message_content END AS message_content, ${overLimit} AS oversized`
        const rows = db.prepare(`SELECT ${columns} FROM ${table} WHERE create_time >= ? AND create_time < ? AND local_type IN (1, 4294967297)`).iterate(job.start, job.end) as Iterable<{ message_content: unknown; oversized?: number }>
        for (const row of rows) {
          if (options.maxWords !== undefined && (row.oversized === 1 || !fitsWorkerDecode(row.message_content))) return { status: 'overflow' }
          const text = decodeWordCloudText(row.message_content)
          if (text && !/^[0-9,]+$/.test(text.slice(0, 80))) {
            scanned += 1
            countText(text, counts, matcher)
            // Never truncate a worker map: the reducer needs the full vocabulary.
            if (options.maxWords !== undefined && counts.size > options.maxWords) return { status: 'overflow' }
          }
          sinceYieldRows += 1
          sinceYieldChars += text.length
          if (sinceYieldRows >= options.yieldRows || sinceYieldChars >= options.yieldChars) {
            sinceYieldRows = 0
            sinceYieldChars = 0
            yield scanned
          }
        }
      } catch { /* skip an unreadable table and continue with the rest of the shard */ }
    }
    return { status: 'ok', scanned }
  } catch {
    return { status: 'skipped' }
  } finally { db.close() }
}

/** Worker-only entry: no writes, raw body transfers, pruning, or top-N. */
export function executeWordCloudShard(job: WordCloudShardJob): WordCloudShardResult {
  const flag = job.cancelFlag ? new Int32Array(job.cancelFlag) : undefined
  const canceled = () => flag !== undefined && Atomics.load(flag, 0) !== 0
  if (canceled()) return { status: 'canceled' }
  if (job.entityNames.length > MAX_SHARD_ENTITY_NAMES || job.entityNames.some(name => name.length > 8)) return { status: 'overflow' }
  const counts = new Map<string, number>()
  const scan = scanWordCloudShard(job, counts, buildEntityMatcher(job.entityNames), {
    yieldRows: 2000,
    yieldChars: 1 << 17,
    maxWords: MAX_SHARD_WORDS,
  })
  try {
    for (;;) {
      const step = scan.next()
      if (canceled()) return { status: 'canceled' }
      if (step.done) return step.value.status === 'ok' ? { ...step.value, counts } : step.value
    }
  } finally { scan.return({ status: 'skipped' }) }
}
