/**
 * PBKDF2 预取流水线（P4-2，2026-11-30）。**只服务于「整树全量解密」**（`decrypt-all.ts`）。
 *
 * ## 为什么要有预取（实测，不要重做这些测量）
 *
 * 真实数据、27 个库全解密（732 MiB）：
 *   · A 现状（`pbkdf2Sync` 遇到一个算一个）   7,733 ms
 *   · B `await pbkdf2` 且**逐个 await**       8,310 ms（1.022×，反而更慢）
 *   · C `pbkdf2` + **预取 4 路**              5,777 ms（1.339× / −25.3%）
 *
 * 差别**只在预取**：逐个 await 时线程池里永远只有 1 个 KDF 在飞，它与主线程的 AES
 * 解密是串行的 —— 总工作量没变，只多了一次线程池往返，于是略慢。预取之后
 * 「库 i 的 AES 解密」与「库 i+1..i+3 的 PBKDF2」才真正重叠（KDF 纯并发实测 4 路
 * 2.85–3.13×），端到端才吃到那 25%。
 *
 * **收益上限已经吃满**：27 次 KDF 共 1,981–2,001 ms，占 8,076 ms 的 24.5%，单次
 * 72.7–77.8 ms。实测 −25.3% 就是天花板，**不要**为了「再多省一点」去加大深度：
 * 线程池只有 4 个线程，超过 4 路只会和 `copyFile` 抢同一批线程，反而拖慢 AES 那边的
 * 让出节奏。
 *
 * ## ⚠️ salt 只能从「暂存副本」读，不能读 raw 头
 *
 * 主解密路径前面的 `stageCopyRetry` 不是可有可无的：它要处理「raw 库正被微信写入」的
 * 快照一致性。先读 raw 头、再 stageCopy，这两步之间文件可能已经被 checkout 过 ——
 * salt 一换代，派生出来的就是一把**解不开这份副本**的密钥，产物整库乱码（而 `decryptPage`
 * 会给页 1 无条件贴魔数，光看头部还查不出来，见 `sync.ts#plausibleSqliteHeader` 的注释）。
 *
 * 所以这里的顺序被钉死成：
 *
 *     stageCopy(i) → readPrefix(暂存副本, 16) → pbkdf2(…)
 *
 * 用例 `decrypt-key-prefetch.spec.ts` 用「raw 头与暂存副本放**不同的** salt」把这条
 * 判据钉住：实现一旦改回读 raw 头，那条必红。
 *
 * ## 失败归属
 *
 * 预取是**提前**干的活，但失败必须记在**拥有它的那个库**头上：`decryptAllDbs` 的语义是
 * 「单个库失败不中断整棵树」。所以每个槽位自己吸收 rejection（`settled` 永远不 reject），
 * 只在调用方 `key(i)` 取第 i 个库的密钥时才把那个错误抛出来 —— 抛点仍在第 i 个库的
 * try 里，`failed` 里的 `db`/`error` 与改动前逐字一致。
 *
 * @module query/decrypt-key-prefetch
 */
import { pbkdf2 } from 'node:crypto'
import { PBKDF2_ITERS, SALT_SZ, readPrefix } from './sqlcipher-page.ts'

/** 同时派生的密钥数（实测收益上限就在 4 路，见模块头）。 */
export const KEY_PREFETCH_DEPTH = 4

/** 预取一个库需要的最小信息。两样都取自**暂存副本**，不碰 raw。 */
export interface PrefetchSource {
  /** 源侧暂存副本（salt 的唯一合法来源；raw 头绝不能用）。 */
  stagedSrc: string
  /** 该库的 64-hex raw key（all_keys.json 优先，口径同 `decrypt-all.ts`）。 */
  keyHex: string
}

/** 构造参数。 */
export interface KeyPrefetchOptions<T extends PrefetchSource> {
  /** `wx_key_v4.1` 才真跑 PBKDF2；其它格式与同步口径一致，直接用 raw key。 */
  keyFormat: string
  /** 预取深度（1 = 退化成逐个 await；用例用它做等价对照）。 */
  depth?: number
  /** 把第 index 个库的**暂存副本**备好；调用方负责 `stageCopyRetry` 与 mkdir。 */
  stage: (index: number, item: T) => Promise<void>
  /** 测试注入点：缺省走 libuv 线程池的 `pbkdf2`。 */
  derive?: (rawKey: Buffer, salt: Buffer) => Promise<Buffer>
}

/** 一个槽位的三种状态。`pending` 里的 `settled` 永远不 reject。 */
type Slot =
  | { state: 'pending'; settled: Promise<void> }
  | { state: 'ready'; key: Buffer }
  | { state: 'failed'; error: Error }

/**
 * 缺省的异步派生：丢给 libuv 线程池，好让主线程继续做 AES。
 *
 * 为什么不用 `promisify(pbkdf2)`：`pbkdf2` 有多个重载，`promisify` 会挑到最后一个，
 * 返回类型退化成 `Promise<Buffer>` 要靠断言才能对上 —— 这里手写一层，顺便给出
 * 「测试可以替换掉它」的注入点。
 * @param rawKey - 32 字节原始密钥。
 * @param salt - 页 1 头 16 字节盐（**来自暂存副本**）。
 * @returns 32 字节 AES-256 密钥。
 */
function deriveViaThreadPool(rawKey: Buffer, salt: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    pbkdf2(rawKey, salt, PBKDF2_ITERS, 32, 'sha512', (err, key) => {
      if (err) reject(err)
      else resolve(key)
    })
  })
}

/**
 * 按键下标预取 PBKDF2 的小流水线。
 *
 * 用法固定成三步（顺序不能变，见模块头的 salt 约束）：
 *
 *     prefetcher.warm(i)          // 备好 i..i+depth-1 的副本并起 KDF（不 await）
 *     const encKey = await prefetcher.key(i)
 *     await fullDecryptFile(...)   // 这期间 i+1..i+3 的 KDF 在别的线程上跑
 */
export class DerivedKeyPrefetcher<T extends PrefetchSource> {
  private readonly items: readonly T[]
  private readonly keyFormat: string
  private readonly depth: number
  private readonly stage: (index: number, item: T) => Promise<void>
  private readonly derive: (rawKey: Buffer, salt: Buffer) => Promise<Buffer>
  private readonly slots = new Map<number, Slot>()
  /** `dispose` 之后置位：在飞的 KDF 收尾结果不再写回槽位（否则会复活已回收的项）。 */
  private disposed = false

  /**
   * @param items - 本轮要解密的全部库（按解密顺序）。
   * @param options - 深度、格式、staging 回调与派生注入点。
   */
  constructor(items: readonly T[], options: KeyPrefetchOptions<T>) {
    this.items = items
    this.keyFormat = options.keyFormat
    this.depth = Math.max(1, options.depth ?? KEY_PREFETCH_DEPTH)
    this.stage = options.stage
    this.derive = options.derive ?? deriveViaThreadPool
  }

  /**
   * 登记 `index .. index+depth-1`：先把暂存副本备好，再从**副本头**读 salt 起 KDF。
   *
   * 不 await —— 调用方紧接着去解第 index 个库，KDF 与主线程 AES 由此重叠。
   * 幂等：每轮都会把窗口里后面那几个再登记一遍，已登记的直接跳过（不会重复 copy / KDF）。
   * 顺便回收窗口左边的槽位，让内存占用与库总数无关。
   * @param index - 当前要解密的库下标。
   */
  warm(index: number): void {
    if (this.disposed) return
    for (const at of this.slots.keys()) {
      if (at < index) this.slots.delete(at)
    }
    const end = Math.min(index + this.depth, this.items.length)
    for (let k = index; k < end; k += 1) {
      const item = this.items[k]
      if (item === undefined || this.slots.has(k)) continue
      this.start(k, item)
    }
  }

  /**
   * 起一个槽位的活（stage → salt → KDF），结果写回槽位。
   * @param index - 库下标。
   * @param item - 该库的暂存副本路径与 raw key。
   */
  private start(index: number, item: T): void {
    const task = (async (): Promise<Buffer> => {
      // ① 副本必须先就位：salt 只从它头 16 字节读。
      await this.stage(index, item)
      const salt = readPrefix(item.stagedSrc, SALT_SZ)
      // 判据与 decrypt-all 原来那一句、同一条文案（既有用例按它断言）。
      if (salt.length < SALT_SZ) throw new Error('文件过小')
      // 密钥缺失也在这里判：放到派生之前，既不白跑一次 KDF，又让错误归属于这个库。
      if (item.keyHex.length !== 64) throw new Error('db_enc_key 缺失')
      const rawKey = Buffer.from(item.keyHex, 'hex')
      if (this.keyFormat !== 'wx_key_v4.1') return rawKey
      return await this.derive(rawKey, salt)
    })()
    // 立刻挂上两个处理器：任何一个槽位失败都不许变成 unhandledRejection
    // （那会让整轮全量解密直接挂掉，而语义要求只是「这个库失败」）。
    const settled = task.then(
      (key) => { if (!this.disposed) this.slots.set(index, { state: 'ready', key }) },
      (e: unknown) => {
        if (this.disposed) return
        this.slots.set(index, { state: 'failed', error: e instanceof Error ? e : new Error(String(e)) })
      },
    )
    this.slots.set(index, { state: 'pending', settled })
  }

  /**
   * 取第 `index` 个库的 AES key（必要时等它的 KDF）。
   * @param index - 库下标。
   * @returns 32 字节密钥（或非 `wx_key_v4.1` 格式下的 raw key）。
   * @throws 该库自己的派生/暂存错误 —— 归属到调用点那个库。
   */
  async key(index: number): Promise<Buffer> {
    const first = this.slots.get(index)
    if (first === undefined) throw new Error('密钥没有被预取（调用方顺序错误）')
    if (first.state === 'pending') await first.settled
    const slot = this.slots.get(index)
    if (slot === undefined) throw new Error('密钥预取槽位被提前回收')
    if (slot.state === 'ready') return slot.key
    if (slot.state === 'failed') throw slot.error
    throw new Error('密钥预取未完成')
  }

  /**
   * 等窗口里所有在飞的活收尾（成功失败都算）。
   *
   * 收尾时**必须**先等它再清暂存文件：否则一个还在 copy 的库会在清理之后
   * 把半截 `.decrypt_src` 留在快照目录里（下一次「立即解密」会读到它）。
   */
  async settle(): Promise<void> {
    const pending: Array<Promise<void>> = []
    for (const slot of this.slots.values()) {
      if (slot.state === 'pending') pending.push(slot.settled)
    }
    await Promise.all(pending)
  }

  /** 丢弃全部槽位；此后 `warm`/`key` 都不再有效（收尾用）。 */
  dispose(): void {
    this.disposed = true
    this.slots.clear()
  }
}
