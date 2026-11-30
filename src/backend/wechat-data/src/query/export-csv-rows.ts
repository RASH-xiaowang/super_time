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

import { throwIfCancelled } from './zip.ts'
import { queryContacts } from './contacts.ts'
import { queryFavorites } from './favorites.ts'
import { queryFiles } from './files.ts'
import { queryRecords } from './records.ts'
import { queryMoments } from './moments.ts'

/**
 * 联系人导出的表头（`kind === 'contacts'`）。
 *
 * 列设计：以「能和微信界面对上」为准。
 *  显示名  = 备注 > 昵称 > 用户名（界面卡片上显示的就是它）
 *  备注/昵称 分开保留，便于在表格里按备注筛选
 *  首字母/全拼 保留，便于排序与做搜索表
 *  群成员数/群主/所在群 只有对应类目才有值，留空即可
 */
export const CSV_CONTACTS_HEADER: readonly string[] = ['显示名', '备注', '昵称', '微信号', '别名', '企业名称', '类型', '首字母', '全拼', '群成员数', '群主', '所在群']

/** 收藏导出的表头。 */
export const CSV_FAVORITES_HEADER: readonly string[] = ['localId', '类型', '更新时间', '内容', '来源']

/** 文件清单导出的表头（只写索引元数据，不伪装成媒体文件包）。 */
export const CSV_FILES_HEADER: readonly string[] = ['MD5', '文件名', '类目', '大小', '修改时间', '来源月份', '来源会话', '来源用户名']

/** 记录（撤回/转账/…）导出的表头。 */
export const CSV_RECORDS_HEADER: readonly string[] = ['字段']

/** 朋友圈导出的表头。 */
export const CSV_MOMENTS_HEADER: readonly string[] = ['tid', '用户名', '作者', '时间', '内容', '媒体']

/** 隐私体检导出的表头。 */
export const CSV_PRIVACY_HEADER: readonly string[] = ['类别', '会话', '联系人', '企业名称', '时间', '片段']

/**
 * 联系人行源（`category` 与界面页签同口径）。
 * @param decryptedDir - decrypted data root.
 * @param category - 可选分类（friend / group / …）。
 */
export function* contactCsvRows(decryptedDir: string, category?: string): Generator<string[]> {
  const env = queryContacts(decryptedDir, category ? { category } : undefined)
  for (const c of env.contacts) {
    yield [
      c.displayName ?? '',
      c.remark ?? '',
      c.nickName ?? '',
      c.username ?? '',
      c.alias ?? '',
      c.enterpriseName ?? '',
      c.localTypeLabel ?? c.category ?? '',
      c.initial ?? '',
      c.quanPin ?? '',
      c.memberCount != null ? String(c.memberCount) : '',
      c.owner ?? '',
      c.groupName ?? '',
    ]
  }
}

/**
 * 收藏行源。
 * @param decryptedDir - decrypted data root.
 */
export function* favoriteCsvRows(decryptedDir: string): Generator<string[]> {
  const env = queryFavorites(decryptedDir, 5000)
  for (const f of env.favorites) {
    yield [String(f.localId), String(f.type), String(f.updateTime), f.content, f.fromUsr]
  }
}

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
export function* fileCsvRows(decryptedDir: string): Generator<string[]> {
  const PAGE = 500
  let offset = 0
  for (;;) {
    const env = queryFiles(decryptedDir, PAGE, offset)
    for (const f of env.files) {
      yield [
        f.md5,
        f.fileName,
        f.category,
        String(f.fileSize),
        String(f.modifyTime),
        f.sourceMonth ?? '',
        f.sessionName ?? f.sourceTalker ?? '',
        f.sessionUsername ?? f.sourceUsername ?? '',
      ]
    }
    offset += env.files.length
    if (env.files.length === 0 || offset >= env.total) break
  }
}

/**
 * 记录（撤回/转账/…）行源。
 * @param decryptedDir - decrypted data root.
 * @param recordsKind - 记录类目。
 */
export function* recordCsvRows(decryptedDir: string, recordsKind: string): Generator<string[]> {
  const env = queryRecords(decryptedDir, recordsKind, 5000)
  for (const it of env.items) {
    yield Object.values(it).map(v => String(v))
  }
}

/**
 * 朋友圈行源。
 * @param decryptedDir - decrypted data root.
 */
export function* momentCsvRows(decryptedDir: string): Generator<string[]> {
  const env = queryMoments(decryptedDir, 0, 5000)
  for (const m of env.moments) {
    yield [m.tid, m.username, m.author, m.time, m.text, m.media_desc]
  }
}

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
export function* privacyCsvRows(
  categories: ReadonlyArray<{
    label: string
    samples: readonly { username: string; name: string; enterpriseName?: string; time: string; snippet: string }[]
  }>,
): Generator<string[]> {
  for (const c of categories) {
    for (const s of c.samples) {
      yield [c.label, s.username, s.name, s.enterpriseName ?? '', s.time, s.snippet]
    }
  }
}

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
export function* cancellableCsvRows(source: Iterable<string[]>, signal?: AbortSignal): Generator<string[]> {
  for (const r of source) {
    throwIfCancelled(signal)
    yield r
  }
}

/**
 * `exportCsv` 的 kind 是不是这六种之一。
 *
 * 为什么要有：改前是 `if/else if` 链 + 末尾 `throw`，分派与「已知类型集合」是同义重复；
 * 生成器按 kind 查表之后，这个集合就是**唯一**的权威，未知 kind 仍要抛同一个错误。
 */
const KNOWN_KINDS: ReadonlySet<string> = new Set(['contacts', 'favorites', 'files', 'records', 'moments', 'privacy'])

/**
 * 判断 kind 是否受支持。
 * @param kind - 调用方给的导出类型。
 */
export function isExportCsvKind(kind: string): boolean {
  return KNOWN_KINDS.has(kind)
}
