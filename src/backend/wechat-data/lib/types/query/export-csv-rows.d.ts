/**
 * `exportCsv`（`export-flows.ts`）各 `kind` 分支的**行源生成器**。
 *
 * 为什么单独一份：`export-flows.ts` 已 919 行、`exportCsv` 单函数 127 行，两个都在
 * 棘轮（`m21-file-size-ratchet.spec.ts` 的 1000 / `function-size-ratchet.spec.ts` 的 250）
 * 的边沿上。把「一行怎么拼」搬出来，`exportCsv` 只留分派与写盘。
 *
 * ## 为什么要有生成器（而不是先 `rows.push` 完再写）
 *
 * 改前每条分支都是「攒满所有行 → `buildCsv` 拼成整份字符串 → 写盘」：峰值 = 行数组 + 整串。
 * 实测最大的一条（`files`，本机 32,060 行）两项同时在内存里 **20.6MB**，拼串 **23.6ms**
 * 是一整段同步阻塞。改成生成器之后，`csvChunks` 一次只持有一块（≈200 行）。
 *
 * ## 逐字节等价是硬约束
 *
 * 这里只产出「行」，拼 CSV 仍走 `csvChunks(header, rows)` —— 与改前的
 * `buildCsv(header, rows)` 是同一个函数家族（`buildCsv` 就是 `csvChunks` 的 join）。
 * `export-csv-chunks-equal.spec.ts` 用 `toBe` 断言拼回去与 `buildCsv` 完全相等。
 *
 * ## 取消不在这里
 *
 * 每个生成器都**不做** `throwIfCancelled`：取消契约是「`exportCsv` 的每个拼行分支里
 * 有一处检查」（见 {@link cancellableCsvRows} 的说明），放在这里会让那一层的粒度
 * 变成「看不见的、在别的文件里」。
 *
 * @module export-csv-rows
 */
/**
 * 联系人导出的表头（`kind === 'contacts'`）。
 *
 * 列设计：以「能和微信界面对上」为准。
 *  显示名  = 备注 > 昵称 > 用户名（界面卡片上显示的就是它）
 *  备注/昵称 分开保留，便于在表格里按备注筛选
 *  首字母/全拼 保留，便于排序与做搜索表
 *  群成员数/群主/所在群 只有对应类目才有值，留空即可
 */
export declare const CSV_CONTACTS_HEADER: readonly string[];
/** 收藏导出的表头。 */
export declare const CSV_FAVORITES_HEADER: readonly string[];
/** 文件清单导出的表头（只写索引元数据，不伪装成媒体文件包）。 */
export declare const CSV_FILES_HEADER: readonly string[];
/** 记录（撤回/转账/…）导出的表头。 */
export declare const CSV_RECORDS_HEADER: readonly string[];
/** 朋友圈导出的表头。 */
export declare const CSV_MOMENTS_HEADER: readonly string[];
/** 隐私体检导出的表头。 */
export declare const CSV_PRIVACY_HEADER: readonly string[];
/**
 * 联系人行源（`category` 与界面页签同口径）。
 * @param decryptedDir - decrypted data root.
 * @param category - 可选分类（friend / group / …）。
 */
export declare function contactCsvRows(decryptedDir: string, category?: string): Generator<string[]>;
/**
 * 收藏行源。
 * @param decryptedDir - decrypted data root.
 */
export declare function favoriteCsvRows(decryptedDir: string): Generator<string[]>;
/**
 * 文件清单行源：逐页产出 hardlink 索引。
 *
 * 页大小与翻页口径必须与改前**一模一样**（`queryFiles(dir, 500, offset)`，翻到空页或
 * `offset >= total` 为止）：`queryFiles` 的外层 SQL 是 `... ORDER BY modify_time DESC
 * LIMIT ? OFFSET ?`，改页大小就会改变分页边界，产物不再是同一个字节序列。
 * 本机真实库 32,060 行 ⇒ 65 页，这是六条分支里唯一「行数要翻页才知道」的一条。
 *
 * @param decryptedDir - decrypted data root.
 */
export declare function fileCsvRows(decryptedDir: string): Generator<string[]>;
/**
 * 记录（撤回/转账/…）行源。
 * @param decryptedDir - decrypted data root.
 * @param recordsKind - 记录类目。
 */
export declare function recordCsvRows(decryptedDir: string, recordsKind: string): Generator<string[]>;
/**
 * 朋友圈行源。
 * @param decryptedDir - decrypted data root.
 */
export declare function momentCsvRows(decryptedDir: string): Generator<string[]>;
/**
 * 隐私体检行源。
 *
 * **同步**：扫描那一半（`queryPrivacyScan`）本来就是 `await` 的，扫描完 `categories`
 * 已经在内存里（改前也是先 await 再双重循环 push）。行源做成同步有两个好处：
 *  ① 与另外五条分支同一个形状 ⇒ `csvChunks` 只认 `Iterable`，不用为它单开异步路；
 *  ② 取消仍由 `exportCsv` 分支里那一层逐行检查，粒度与改前一样。
 *
 * 参数只声明用得到的字段（不复制一份 `PrivacySample`）：`privacy.ts` 没导出那个类型，
 * 手抄一份的失败形态是「它加了字段、这里没跟上」，而两边都照样编译通过。
 *
 * @param categories - 已扫描好的分类结果（由调用方 `await queryPrivacyScan` 拿）。
 */
export declare function privacyCsvRows(categories: ReadonlyArray<{
    label: string;
    samples: readonly {
        username: string;
        name: string;
        enterpriseName?: string;
        time: string;
        snippet: string;
    }[];
}>): Generator<string[]>;
/**
 * 给行源套一层**取消检查**（不改内容、不改块边界）。
 *
 * 为什么这一层必须留在 `exportCsv` 里：取消契约的原话是「**每个拼行分支里**有一处
 * `throwIfCancelled(ctrl?.signal)`」（`export-cancel-82-wiring.spec.ts` 按函数体数，
 * 共 8 处）。行源搬走后，如果这一层也跟着搬走，判据会红 —— 而它红得有道理：
 * 取消粒度是用户能感知的（3.2 万行的 `files` 要能随时停住，不能等整段跑完）。
 *
 * @param source - 行源。
 * @param signal - 取消令牌。
 */
export declare function cancellableCsvRows(source: Iterable<string[]>, signal?: AbortSignal): Generator<string[]>;
/**
 * 判断 kind 是否受支持。
 * @param kind - 调用方给的导出类型。
 */
export declare function isExportCsvKind(kind: string): boolean;
