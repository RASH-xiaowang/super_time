/** 同时派生的密钥数（实测收益上限就在 4 路，见模块头）。 */
export declare const KEY_PREFETCH_DEPTH = 4;
/** 预取一个库需要的最小信息。两样都取自**暂存副本**，不碰 raw。 */
export interface PrefetchSource {
    /** 源侧暂存副本（salt 的唯一合法来源；raw 头绝不能用）。 */
    stagedSrc: string;
    /** 该库的 64-hex raw key（all_keys.json 优先，口径同 `decrypt-all.ts`）。 */
    keyHex: string;
}
/** 构造参数。 */
export interface KeyPrefetchOptions<T extends PrefetchSource> {
    /** `wx_key_v4.1` 才真跑 PBKDF2；其它格式与同步口径一致，直接用 raw key。 */
    keyFormat: string;
    /** 预取深度（1 = 退化成逐个 await；用例用它做等价对照）。 */
    depth?: number;
    /** 把第 index 个库的**暂存副本**备好；调用方负责 `stageCopyRetry` 与 mkdir。 */
    stage: (index: number, item: T) => Promise<void>;
    /** 测试注入点：缺省走 libuv 线程池的 `pbkdf2`。 */
    derive?: (rawKey: Buffer, salt: Buffer) => Promise<Buffer>;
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
export declare class DerivedKeyPrefetcher<T extends PrefetchSource> {
    private readonly items;
    private readonly keyFormat;
    private readonly depth;
    private readonly stage;
    private readonly derive;
    private readonly slots;
    /** `dispose` 之后置位：在飞的 KDF 收尾结果不再写回槽位（否则会复活已回收的项）。 */
    private disposed;
    /**
     * @param items - 本轮要解密的全部库（按解密顺序）。
     * @param options - 深度、格式、staging 回调与派生注入点。
     */
    constructor(items: readonly T[], options: KeyPrefetchOptions<T>);
    /**
     * 登记 `index .. index+depth-1`：先把暂存副本备好，再从**副本头**读 salt 起 KDF。
     *
     * 不 await —— 调用方紧接着去解第 index 个库，KDF 与主线程 AES 由此重叠。
     * 幂等：每轮都会把窗口里后面那几个再登记一遍，已登记的直接跳过（不会重复 copy / KDF）。
     * 顺便回收窗口左边的槽位，让内存占用与库总数无关。
     * @param index - 当前要解密的库下标。
     */
    warm(index: number): void;
    /**
     * 起一个槽位的活（stage → salt → KDF），结果写回槽位。
     * @param index - 库下标。
     * @param item - 该库的暂存副本路径与 raw key。
     */
    private start;
    /**
     * 取第 `index` 个库的 AES key（必要时等它的 KDF）。
     * @param index - 库下标。
     * @returns 32 字节密钥（或非 `wx_key_v4.1` 格式下的 raw key）。
     * @throws 该库自己的派生/暂存错误 —— 归属到调用点那个库。
     */
    key(index: number): Promise<Buffer>;
    /**
     * 等窗口里所有在飞的活收尾（成功失败都算）。
     *
     * 收尾时**必须**先等它再清暂存文件：否则一个还在 copy 的库会在清理之后
     * 把半截 `.decrypt_src` 留在快照目录里（下一次「立即解密」会读到它）。
     */
    settle(): Promise<void>;
    /** 丢弃全部槽位；此后 `warm`/`key` 都不再有效（收尾用）。 */
    dispose(): void;
}
