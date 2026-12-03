/**
 * Real-time sync from WeChat's raw encrypted DBs into the decrypted snapshot.
 *
 * Mirrors st_control's monitor/db_cache pipeline: the decrypted copy is a
 * snapshot that only moves when something re-decrypts the raw SQLCipher
 * database, so a chat panel polling the snapshot never sees new messages by
 * itself. This module watches the raw message shards (mtime signature, like
 * st_control's msg_dbs_sig), and on change re-decrypts the shard (full main
 * DB + WAL frame patch) into the decrypted tree atomically.
 *
 * SQLCipher 4 layout (per 4096-byte page):
 *   page 1: [16B salt][4000B encrypted][16B IV][64B HMAC]
 *   other : [4016B encrypted][16B IV][64B HMAC]
 * Key derivation (wx_key_v4.1): PBKDF2-HMAC-SHA512(rawKey, salt, 256000).
 */
import {
  existsSync, readFileSync,
  readdirSync, statSync,
} from 'node:fs'
import { mkdir, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getConfig } from './config.ts'
import { IV_SZ, PAGE_SZ, RESERVE_SZ, SALT_SZ, SQLITE_HDR, decryptPage, deriveEncKey, readPrefix, reserveByteOf } from './sqlcipher-page.ts'
import { decryptWalPatch, walFrameState, walFramesPatchable, WAL_HEADER_SZ } from './sqlcipher-wal.ts'
export { decryptWalPatch, walFramesPatchable } from './sqlcipher-wal.ts'
import { decryptTailAppend, schemaIntact, tailAppendPlan, tailQuickCheckOk } from './sync-tail-patch.ts'
import { DIFF_MAX_CHANGED_RATIO, diffPageIndexes, pageHashesOf, pageHashesRange, patchChangedPages } from './sync-page-diff.ts'
import { cleanStaleSnapshotLeftovers, clearSupersededWal, discardSupersededWal, restoreSupersededWal, stageCopyRetry, stageOpenRetry } from './snapshot-sidecars.ts'
import { reconcileSnapshotWal } from './snapshot-reconcile.ts'
import { withPublishFence, withPublishLock } from './snapshot-publish-lock.ts'
import { assertPublishable } from './snapshot-verify.ts'
import {
  SYNC_FALLBACK_FAST_MS,
  SYNC_INTERVAL_MS,
  failingTargets,
  noteSyncFailure,
  noteSyncSuccess,
  syncFailureBackoffActive,
  takeSyncSuccesses,
} from './sync-pacing.ts'
import { flushSyncSourceState, loadSyncSourceState, noteSyncSourceState } from './sync-state.ts'
import { contactSig, plainDbSig, sessionSig, shardSig, sigKeyOf, type ShardSig } from './sync-signatures.ts'
import { startSyncWatch } from './sync-watch.ts'
import { createSyncTrigger } from './sync-trigger.ts'
import { DIFF_RETRY_AFTER_MS, notePageDiffRejected, notePageDiffSuccess, pageDiffSuppressed } from './sync-diff-adaptive.ts'
import { fullDecryptFile } from './sync-decrypt.ts'
import { pageHashCache } from './sync-page-hash-cache.ts'

export { fullDecryptFile }

const FULL_DECRYPT_COOLDOWN_MS = 6_000

/** Cached raw-dir entries; refreshed when the directory signature changes.
 *
 * P1-1：这里原先 `catch { return [] }` —— 目录读不动（被占用 / 权限 / 网络盘断了 / 它是
 * 个文件）与「目录真的是空的」压成同一个值。后果不是少几行日志：`syncChangedShards`
 * 拿到空列表就是「所有分片都没变」，于是**实时同步静默停摆**，界面上的表现是
 * 「新消息永远不出现」，而原因完全查不到（第 47 轮那条「读失败不许当没有数据」的同族）。
 */
export interface DirListing { files: string[]; error?: string }
const dirEntryCache = new Map<string, { sig: string; files: string[] }>()
function cachedDirEntries(dir: string): DirListing {
  try {
    const st = statSync(dir)
    const sig = `${st.mtimeMs}:${st.size}`
    const hit = dirEntryCache.get(dir)
    if (hit && hit.sig === sig) return { files: hit.files }
    const files = readdirSync(dir)
    dirEntryCache.set(dir, { sig, files })
    return { files }
  } catch (e) {
    return { files: [], error: `目录不可读 ${dir}：${e instanceof Error ? e.message : String(e)}` }
  }
}




/**
 * 「这页解对了没有」的判据 —— 只看 SQLite 页 1 头部里**不能被合成**的字段。
 *
 * 为什么必须有：`decryptPage` 给页 1 无条件贴上 `SQLite format 3\0`（磁盘上那 16 字节是
 * salt，明文里本来就该有魔数），所以**魔数不构成证据** —— 旧实现拿前 15 字节比对魔数，
 * 密钥错也永远为真，于是「解密结果无效」这道闸门（本文件 9 处 + 全量解密 1 处）形同虚设：
 * 错密钥会把一坨乱码发布成快照，面板读到的是「库打不开/查无数据」，而日志一片绿。
 * 真正的证据是加密区里的头部字段：偏移 16-17 的页大小必须是 `[512, 65536]` 内的 2 的幂
 * （`65536` 编码成 1），随机明文撞上它的概率约 16/65536 ≈ 0.02%。
 *
 * 为什么还要再看 18/19/21/22/23：**0.02% 不是抽象风险** —— 全量解密一次要判几百个库，
 * 每轮同步都在判，跑得够久就一定撞得上一次，而撞上的表现是「一个错密钥的乱码库被发布成
 * 快照」（正是这条判据要防的事）。SQLite 规范写死这三个字段：读/写格式只能是 1 或 2，
 * 三个 payload fraction 必须是 64/32/32。加上它们，随机撞过的概率降到约 10⁻¹²。
 * 刻意**不**校验偏移 20 的 reserved（微信那类库这里是 80，不是 0）与偏移 40 的 encoding
 * （要为此多读文件头，收益一样、风险更大）。
 * @param head - 解密产物的前若干字节（至少 24 个）。
 * @returns 是否像一个真库。
 */
export function plausibleSqliteHeader(head: Buffer): boolean {
  if (head.length < 24) return false
  if (!head.subarray(0, 15).equals(SQLITE_HDR.subarray(0, 15))) return false
  const pageSize = head.readUInt16BE(16)
  const sizeOk = pageSize === 1 || (pageSize >= 512 && pageSize <= 65536 && (pageSize & (pageSize - 1)) === 0)
  if (!sizeOk) return false
  // 读/写格式：SQLite 只认 1（回滚日志）与 2（WAL / 增量 vacuum）。
  if (head[18] !== 1 && head[18] !== 2) return false
  if (head[19] !== 1 && head[19] !== 2) return false
  // 三个 payload fraction 是规范里写死的常数（任何真库都是 64/32/32）。
  return head[21] === 64 && head[22] === 32 && head[23] === 32
}

/**
 * True when the target exists and its data (not mtime) is usable.
 * 导出是为了让「全量解密」与「实时同步」共用同一个判据（两处各写一份就等于没写）。
 */
export function looksDecrypted(dbPath: string): boolean {
  try {
    return plausibleSqliteHeader(readPrefix(dbPath, 24))
  } catch { return false }
}

/**
 * Atomically replace target with a fully-decrypted temp file (async retries).
 *
 * 两件必须同时成立的事：
 *   ① **不要**先 `unlink(target)`（旧实现如此）：那会在「删掉」与「改名」之间留出一个
 *      「目标不存在」的窗口，并发只读查询正好落在里面就是 ENOENT。
 *      Windows 实测：rename 覆盖一个**已存在但未被打开**的文件是允许的
 *      （MOVEFILE_REPLACE_EXISTING），所以正常路径下不需要删除；而目标被 SQLite 句柄
 *      打开时两种做法都会失败（rename → EPERM，unlink → EBUSY），真正让同步成功的是
 *      这里的重试等待。
 *   ② **换代必须连上一代的 `-wal` 一起换掉**（`query/snapshot-sidecars.ts` 的模块头有真机
 *      实测）：留着它，新主文件会被旧 WAL 的页盖住 ⇒ `database disk image is malformed`，
 *      而修它的正确动作只在本地（清旁文件）。所以清不掉时**不发布** —— 这一轮不更新，
 *      好过发一份读不了的快照出去。（「清不掉」这一支单独没有单测钉得住：Windows 上主文件
 *      与 `-wal` 由**同一个** SQLite 连接持有，造不出「WAL 不可删、主文件仍可 rename」的
 *      状态 —— 理由写在 `scripts/mutations-registry.batch3i.mjs` 的头注里。）
 *
 * 导出仅为让回归用例直接验证「替换期间目标始终存在」与「换代不留旧 WAL」。
 * @param temp - 已解密好的临时文件。
 * @param target - 目标快照文件。
 */
export async function atomicReplace(temp: string, target: string): Promise<void> {
  // 2026-11-16：发布按目标串行（同步 tick 与修复 RPC 同进程并发写同一快照时，
  // 旧一代不许压在新一代之上）。只锁「发布」这一段，不锁解密，也不锁微信源库。
  await withPublishLock(target, () => withPublishFence(target, () => replaceUnderLock(temp, target)))
}

/** 真正的发布动作；只由 {@link atomicReplace} 在发布锁内调用。 */
async function replaceUnderLock(temp: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  let lastErr: unknown = null
  for (let i = 0; i < 8; i += 1) {
    if (await discardSupersededWal(target)) {
      lastErr = new Error(`快照换代被上一代残留的 -wal 挡住（读者正持有 ${target}-wal）`)
    } else {
      try {
        await rename(temp, target)
        // 换代成功：隔离出来的上一代 WAL 已经没有任何用途，清掉（失败的 unlink 不致命，
        // 启动对账会把残留当作 quarantine 处理）。
        await clearSupersededWal(target)
        return
      } catch (e) {
        lastErr = e
      }
    }
    // The snapshot may be briefly held open by a concurrent query; a short
    // asynchronous pause lets the reader close before retrying.
    await new Promise<void>((resolve) => { setTimeout(resolve, 120) })
  }
  // 2026-11-16：换代最终失败时把旧 WAL 放回去。旧实现先 `unlink` 再 rename，rename 失败
  // ⇒ 旧主文件失去它的 WAL（已提交的页只剩 WAL 里那一份）⇒ 下一次读出 malformed。
  await restoreSupersededWal(target)
  throw lastErr instanceof Error ? lastErr : new Error('atomicReplace failed')
}

/** all_keys.json read cache (mtime+size fingerprint; rewritten files re-read). */
const allKeysCache = new Map<string, { sig: string; raw: Record<string, unknown> | null }>()

/** Per-shard last full re-decrypt time, keyed by shard/label (bounded). */
const lastFullAt = new Map<string, number>()

/** True once when a full re-decrypt for `key` is allowed by the cooldown. */
function fullDecryptDue(key: string): boolean {
  const last = lastFullAt.get(key) ?? 0
  if (Date.now() - last < FULL_DECRYPT_COOLDOWN_MS) return false
  lastFullAt.set(key, Date.now())
  return true
}

/**
 * 失败退避 + 日志节流见 `./sync-pacing.ts`，源库签名见 `./sync-signatures.ts`
 * （两者都因本文件贴着单文件 1000 行硬上限而外提）。这里只留
 * `forgetFullDecryptCooldown`：测试要能把「退避」与「6 秒 full-decrypt 冷却」分开证伪。
 */

/**
 * 只清空 full-decrypt 冷却（测试用）。
 *
 * 为什么要与上面的退避分开：`syncPlainDatabase` 这类路径上"没有重试"可能来自**两个**原因
 * （退避，或 6 秒的 full-decrypt 冷却）。测试要能**分别**把这两个原因钉住 ——
 * 只清冷却、保留退避，若仍然没有重试，那就是退避在起作用（见
 * `tests/sync-failure-backoff.spec.ts` 的集成用例）。
 */
export function forgetFullDecryptCooldown(): void {
  lastFullAt.clear()
}

function readAllKeysCached(decryptedDir: string): Record<string, unknown> | null {
  const keysPath = join(decryptedDir, '..', 'all_keys.json')
  let sig = ''
  try {
    const st = statSync(keysPath)
    sig = `${st.mtimeMs}:${st.size}`
  } catch { return null }
  const hit = allKeysCache.get(keysPath)
  if (hit && hit.sig === sig) return hit.raw
  let raw: Record<string, unknown> | null = null
  try {
    raw = JSON.parse(readFileSync(keysPath, 'utf8')) as Record<string, unknown>
  } catch { /* malformed: treat as absent */ }
  allKeysCache.set(keysPath, { sig, raw })
  return raw
}

/**
 * 64-hex raw key for a shard (all_keys.json per-file first, then config).
 * @param decryptedDir - decrypted data root (all_keys.json sits beside it).
 * @param relKey - per-file key entry (e.g. 'message/message_0.db').
 * @param fallbackHex - config `db_enc_key` used when no per-file entry fits.
 * @returns the 64-hex key string to use.
 */
export function resolveShardKey(decryptedDir: string, relKey: string, fallbackHex: string): string {
  const raw = readAllKeysCached(decryptedDir)
  if (raw !== null) {
    // DSH's own generateKeysFile writes `key`; st_control's all_keys.json
    // writes `enc_key`. Accept either so both layouts resolve per-file keys.
    const entry = raw[relKey] as { key?: unknown; enc_key?: unknown } | undefined
    const candidate = typeof entry?.key === 'string' ? entry.key : typeof entry?.enc_key === 'string' ? entry.enc_key : null
    if (candidate && /^[0-9a-fA-F]{64}$/.test(candidate)) return candidate
  }
  return fallbackHex
}

/** Per-file derived AES key cache: PBKDF2 is ~70ms, so sync ticks re-derive
 * only when the raw file's salt or the raw key actually changes. Bounded FIFO. */
const derivedKeyCache = new Map<string, Buffer>()

/**
 * Derive (and cache) the per-database AES-256 key.
 * @param decryptedDir - decrypted data root (cache namespace part).
 * @param relKey - per-file key entry (cache namespace part).
 * @param rawDbFile - encrypted source file (its first 16 bytes are the salt).
 * @param rawKeyHex - 64-hex raw key.
 * @param keyFormat - SQLCipher key format (`wx_key_v4.1` PBKDF2, else raw).
 * @returns the derived 32-byte key.
 */
export function deriveEncKeyCached(
  decryptedDir: string, relKey: string, rawDbFile: string, rawKeyHex: string, keyFormat: string,
): Buffer {
  const salt = readPrefix(rawDbFile, SALT_SZ)
  const saltHex = salt.toString('hex')
  const cacheKey = `${decryptedDir}|${relKey}|${saltHex}|${rawKeyHex}|${keyFormat}`
  const hit = derivedKeyCache.get(cacheKey)
  if (hit !== undefined) return hit
  const encKey = deriveEncKey(Buffer.from(rawKeyHex, 'hex'), salt, keyFormat)
  if (derivedKeyCache.size >= 128) {
    const first = derivedKeyCache.keys().next()
    if (!first.done) derivedKeyCache.delete(first.value)
  }
  derivedKeyCache.set(cacheKey, encKey)
  return encKey
}

/** Resolve the raw key and derive the AES key for one database file. */
function shardEncKey(
  decryptedDir: string, relKey: string, rawDbFile: string, rawKeyHex: string, keyFormat: string,
): Buffer {
  const keyHex = resolveShardKey(decryptedDir, relKey, rawKeyHex)
  return deriveEncKeyCached(decryptedDir, relKey, rawDbFile, keyHex, keyFormat)
}

/** Copy a raw WAL into staging when it has frames; otherwise drop stale staging. */
async function stageWal(rawWal: string, stagingWal: string): Promise<void> {
  if (existsSync(rawWal) && statSync(rawWal).size > WAL_HEADER_SZ) await stageCopyRetry(rawWal, stagingWal)
  else if (existsSync(stagingWal)) await unlink(stagingWal).catch(() => { /* stale staging is best-effort */ })
}

/**
 * Sync one message shard from the raw tree into the decrypted snapshot.
 * - mode 'full': re-decrypt the main DB (first sync or the main file changed)
 *   then WAL-patch the result; atomically replaces the snapshot.
 * - mode 'wal': the main snapshot is current and only the WAL grew — patch the
 *   changed frames into a staging copy of the snapshot (st_control's
 *   write-only-page model) and atomically replace.
 * - tail 参数（2026-10-13）：主库变大且满足尾部增量条件时，只解**新增页**追加到
 *   快照末尾（+ WAL 帧补丁），quick_check 通过即发布；任何一步不成立都**退回整库重解**
 *   —— 尾部路径是时延优化，不是新的正确性来源。
 * @param rawMsgDir - raw message dir (encrypted).
 * @param decMsgDir - decrypted message dir.
 * @param file - shard file name (e.g. message_0.db).
 * @param rawKeyHex - fallback 64-hex raw key.
 * @param keyFormat - key format (wx_key_v4.1).
 * @param mode - full or wal-incremental.
 * @param tail - 尾部增量计划（由调用方按新旧签名算出；mode='full' 时生效）。
 * @param diffIndexes - 页级差分的差异页下标（原地重写的检查点用；与 tail 互斥）。
 * @returns page counts for reporting, or `deferred` if a WAL-only update must be retried.
 */
export async function syncMessageShard(
  rawMsgDir: string, decMsgDir: string, file: string,
  rawKeyHex: string, keyFormat: string, mode: 'full' | 'wal' = 'full',
  tail?: { offset: number; pages: number },
  diffIndexes?: readonly number[],
): Promise<{ fullPages: number; walPages: number; via: 'wal' | 'full' | 'tail' | 'diff'; rejected?: 'wal' | 'tail' | 'page-diff'; rejectReason?: string; deferred?: true }> {
  const relKey = 'message/' + file
  const rawDb = join(rawMsgDir, file)
  const rawWal = join(rawMsgDir, file + '-wal')
  const target = join(decMsgDir, file)
  await mkdir(decMsgDir, { recursive: true })
  const encKey = shardEncKey(decMsgDir, relKey, rawDb, rawKeyHex, keyFormat)

  const stagingDb = target + '.stage_src'
  const stagingWal = target + '.stage_wal'
  const temp = target + '.decrypt_tmp'
  let rejected: 'wal' | 'tail' | 'page-diff' | undefined; let rejectReason = ''

  if (mode === 'wal') {
    const walState = await walFrameState(rawWal)
    if (walState === 'empty') return { fullPages: 0, walPages: 0, via: 'wal' }
    if (walState === 'deferred') {
      console.warn('[wechat-sync]', file, 'wal salt epoch mismatch or incomplete frames, keeping snapshot')
      return { fullPages: 0, walPages: 0, via: 'wal', deferred: true }
    }
    // Snapshot stays; patch only the WAL's changed frames into a staging copy.
    await stageCopyRetry(target, stagingDb)
    await stageWal(rawWal, stagingWal)
    try {
      const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, stagingDb, encKey) : 0
      if (!looksDecrypted(stagingDb)) throw new Error('wal patch invalid for ' + file)
      // 2026-10-18：补丁后必须还能被 SQLite 正常加载。历史快照里被读路径写入的
      // `dsh_sort_*` 索引页不在原始主库的页表里，WAL 帧一拷就会把它们覆盖成
      // invalid rootpage（实测把 message_0.db 写成 malformed）。坏就当场退回整库重解，
      // 绝不发布一块坏快照让界面读到 schema 错误。
      if (!schemaIntact(stagingDb)) throw new Error('wal patch broke schema for ' + file)
      // No patchable frames despite a matching salt epoch: the snapshot is
      // already current. A full re-decrypt would not recover these WAL-only
      // frames either, so defer to the next main-DB rewrite instead of
      // re-decrypting the whole snapshot on every WAL touch.
      await atomicReplace(stagingDb, target)
      return { fullPages: 0, walPages, via: 'wal' }
    } catch (e) {
      rejected = 'wal'
      rejectReason = e instanceof Error ? e.message : String(e)
      console.warn('[wechat-sync]', file, 'wal patch rejected, falling back to full decrypt:', rejectReason)
    } finally {
      for (const f of [stagingWal, temp]) {
        try { await unlink(f) } catch { /* ignore */ }
      }
    }
  }

  // Full mode with an incremental plan (tail append or page diff): patch, quick_check
  // 校验，任何一步失败都落到下面的整库重解（宁可慢，不可错）。
  if (tail !== undefined || diffIndexes !== undefined) {
    const kind = tail !== undefined ? 'tail' : 'page-diff'
    await stageCopyRetry(target, stagingDb)
    await stageWal(rawWal, stagingWal)
    let patchedPages = 0
    let patchedWalPages = 0
    try {
      const pages = tail !== undefined
        ? await decryptTailAppend(rawDb, stagingDb, tail.offset, tail.pages, encKey)
        : await patchChangedPages(rawDb, stagingDb, diffIndexes!, encKey)
      const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, stagingDb, encKey) : 0
      patchedPages = pages
      patchedWalPages = walPages
      if (!looksDecrypted(stagingDb)) throw new Error(kind + ' patch invalid for ' + file)
      if (!tailQuickCheckOk(stagingDb)) {
        // 诊断（2026-10-18）：真机 page-diff 被拒时，至少要知道「补了几页、WAL 补了几帧」，
        // 否则只能反复整库重解而无法定位是页数/尺寸不一致，还是补丁内容本身有问题。
        throw new Error(kind + ' patch quick_check failed for ' + file
          + ' (patched=' + String(pages) + 'p/wal=' + String(walPages) + 'f)')
      }
      await atomicReplace(stagingDb, target)
      return { fullPages: pages, walPages, via: tail !== undefined ? 'tail' : 'diff' }
    } catch (e) {
      rejected = kind
      rejectReason = e instanceof Error ? e.message : String(e)
      console.warn('[wechat-sync]', file, kind + ' patch rejected, falling back to full decrypt:', rejectReason)
    } finally {
      for (const f of [stagingDb, stagingWal, temp]) {
        try { await unlink(f) } catch { /* ignore */ }
      }
    }
  }

  // Full mode: fresh decrypt of the main db, then WAL patch, then replace.
  await stageCopyRetry(rawDb, stagingDb)
  await stageWal(rawWal, stagingWal)
  try {
    const fullPages = await fullDecryptFile(stagingDb, temp, encKey)
    const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, temp, encKey) : 0
    if (!looksDecrypted(temp)) throw new Error('decrypt result invalid for ' + file)
    // 发布前结构自检（2026-10-13，参考 WeChatDataAnalysis 的逐页校验纪律）：
    // 撕裂读（微信正写着主库时读出的截断/坏副本）只靠文件头查不出来——坏快照一旦
    // 发出去，所有查询都会读到错数据，比「这一轮慢一点、下一轮重试」糟得多。
    // 只对**预留字节恰为 80**的库（真实微信库的特征值）验：node:sqlite 夹具是 0、
    // 合成页夹具是垃圾值——都不是生产形状，跳过（见 reserveByteOf 的注释）。
    if (reserveByteOf(temp) === 80 && !tailQuickCheckOk(temp)) throw new Error('decrypt result failed quick_check for ' + file)
    await atomicReplace(temp, target)
    return { fullPages, walPages, via: 'full', ...(rejected === undefined ? {} : { rejected, rejectReason }) }
  } finally {
    for (const f of [stagingDb, stagingWal, temp]) {
      try { await unlink(f) } catch { /* ignore */ }
    }
  }
}

/**
 * Scan raw shards and sync every changed one. The main file changing forces a
 * full re-decrypt; a WAL-only change applies an incremental frame patch.
 * @param rawDbDir - raw db_storage root.
 * @param decryptedDir - decrypted snapshot root.
 * @param lastState - per-shard signature state (mutated).
 * @returns `synced` = 同步了什么；`errors` = 哪些读取失败了（**空数组才是「真的没变化」**）。
 */
export async function syncChangedShards(
  rawDbDir: string, decryptedDir: string, lastState: Map<string, ShardSig>,
): Promise<{ synced: string[]; errors: string[] }> {
  const msgDir = join(rawDbDir, 'message')
  const decMsgDir = join(decryptedDir, 'message')
  if (!existsSync(msgDir)) return { synced: [], errors: [] }
  const cfg = getConfig(decryptedDir)
  const keyFormat = typeof cfg['key_format'] === 'string' ? cfg['key_format'] : 'wx_key_v4.1'
  const fallbackKey = typeof cfg['db_enc_key'] === 'string' ? cfg['db_enc_key'] : ''
  const synced: string[] = []
  const errors: string[] = []
  const listing = cachedDirEntries(msgDir)
  if (listing.error !== undefined) errors.push(listing.error)
  for (const f of listing.files) {
    if (!/^(biz_)?message_\d+\.db$/.test(f)) continue
    const sig = shardSig(msgDir, f)
    const prev = lastState.get(f)
    const target = join(decMsgDir, f)
    const diffSuppressed = pageDiffSuppressed(target)
    if (prev !== undefined && prev.main === sig.main && prev.wal === sig.wal && existsSync(target)) continue
    if (syncFailureBackoffActive(f)) continue
    // 2026-11-16：签名只在**发布成功之后**记账。旧写法在动手前就 `set`，失败那条路又
    // 保留签名 ⇒ 退避结束后命中上面的「签名没变 + 目标存在」提前 return，一次失败的
    // 整库重解可能永远不再重试；更糟的是下一轮 WAL 补丁会打在**没换代成功**的旧主库上。
    // 2026-10-18：目标快照 schema 坏了（历史版本把 dsh_sort 索引写进快照、又被补丁覆盖）⇒
    // 直接整库重解自愈；否则 WAL 补丁会在坏快照上继续写，界面一直读不到新消息。
    const targetUsable = prev !== undefined && existsSync(target) && schemaIntact(target)
    let mode: 'full' | 'wal' = (prev === undefined || prev.main !== sig.main || !targetUsable) ? 'full' : 'wal'
    // 尾部增量计划：主库变大且为整页数时才可行（2026-10-13）。尾部路径**不占**冷却名额——
    // 它毫秒级；冷却继续只卡真·全量。
    const tailPlan = (mode === 'full' && prev !== undefined && existsSync(target))
      ? tailAppendPlan(prev.main, sig.main)
      : null
    // 诊断（2026-09-29 第 45 轮）：`full` 会整库重解密（message_1 一次 ≈147MB），
    // 而它每 6 秒冷却一过就可能重来一次。这里把**到底哪个条件**触发了 full 打出来，
    // 免得继续靠推断（前两轮已经推错过一次：源库其实在长）。
    if (mode === 'full' && tailPlan === null && process.env.SUPERTIME_SYNC_TRACE === '1') {
      const why = prev === undefined ? 'prev=undefined(首次)' : prev.main !== sig.main ? 'main变了' : '产物不存在'
      console.log(`[sync-trace] ${f} → full 原因=${why} prev.main=${prev === undefined ? '-' : String(prev.main)} sig.main=${String(sig.main)} 产物存在=${String(existsSync(target))}`)
    }
    // 页级差分计划（2026-10-13，参考 WeChatDataAnalysis）：原地重写的检查点
    // （大小不变、mtime 变）走「指纹比对 → 只解变化页」；指纹列表带源签名，
    // 对不上就退全量。与尾部增量互斥（尾部覆盖追加页，差分覆盖原地重写）。
    const hashEntry = mode === 'full' && tailPlan === null && prev !== undefined && existsSync(target)
      ? pageHashCache.get(f)
      : undefined
    const prevMain = prev?.main ?? ''
    let diffIndexes: number[] | undefined
    let diffHashes: Buffer[] | undefined
    if (!diffSuppressed && hashEntry !== undefined && hashEntry.sig === prevMain) {
      const curHashes = await pageHashesOf(join(msgDir, f))
      const diff = diffPageIndexes(hashEntry.hashes, curHashes)
      if (diff.length === 0 && targetUsable) {
        // Main bytes match, but the WAL may have committed new messages independently.
        if (prev?.wal === sig.wal) {
          pageHashCache.set(f, { sig: sig.main, hashes: curHashes })
          lastState.set(f, sig)
          continue
        }
        mode = 'wal'
        diffHashes = curHashes
      } else if (diff.length > 0 && diff.length / Math.max(1, curHashes.length) <= DIFF_MAX_CHANGED_RATIO) {
        diffIndexes = diff
        diffHashes = curHashes
      }
    }
    if (mode === 'full' && tailPlan === null && diffIndexes === undefined && !diffSuppressed && !fullDecryptDue(f)) {
      // Rate-limit full re-decrypts: a checkpoint can grow the main DB on every
      // message. Defer (do not record the signature) so it retries after the
      // cooldown; the WAL patch path still applies incremental frames meanwhile.
      lastState.delete(f)
      continue
    }
    try {
      const r = await syncMessageShard(msgDir, decMsgDir, f, fallbackKey, keyFormat, mode, tailPlan ?? undefined, diffIndexes)
      // No publication: leave both the in-memory signature and the disk success set alone.
      if (r.deferred) continue
      if (r.rejected === 'page-diff') {
        if (notePageDiffRejected(target)) {
          console.warn('[wechat-sync]', f, 'page-diff 连续被拒；' + String(DIFF_RETRY_AFTER_MS / 60000) + ' 分钟内不再尝试（省页指纹/补丁/校验），到期再探')
        }
      } else if (r.via === 'diff') { notePageDiffSuccess(target) }
      noteSyncSuccess(f)
      lastState.set(f, sig)
      // 指纹簿记账：tail 补尾部新页、diff 直接复用本轮扫描、full 重扫一遍。
      // 抑制期（或本轮刚触发抑制）不重扫：page-diff 已经确定走不通，扫了也是白扫。
      const skipHashBookkeeping = diffSuppressed || pageDiffSuppressed(target)
      if (skipHashBookkeeping) {
        pageHashCache.delete(f)
      } else if (tailPlan !== null) {
        const entry = pageHashCache.get(f)
        if (entry !== undefined && entry.sig === prev?.main) {
          const tailHashes = await pageHashesRange(join(msgDir, f), Math.floor(tailPlan.offset / PAGE_SZ), tailPlan.pages)
          pageHashCache.set(f, { sig: sig.main, hashes: [...entry.hashes, ...tailHashes] })
        } else {
          pageHashCache.set(f, { sig: sig.main, hashes: await pageHashesOf(join(msgDir, f)) })
        }
      // Reuse the scan for page diff and for an empty diff routed through WAL.
      } else if (diffHashes !== undefined) {
        pageHashCache.set(f, { sig: sig.main, hashes: diffHashes })
      } else {
        pageHashCache.set(f, { sig: sig.main, hashes: await pageHashesOf(join(msgDir, f)) })
      }
      const label = r.via
      if (label === 'full' || r.walPages > 0 || label === 'tail' || label === 'diff') synced.push(`${f}:${label}(${r.fullPages}p/w${r.walPages})`)
    } catch (e) {
      // 保留已记录的签名 + 退避：不再"下一轮立刻重解密整库"（见 noteSyncFailure 的注释）。
      noteSyncFailure(f, sigKeyOf(sig), (e as Error).message)
      errors.push(`${f}同步失败：${(e as Error).message}`)
    }
  }
  return { synced, errors }
}


/**
 * Sync session.db (the conversation list state) from the raw tree into the
 * decrypted snapshot — full re-decrypt when the main file changed, WAL frame
 * patch otherwise. The chat sidebar reads this table, so without it the
 * session list never reflects new messages.
 * @param rawDbDir - raw db_storage root.
 * @param decryptedDir - decrypted snapshot root.
 * @param lastState - shared per-target signature state.
 * @param rawKeyHex - fallback 64-hex raw key.
 * @param keyFormat - key format (wx_key_v4.1).
 * @returns descriptions of what was synced (empty when nothing changed).
 */
export async function syncSessionDb(
  rawDbDir: string, decryptedDir: string, lastState: Map<string, ShardSig>,
  rawKeyHex: string, keyFormat: string,
): Promise<string[]> {
  const rawSess = join(rawDbDir, 'session')
  const decSess = join(decryptedDir, 'session')
  const rawDb = join(rawSess, 'session.db')
  if (!existsSync(rawDb)) return []
  const sig = sessionSig(rawSess)
  const prev = lastState.get('session.db')
  const target = join(decSess, 'session.db')
  if (prev !== undefined && prev.main === sig.main && prev.wal === sig.wal && existsSync(target)) return []
  if (syncFailureBackoffActive('session.db')) return []
  const mode: 'full' | 'wal' = (prev === undefined || prev.main !== sig.main || !existsSync(target)) ? 'full' : 'wal'
  if (mode === 'full' && !fullDecryptDue('session.db')) {
    lastState.delete('session.db')
    return []
  }
  try {
    const encKey = shardEncKey(decryptedDir, 'session/session.db', rawDb, rawKeyHex, keyFormat)
    await mkdir(decSess, { recursive: true })
    const stagingDb = target + '.stage_src'
    const stagingWal = target + '.stage_wal'
    const temp = target + '.decrypt_tmp'
    if (mode === 'wal') {
      if (!(await walFramesPatchable(rawDb + '-wal'))) {
        console.warn('[wechat-sync] session.db wal salt epoch mismatch, keeping snapshot')
        return []
      }
      await stageCopyRetry(target, stagingDb)
      await stageWal(rawDb + '-wal', stagingWal)
      try {
        const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, stagingDb, encKey) : 0
        if (!looksDecrypted(stagingDb)) throw new Error('session wal patch invalid')
        await atomicReplace(stagingDb, target)
        noteSyncSuccess('session.db')
        lastState.set('session.db', sig)
        if (walPages > 0) return [`session.db:wal(w${walPages})`]
        return []
      } finally {
        for (const f of [stagingWal, temp]) { try { await unlink(f) } catch { /* ignore */ } }
      }
    }
    await stageCopyRetry(rawDb, stagingDb)
    await stageWal(rawDb + '-wal', stagingWal)
    try {
      const fullPages = await fullDecryptFile(stagingDb, temp, encKey)
      const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, temp, encKey) : 0
      if (!looksDecrypted(temp)) throw new Error('session decrypt invalid')
      // 发布前页结构自检：头部合法但页结构坏的产物不许发出去（消息分片早已有同类闸门）。
      // 只加在**整库发布**上；WAL 增量补丁路径刻意不跑 quick_check —— 那会变成每拍
      // 每库一次整库扫描，直接拖慢消息推送（帧语义与发布一致性另按提交帧处理）。
      assertPublishable(temp)
      await atomicReplace(temp, target)
      noteSyncSuccess('session.db')
      lastState.set('session.db', sig)
      return [`session.db:full(${fullPages}p/w${walPages})`]
    } finally {
      for (const f of [stagingDb, stagingWal, temp]) { try { await unlink(f) } catch { /* ignore */ } }
    }
  } catch (e) {
    noteSyncFailure('session.db', sigKeyOf(sig), (e as Error).message)
    return []
  }
}

/**
 * Sync contact.db (contact/chatroom/friends names + members) from the raw
 * tree into the decrypted snapshot — full re-decrypt when the main file
 * changed, WAL frame patch otherwise. Without this, newly added contacts /
 * official accounts (gh_*) keep showing their raw username in the sidebar.
 * @param rawDbDir - raw db_storage root.
 * @param decryptedDir - decrypted snapshot root.
 * @param lastState - shared per-target signature state.
 * @param rawKeyHex - fallback 64-hex raw key.
 * @param keyFormat - key format (wx_key_v4.1).
 * @returns descriptions of what was synced (empty when nothing changed).
 */
export async function syncContactDb(
  rawDbDir: string, decryptedDir: string, lastState: Map<string, ShardSig>,
  rawKeyHex: string, keyFormat: string,
): Promise<string[]> {
  const rawContact = join(rawDbDir, 'contact')
  const decContact = join(decryptedDir, 'contact')
  const rawDb = join(rawContact, 'contact.db')
  if (!existsSync(rawDb)) return []
  const sig = contactSig(rawContact)
  const prev = lastState.get('contact.db')
  const target = join(decContact, 'contact.db')
  if (prev !== undefined && prev.main === sig.main && prev.wal === sig.wal && existsSync(target)) return []
  if (syncFailureBackoffActive('contact.db')) return []
  const mode: 'full' | 'wal' = (prev === undefined || prev.main !== sig.main || !existsSync(target)) ? 'full' : 'wal'
  if (mode === 'full' && !fullDecryptDue('contact.db')) {
    lastState.delete('contact.db')
    return []
  }
  try {
    const encKey = shardEncKey(decryptedDir, 'contact/contact.db', rawDb, rawKeyHex, keyFormat)
    await mkdir(decContact, { recursive: true })
    const stagingDb = target + '.stage_src'
    const stagingWal = target + '.stage_wal'
    const temp = target + '.decrypt_tmp'
    if (mode === 'wal') {
      if (!(await walFramesPatchable(rawDb + '-wal'))) {
        console.warn('[wechat-sync] contact.db wal salt epoch mismatch, keeping snapshot')
        return []
      }
      await stageCopyRetry(target, stagingDb)
      await stageWal(rawDb + '-wal', stagingWal)
      try {
        const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, stagingDb, encKey) : 0
        if (!looksDecrypted(stagingDb)) throw new Error('contact wal patch invalid')
        await atomicReplace(stagingDb, target)
        noteSyncSuccess('contact.db')
        lastState.set('contact.db', sig)
        if (walPages > 0) return [`contact.db:wal(w${walPages})`]
        return []
      } finally {
        // stagingDb 也要清：正常路径它被 atomicReplace 消费掉了，但 atomicReplace
        // 抛错时（目标被读者占用超过重试窗口）它会以一份**完整快照副本**留在盘上。
        for (const f of [stagingDb, stagingWal, temp]) { try { await unlink(f) } catch { /* ignore */ } }
      }
    }
    await stageCopyRetry(rawDb, stagingDb)
    await stageWal(rawDb + '-wal', stagingWal)
    try {
      const fullPages = await fullDecryptFile(stagingDb, temp, encKey)
      const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, temp, encKey) : 0
      if (!looksDecrypted(temp)) throw new Error('contact decrypt invalid')
      assertPublishable(temp)
      await atomicReplace(temp, target)
      noteSyncSuccess('contact.db')
      lastState.set('contact.db', sig)
      return [`contact.db:full(${fullPages}p/w${walPages})`]
    } finally {
      for (const f of [stagingDb, stagingWal, temp]) { try { await unlink(f) } catch { /* ignore */ } }
    }
  } catch (e) {
    noteSyncFailure('contact.db', sigKeyOf(sig), (e as Error).message)
    return []
  }
}


/**
 * Sync any plain "dbName" under rawRoot/<sub> -> decryptedDir/<sub> with the
 * shared full/WAL + 0-frame-upgrade policy (realtime coverage for general /
 * sns / favorite / bizchat / chatbot / hardlink).
 * @returns descriptions of what was synced (empty when nothing changed).
 */
export async function syncPlainDatabase(
  rawRoot: string,
  decryptedDir: string,
  sub: string,
  dbName: string,
  label: string,
  rawKeyHex: string,
  keyFormat: string,
  lastState: Map<string, ShardSig>,
): Promise<string[]> {
  const rawDir = join(rawRoot, sub)
  const decDir = join(decryptedDir, sub)
  const rawDb = join(rawDir, dbName)
  if (!existsSync(rawDb)) return []
  const sig = plainDbSig(rawDir, dbName)
  const prev = lastState.get(label)
  const target = join(decDir, dbName)
  if (prev !== undefined && prev.main === sig.main && prev.wal === sig.wal && existsSync(target)) return []
  if (syncFailureBackoffActive(label)) return []
  const mode: 'full' | 'wal' = (prev === undefined || prev.main !== sig.main || !existsSync(target)) ? 'full' : 'wal'
  if (mode === 'full' && !fullDecryptDue(label)) {
    lastState.delete(label)
    return []
  }
  try {
    const encKey = shardEncKey(decryptedDir, sub + '/' + dbName, rawDb, rawKeyHex, keyFormat)
    await mkdir(decDir, { recursive: true })
    const stagingDb = target + '.stage_src'
    const stagingWal = target + '.stage_wal'
    const temp = target + '.decrypt_tmp'
    if (mode === 'wal') {
      if (!(await walFramesPatchable(rawDb + '-wal'))) {
        console.warn('[wechat-sync] ' + label + ' wal salt epoch mismatch, keeping snapshot')
        return []
      }
      await stageCopyRetry(target, stagingDb)
      await stageWal(rawDb + '-wal', stagingWal)
      try {
        const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, stagingDb, encKey) : 0
        if (!looksDecrypted(stagingDb)) throw new Error(label + ' wal patch invalid')
        await atomicReplace(stagingDb, target)
        noteSyncSuccess(label)
        lastState.set(label, sig)
        if (walPages > 0) return [label + ':wal(w' + String(walPages) + ')']
        return []
      } finally {
        for (const f of [stagingWal, temp]) { try { await unlink(f) } catch { /* ignore */ } }
      }
    }
    await stageCopyRetry(rawDb, stagingDb)
    await stageWal(rawDb + '-wal', stagingWal)
    try {
      const fullPages = await fullDecryptFile(stagingDb, temp, encKey)
      const walPages = existsSync(stagingWal) ? await decryptWalPatch(stagingWal, temp, encKey) : 0
      if (!looksDecrypted(temp)) throw new Error(label + ' decrypt invalid')
      assertPublishable(temp)
      await atomicReplace(temp, target)
      noteSyncSuccess(label)
      lastState.set(label, sig)
      return [label + ':full(' + String(fullPages) + 'p/w' + String(walPages) + ')']
    } finally {
      for (const f of [stagingDb, stagingWal, temp]) { try { await unlink(f) } catch { /* ignore */ } }
    }
  } catch (e) {
    noteSyncFailure(label, sigKeyOf(sig), (e as Error).message)
    return []
  }
}

/**
 * Real-time sync loop: first run immediately, then poll on an interval.
 * @param rawDbDir - provider of the raw db_storage root (re-read per tick).
 * @param decryptedDir - provider of the decrypted snapshot root.
 * @param onSync - called with the shards that changed (empty when nothing new).
 * @returns a disposer that stops the loop.
 */
export function startRealtimeSync(
  rawDbDir: () => string, decryptedDir: () => string,
  onSync?: (shards: string[]) => void,
): () => void {
  // 测量开关（2026-09-29 第 49 轮）：置 1 时**完全不启动**实时同步。
  // 默认不设 ⇒ 行为与现在**完全一致**；用途是 A/B 量"启动瞬间的整库解密占了多少启动延迟"
  //（第 48 轮发现首 tick 的 ~374ms 全量解密正好与"窗口 → 导航壳"那 476ms 重叠）。
  if (process.env.SUPERTIME_SYNC_OFF === '1') return () => { /* 未启动 */ }
  const lastState = new Map<string, ShardSig>()
  /**
   * 跨进程签名账只在本进程**首 tick** 播种一次（`dec` 是动态 provider，启动时可能还没配好数据根）。
   * 播种后「源没变」命中下面既有的 `continue`（零工作量）、「只有 WAL 变」命中既有的 `'wal'` 增量
   * —— 判定逻辑一行没改，实时同步的新鲜度不受影响的只有「启动不必白解一遍」。见 `sync-state.ts`（W2-2.3 量的「tick 内 stat 分布」实测表也在那份里 —— 本文件已在行数硬上限上）。
   */
  let stateSeeded = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let unavailableWarned = false
  let dirFailureWarned = false
  let unconfiguredNoted = false
  let failureLogged = false
  let cleaned = false
  const tick = async (): Promise<void> => {
    try {
      if (!cleaned) {
        cleaned = true
        await cleanStaleSnapshotLeftovers(decryptedDir())
        // 2026-11-16：启动不再盲删非空 `-wal`（那会把「主文件撕裂 + WAL 里是补救页」
        // 的自愈状态变成永久 malformed）。改成在**我们自己的快照目录**里对账：
        // 能读就 checkpoint 进主库再删；读不了就隔离，绝不先删。
        await reconcileSnapshotWal(decryptedDir())
      }
      const raw = rawDbDir()
      const dec = decryptedDir()
      if (!raw || !dec) {
        // "No data source configured" is a *normal* state (fresh install, before any import),
        // not a fault. Warning on stderr here means every launch looks broken: it pollutes
        // smoke output, and PowerShell promotes stderr lines to NativeCommandError. Keep it
        // visible (diagnosability: the loop really is idle) but informational and off stderr.
        if (!unconfiguredNoted) {
          unconfiguredNoted = true
          console.log('[wechat-sync] realtime sync idle: no data source configured',
            '— set db_dir in config.json, _db_dir in all_keys.json, or DSH_WECHAT_BASE_DIR')
        }
        return
      }
      if (!existsSync(raw)) {
        // A *configured* source we cannot read is the real anomaly: a missing raw dir makes
        // every tick a silent no-op, which is indistinguishable from a healthy loop.
        // Warn once per outage and log the recovery when the dir becomes available again.
        if (!unavailableWarned) {
          unavailableWarned = true
          console.warn('[wechat-sync] realtime sync paused: raw db dir unavailable',
            `(raw=${JSON.stringify(raw)}, decrypted=${JSON.stringify(dec)})`)
        }
        return
      }
      if (unavailableWarned) {
        unavailableWarned = false
        console.log('[wechat-sync] raw db dir available again:', raw)
      }
      // WAL 实时监听（2026-10-13）：目录变了/报错后都在这里重挂到**当前** raw 根上。
      syncWatch.refresh(raw)
      if (!stateSeeded) {
        stateSeeded = true
        for (const [key, sig] of loadSyncSourceState(dec)) {
          lastState.set(key, { main: sig.main, wal: sig.wal })
        }
      }
      const cfg = getConfig(dec)
      const keyFormat = typeof cfg['key_format'] === 'string' ? cfg['key_format'] : 'wx_key_v4.1'
      const fallbackKey = typeof cfg['db_enc_key'] === 'string' ? cfg['db_enc_key'] : ''
      const shardRes = await syncChangedShards(raw, dec, lastState)
      const synced = shardRes.synced
      // VoiceInfo lives in media_*.db; without this, voice bubbles advance
      // with message_*.db while playback/transcription read a frozen snapshot.
      const media = cachedDirEntries(join(raw, 'message'))
      for (const file of media.error === undefined ? media.files : []) {
        if (!/^media_\d+\.db$/.test(file)) continue
        synced.push(...await syncPlainDatabase(
          raw, dec, 'message', file, 'message/' + file, fallbackKey, keyFormat, lastState,
        ))
      }
      synced.push(...await syncSessionDb(raw, dec, lastState, fallbackKey, keyFormat))
      synced.push(...await syncContactDb(raw, dec, lastState, fallbackKey, keyFormat))
      for (const [sub, dbName, label] of [
        ['general', 'general.db', 'general.db'],
        ['sns', 'sns.db', 'sns.db'],
        ['favorite', 'favorite.db', 'favorite.db'],
        ['bizchat', 'bizchat.db', 'bizchat.db'],
        ['chatbot', 'chatbot_message.db', 'chatbot_message.db'],
        // 文件列表读 hardlink.db。这库的新文件先写进 -wal，主文件可以好几周不变；
        // 不进实时同步时，界面会停在上一次整库解密的日期。
        ['hardlink', 'hardlink.db', 'hardlink.db'],
        ['message', 'message_resource.db', 'message_resource.db'],
      ] as const) {
        synced.push(...await syncPlainDatabase(raw, dec, sub, dbName, label, fallbackKey, keyFormat, lastState))
      }
      /** 把「本轮真正解成功」的目标签名记进跨进程账本，然后一次落盘。
       * 只取**成功子集**而不是直接写 `lastState`：后者是乐观记录的（动手前就 `set`、失败那条路还
       * 保留签名）⇒ 会把没解成功的目标也标成「已解密」，下次启动跳过它 ⇒ 永久旧数据。成功集合从
       * `noteSyncSuccess` 那个唯一收口点取（见 `sync-pacing.ts`），不靠各个调用点自觉。 */
      for (const key of takeSyncSuccesses()) {
        const sig = lastState.get(key)
        if (sig !== undefined) noteSyncSourceState(key, sig)
      }
      flushSyncSourceState(dec)
      /**
       * 失败的**成因判读放在这里**，而不是写在单个目标那一行里。
       *
       * 为什么：`decrypt invalid` 至少对应两种完全不同的原因 ——
       *   ① **密钥问题**（这个数据根没有密钥文件 / 密钥映射过期）：**所有**目标都解不开；
       *   ② **读到撕裂副本**（微信正独占或正在写那几个大库）：**只有被写的那几个**解不开，
       *      同一轮里别的目标照样成功。
       * 只有把"本轮成功了几项"和"还在失败哪些目标"放在一起看，才分得出是①还是② ——
       * 而这决定了要不要让用户去「设置 → 密钥」重新获取一次。
       * （2026-09-29 实测两次都撞上了：一次是数据根里根本没有密钥文件 ⇒ ①，
       *   修好之后 message 分片仍失败、而 7 个小库同一轮成功 ⇒ ②。）
       */
      const failing = failingTargets()
      if (failing.length > 0) {
        if (!dirFailureWarned) {
          dirFailureWarned = true
          console.warn('[wechat-sync] 同步可能有缺口：' + String(failing.length) + ' 个目标解不开（'
            + failing.join('、') + '）'
            + (synced.length > 0
              ? '；**同一轮里另有 ' + String(synced.length) + ' 项正常取到** ⇒ 更像「微信正独占/正在写这些库」'
                + '（读到撕裂副本），不是密钥问题，等它写完会自愈'
              : '；**本轮没有任何目标取到** ⇒ 更像密钥或密钥映射的问题，'
                + '到「设置 → 密钥」点一次「一键获取数据库密钥」'))
        }
      } else if (dirFailureWarned) {
        dirFailureWarned = false
        console.log('[wechat-sync] 同步已恢复正常（本轮没有解不开的目标）')
      }
      if (synced.length > 0) onSync?.(synced)
      failureLogged = false
    } catch (e) {
      // An unexpected failure must not kill the loop, but it must stay
      // visible: log the first one per outage, then keep quiet until a clean
      // tick proves the loop recovered.
      if (!failureLogged) {
        failureLogged = true
        console.error('[wechat-sync] tick failed:', e instanceof Error ? e.message : e)
      }
    }
  }
  /**
   * WAL 实时监听：微信一写原始库目录（WAL 追加/新建/检查点 rename）就立刻拍一次 tick，
   * 而不是等下一个 10s 轮询拍（用户要求「WAL 实时推送更新，而不是定时轮询」）。
   * `SUPERTIME_SYNC_WATCH=0` 关掉监听只留轮询（对比测量/排障用）；轮询本身恒为兜底。
   */
  /** 节拍合并器：tick 运行期间到达的 WAL 触发记成 pending，跑完立刻补一拍（不丢、不并发）。 */
  const triggerSync = createSyncTrigger({ run: async () => {
    await tick()
    // 异步推送事件给 UI 渲染层 (手动触发逻辑，此处演示逻辑)
    // ipcMain.emit('wechat-data-notify', 'sync-finished')
  }})
  const syncWatch = process.env.SUPERTIME_SYNC_WATCH === '0'
    ? { refresh: () => { /* 关掉监听 */ }, stop: () => {}, attached: () => true }
    : startSyncWatch({
      onTrigger: () => { triggerSync.trigger() },
      onAttached: (dir) => { console.log('[wechat-sync] WAL watcher attached:', dir) },
    })
  /**
   * 兜底轮询用递归 `setTimeout` 而不是固定 `setInterval`（2026-10-18）：
   * 监听没挂上（网络盘 / fs.watch 报错被摘掉）时，轮询就是唯一的新鲜度来源，
   * 用 `SYNC_FALLBACK_FAST_MS` 换更快的恢复；监听正常时照旧 `SYNC_INTERVAL_MS`
   * —— WAL 事件才是主路径，轮询只是「宁可慢，不可错」的保险。
   */
  const scheduleFallback = (): void => {
    const ms = syncWatch.attached() ? SYNC_INTERVAL_MS : SYNC_FALLBACK_FAST_MS
    timer = setTimeout(() => {
      timer = null
      scheduleFallback()
      triggerSync.trigger()
    }, ms)
  }
  scheduleFallback()
  triggerSync.trigger()
  return () => {
    syncWatch.stop()
    triggerSync.stop()
    if (timer !== null) { clearTimeout(timer); timer = null }
  }
}
