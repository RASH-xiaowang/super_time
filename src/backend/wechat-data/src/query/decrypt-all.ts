/**
 * Full SQLCipher decyption of the WeChat raw db_storage tree into the
 * decrypted snapshot (one-call "立即解密"). Per database: stage-copy the raw
 * main DB + WAL (the source may be written concurrently) → page-1 salt →
 * PBKDF2-HMAC-SHA512(256000) derive (wx_key_v4.1) → AES-256-CBC page stream
 * decrypt → merge patchable WAL frames → SQLite-header check + full
 * `PRAGMA quick_check` (corrupt results are never published) → atomic publish
 * at `<decrypted>/<rel>`. Reuses the same layout as sync.ts so the realtime
 * watchers keep working.
 *
 * 2026-11-30（P4-2）：PBKDF2 改成**预取**（`decrypt-key-prefetch.ts`；27 库实测
 * 7,733 → 5,777 ms）。每个库的固定工序一步没少、顺序一步没变，只是「库 i 的 AES 解密」
 * 现在与「库 i+1..i+3 的 KDF」重叠。**salt 依旧只从暂存副本头读** —— 那是快照一致性的
 * 唯一来源，先读 raw 头再 stageCopy 会读到换代后的盐（详见预取模块的模块头）。
 */
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { atomicReplace, fullDecryptFile, looksDecrypted } from './sync.ts'
import { getConfig, scanDbFiles } from './config.ts'
import { stageCopyRetry } from './snapshot-sidecars.ts'
import { WAL_HEADER_SZ, decryptWalPatch, walFramesPatchable } from './sqlcipher-wal.ts'
import { assertPublishable } from './snapshot-verify.ts'
import { readPrefix } from './sqlcipher-page.ts'
import { DerivedKeyPrefetcher } from './decrypt-key-prefetch.ts'

/**
 * Raw key hex for one database: all_keys.json entry first, config fallback.
 * @param decryptedDir - 解密根（all_keys.json 在它上一级）。
 * @param rel - 相对 rawDbDir 的路径（正斜杠）。
 * @param fallbackHex - 配置里的兜底密钥。
 * @returns 该库要用的 64-hex 原始密钥。
 */
function rawKeyHexFor(decryptedDir: string, rel: string, fallbackHex: string): string {
  try {
    const keysPath = join(decryptedDir, '..', 'all_keys.json')
    if (existsSync(keysPath)) {
      const raw = JSON.parse(readPrefix(keysPath, 1024 * 1024).toString('utf8')) as Record<string, unknown>
      const entry = raw[rel.replace(/\\/g, '/')] as { key?: unknown } | undefined
      if (typeof entry?.['key'] === 'string' && entry['key'].length === 64) return entry['key']
    }
  } catch { /* unreadable store, config fallback */ }
  return fallbackHex
}

/** 一个待解密的库。三个暂存名在这里算一次，预取与主循环共用（避免两处各写一遍后缀）。 */
interface DecryptItem {
  /** raw 主库路径。 */
  db: string
  /** 相对 raw 根的正斜杠路径（失败项上报与 all_keys.json 的键）。 */
  rel: string
  /** 快照目标（发布位置）。 */
  target: string
  /** `target + '.decrypt_src'`：**salt 的唯一合法来源**。 */
  stagedSrc: string
  /** `target + '.decrypt_tmp'`：解密产物；发布成功由 atomicReplace 消费掉。 */
  staged: string
  /** `target + '.decrypt_wal'`：raw WAL 的暂存副本。 */
  stagedWal: string
  /** 该库的 64-hex raw key。 */
  keyHex: string
}

/** 一轮全量解密的计划（`error` 存在时是配置类否定，一个字都没写盘）。 */
interface DecryptPlan {
  items: DecryptItem[]
  keyFormat: string
  error?: string
}

/**
 * 把「扫了哪些库、各自用哪把 key」算出来。配置类错误在这里就返回，**不开始任何读写**
 * （既有用例按「解密目录仍然为空」断言这条）。
 * @param rawDbDir - raw db_storage 目录（已确认存在）。
 * @param decryptedDir - 解密根。
 * @param onlyRel - 只解这些 rel（修复链路）；不传 = 整棵树。
 * @returns 计划或配置类错误。
 */
function planDecrypt(rawDbDir: string, decryptedDir: string, onlyRel?: readonly string[]): DecryptPlan {
  const cfg = getConfig(decryptedDir)
  const rawKeyHex = typeof cfg['db_enc_key'] === 'string' ? cfg['db_enc_key'].trim() : ''
  if (!rawKeyHex || rawKeyHex.length !== 64) {
    return { items: [], keyFormat: '', error: '未配置 64 位数据库密钥（请先获取密钥）' }
  }
  const keyFormat = typeof cfg['key_format'] === 'string' ? cfg['key_format'] : 'wx_key_v4.1'
  if (Buffer.from(rawKeyHex, 'hex').length !== 32) {
    return { items: [], keyFormat, error: '数据库密钥不是合法的 64 位 hex' }
  }
  const dbs = scanDbFiles(rawDbDir)
  // 修复模式：只解损坏的那几个（键是 rel 路径，与 checkDecryptedIntegrity 的输出同构）。
  // 过滤放在扫描之后而不是重新实现一遍遍历 —— 「解哪些文件」只许有一个遍历实现。
  const wanted = onlyRel === undefined ? null : new Set(onlyRel)
  const scope = wanted === null ? dbs : dbs.filter((db) => wanted.has(relative(rawDbDir, db).replace(/\\/g, '/')))
  const items = scope.map((db): DecryptItem => {
    const rel = relative(rawDbDir, db).replace(/\\/g, '/')
    const target = join(decryptedDir, rel)
    return {
      db, rel, target,
      stagedSrc: target + '.decrypt_src',
      staged: target + '.decrypt_tmp',
      stagedWal: target + '.decrypt_wal',
      keyHex: rawKeyHexFor(decryptedDir, rel, rawKeyHex),
    }
  })
  return { items, keyFormat }
}

/**
 * 解一个库（调用前它的 AES key 已经预取好或在飞）。**工序与改动前逐条一致**：
 * mkdir → WAL 暂存 → 整库解密 → 帧补丁 → 头部判据 → quick_check → 原子发布。
 * salt/密钥那两步现在在预取里（`stage` 回调 + `key()`），顺序仍是
 * 「暂存副本 → 读它的头 → PBKDF2」，只是提前了。
 * @param item - 这个库的路径与暂存名。
 * @param encKey - 已派生好的 32 字节 AES key。
 * @throws 任何一步失败 —— 由调用方记进 `failed`（单个库失败不中断整棵树）。
 */
async function decryptOne(item: DecryptItem, encKey: Buffer): Promise<void> {
  // 下面三步沿用改动前的变量名（`staged` / `stagedWal` / `target`）：`decrypt-all-tree.spec.ts`
  // 有一条**源码文本**判据钉着 `atomicReplace(staged, target)` —— 它守的是「发布必须走
  // sync.ts 那一份实现」，别名一下最省事，也避免以后有人以为这三处可以各写各的。
  const { staged, stagedWal, target } = item
  // 原始主库只含**已 checkpoint** 的页；微信最新写入可能还躺在旁边的 `-wal` 里。
  // 不合并它，修复会静默丢掉最新消息；而源主库签名没变，实时同步之后也不会再补。
  // 口径与 sync.ts 的整库路径一致：主库副本 + WAL 副本 + 帧补丁（salt 换代则跳过）。
  const rawWal = item.db + '-wal'
  let walPatchable = false
  if (existsSync(rawWal) && statSync(rawWal).size > WAL_HEADER_SZ) {
    await stageCopyRetry(rawWal, stagedWal)
    // 复制后先判「这批帧还属于当前 salt 世代吗」：不可补说明是陈旧 WAL，
    // 对应的页早已 checkpoint 进主库（详见 sqlcipher-wal.ts#walFramesPatchable）。
    walPatchable = await walFramesPatchable(stagedWal)
    if (!walPatchable) {
      console.warn('[wechat-decrypt]', item.rel,
        '源 -wal 的帧与 WAL 头 salt 世代不一致（陈旧 WAL），主库已含对应页，跳过帧补丁')
    }
  }
  await fullDecryptFile(item.stagedSrc, staged, encKey)
  if (walPatchable) await decryptWalPatch(stagedWal, staged, encKey)
  // 判据与实时同步共用同一个主人 `sync.ts#looksDecrypted`：`decryptPage` 给页 1 无条件
  // 贴上魔数，所以「比对魔数」等于没比，必须看头部里不能被合成的字段（页大小）。
  if (!looksDecrypted(staged)) throw new Error('解密结果校验失败（密钥不匹配？）')
  // 头部只覆盖页 1；页 2 起的损坏（撕裂读、补丁打错页）必须让 SQLite 自己扫一遍。
  // corrupt ⇒ 抛错，atomicReplace 不会执行，旧目标原样保留；uncheckable ⇒ 告警放行。
  assertPublishable(staged)
  // 发布走 `sync.ts` 的 `atomicReplace`，**不要**改回「先 unlink 再 rename」：
  // 那会在「删掉」与「改名」之间留出一个「目标不存在」的窗口，并发只读查询正好落在
  // 里面就是 ENOENT；而 Windows 上目标被 SQLite 打开时 unlink 直接 EBUSY，整库解密被记成失败。
  // 这条不变量在 `sync.ts#atomicReplace` 里有同名注释，实时同步与全量解密必须是同一份实现。
  await atomicReplace(staged, target)
}

/**
 * Decrypt every .db under the raw db_storage tree into the decrypted root.
 * Yields between databases so a progress-polling RPC stays served.
 * @param rawDbDir - raw WeChat db_storage dir (from config db_dir).
 * @param decryptedDir - decrypted snapshot root (target mirrors db_storage).
 * @param onProgress - per-database progress callback (done/total/failed/message).
 * @param onlyRel - **只解密这些 rel 路径**（`message/message_0.db` 这种键，与
 *   {@link checkDecryptedIntegrity} 出来的 `file` 同构）。修复链路用它实现
 *   「损坏哪个解哪个」：不传 = 全量解密（`立即解密` 原行为，逐字节不变）；
 *   传了 = 别的库连读都不读，`total` 计数也随过滤后的集合走 —— 修复进度条
 *   说的是「要修的这几个」，不是「全部 22 个库」。
 * @returns ok + success/failure counts (per-db failures never abort the run).
 */
export async function decryptAllDbs(
  rawDbDir: string,
  decryptedDir: string,
  onProgress?: (done: number, total: number, failed: number, message: string) => void,
  onlyRel?: readonly string[],
): Promise<{ ok: boolean; total: number; okCount: number; failed: Array<{ db: string; error: string }>; error?: string }> {
  if (!rawDbDir || !existsSync(rawDbDir)) {
    return {
      ok: false, total: 0, okCount: 0, failed: [],
      error: rawDbDir
        ? `数据库目录不存在（${rawDbDir}）。请确认「数据配置」中的数据库目录指向真实的 db_storage，或使用「检测账号」自动选择。`
        : '数据库目录未配置。请先在「数据配置」中检测账号或填写数据库目录（…\\xwechat_files\\<wxid>\\db_storage）。',
    }
  }
  // ⚠️ 这里**故意没有**加 `yieldToLoop`，虽然 `scanDbFiles`（`detect.ts:165`）是同步递归遍历。
  // 第 73 轮核实过：本机 `db_dir` 未配置 ⇒ 函数在上面第 68 行就提前 return 了，
  // 加在遍历前后的两行**根本执行不到**，改与不改完全一样（探针里 `decryptAllDatabases`
  // 的「让出」前后都是 0）。**没有证据支持的改动不留。**
  // 真要判断这里是否需要让出，前提是先把探针那一行的读数修好 —— 它现在报
  // `total(ms)=4077/4175 秒、让出 0`，而 4.08e9/4.18e9 ≈ **2³²**，
  // 是 **32 位溢出**的读数，不是真实耗时（整轮墙钟上限才 180s）。
  const plan = planDecrypt(rawDbDir, decryptedDir, onlyRel)
  if (plan.error !== undefined) return { ok: false, total: 0, okCount: 0, failed: [], error: plan.error }
  const items = plan.items
  const failed: Array<{ db: string; error: string }> = []
  let okCount = 0
  let done = 0
  /**
   * 预取器：`stage` 只做「本库该做的 mkdir + 源侧暂存拷贝」，salt 与 PBKDF2 在
   * 预取模块里（它从**刚拷好的副本头**读 salt）。深度 4 = 实测收益上限，见模块头。
   */
  const keys = new DerivedKeyPrefetcher(items, {
    keyFormat: plan.keyFormat,
    stage: async (_index, item) => {
      mkdirSync(dirname(item.target), { recursive: true })
      await stageCopyRetry(item.db, item.stagedSrc)
    },
  })
  try {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (item === undefined) continue
      // 先把 i..i+3 的副本与 KDF 起起来（不 await），下面解第 i 个库时它们才在别的线程上跑。
      keys.warm(i)
      try {
        // 密钥在**这个库的 try 里**等：预取失败（文件过小 / 密钥缺失 / 拷贝失败）
        // 因此仍然记在这个库头上，文案与改动前逐字一致。
        const encKey = await keys.key(i)
        await decryptOne(item, encKey)
        okCount += 1
      } catch (e) {
        failed.push({ db: item.rel, error: (e as Error).message })
      } finally {
        // 成功失败都清：半截 `.decrypt_tmp` 与源侧 `.decrypt_src/.decrypt_wal` 都不该
        // 留给下一次运行或面板；失败时旧目标仍由 catch 语义保留（这里只动临时文件）。
        for (const f of [item.staged, item.stagedSrc, item.stagedWal]) {
          try { unlinkSync(f) } catch { /* best effort cleanup */ }
        }
      }
      done += 1
      onProgress?.(done, items.length, failed.length, item.rel)
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    }
  } finally {
    // 异常出口（例如 onProgress 抛错）时窗口里可能还有副本在拷：**先等收尾再清**，
    // 否则清理之后才落盘的半截 `.decrypt_src` 会留在快照目录里被下一次运行读到。
    await keys.settle()
    keys.dispose()
    for (const item of items) {
      for (const f of [item.staged, item.stagedSrc, item.stagedWal]) {
        try { unlinkSync(f) } catch { /* 正常路径上早已清掉；这里只兜异常出口 */ }
      }
    }
  }
  return { ok: failed.length === 0, total: items.length, okCount, failed }
}
