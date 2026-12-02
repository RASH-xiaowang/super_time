/**
 * `overview` 的**返回契约按数据来源拆成两半**（2026-11-30 W2）。
 *
 * ## 为什么必须拆
 *
 * `queryOverview` 的磁盘缓存原本是一份 `{sig, value}`。签名里同时含
 * `session.db` / `message_resource.db` 与 `contact.db` / `sns.db` / `favorite.db`。
 * 实测（`.tmp/perf/w2-ov-bump.mjs`，本机真实数据）：一次**干净 WAL checkpoint**
 * 不会改任何表，却会让 `session.db` 与 `message_resource.db` 的 change counter +1 ——
 * 而这两处在每次启动的实时同步里都会落地一次。于是**整份**缓存每次启动必然失效，
 * 连那半份「只依赖 contact / sns」的结果（约占冷跑的 1/2，见 README 的实测表）也被一起作废。
 *
 * 拆成两份缓存不是「多存一份」，而是让**两个失效时钟各自独立**：
 * 只有真正读了 session / resource 的那一半才会跟着它们失效。
 *
 * ## 为什么放在独立模块
 *
 * `gateway-read.ts` 要拿 `OverviewResult` 做返回类型、`overview.ts` 要拿它做实现，
 * 两边都从 `overview.ts` 取类型在 ESM 下没问题，但类型与实现同居一个文件时
 * 「改契约」和「改算法」会被迫同进同出。这里的约束只有一条：
 * **本文件不许 import 任何查询实现**（`module-cycle-guard` 零容忍）。
 *
 * @module query/overview-types
 */

/**
 * 资源库按类型聚合出来的一行（`MessageResourceDetail` 的 GROUP BY 产物）。
 *
 * 为什么在这里**重写一份**而不是 `import type` 顶层 `types-insights.ts`：
 * M24 分层门禁只允许跨层边是白名单里的项（`layer-direction.spec.ts`），
 * `query/**` → 顶层 `types-*.ts` 不是。而这几个字段与 `OverviewSnapshot` 里的同名类型
 * 是结构化兼容的 —— `gateway-read.ts` 把它当 `OverviewSnapshot` 返回，由 TS 结构类型保证，
 * 不需要共享同一个声明。
 */
export interface StorageCategory {
  label: string
  count: number
  size: number
}

/** 朋友圈作者榜的一行（Top 20，显示名已按通讯录口径解析过）。 */
export interface MomentsAuthorStat {
  username: string
  name: string
  enterpriseName?: string
  posts: number
}

/**
 * 「稳定半份」：输出里**只依赖 contact / sns / favorite / emoticon** 的那部分。
 *
 * 这四类库的 WAL checkpoint 不改变 change counter（本机实测，见 `meta.ts`
 * `stableFileSigOf` 的注释），所以这半份能跨启动命中，不受 session / resource 抖动影响。
 */
export interface OverviewStableHalf {
  groups: number
  contacts: number
  official: number
  moments: number
  favorites: number
  emoticons: number
  moments_authors: MomentsAuthorStat[]
}

/**
 * 「易变半份」：输出里依赖 `session.db` / `message/message_*.db` /
 * `message_resource.db` 的那部分。这三处每次启动都会自增 change counter（实测），
 * 所以这半份本来就不可能跨启动复用 —— 拆出来只是**不让它拖累另一半**。
 */
export interface OverviewVolatileHalf {
  sessions: number
  revoked: number
  storage: { total_size: number; total_count: number; categories: StorageCategory[] }
}

/**
 * 对外契约：与拆分前的 `OverviewResult` **逐字段完全相同**（字段名、顺序、默认值）。
 *
 * 顺序也是契约的一部分 —— `JSON.stringify` 的字节序会进 `sig-disk-cache` 的文件，
 * 也让「逐字段等价」的 diff 能直接对字节比较。
 */
export interface OverviewResult extends OverviewStableHalf, OverviewVolatileHalf {}

/**
 * 把两半拼成对外契约。
 *
 * 为什么是**显式列字段**而不是 `{ ...stable, ...volatile }`：对象字面量的键序是拼接顺序，
 * 而两半的字段在 `OverviewResult` 里是交错的（`sessions` 在最前、`groups` 第二）。
 * 展开写法会让输出键序变成「先 stable 全部、后 volatile 全部」，JSON 字节随之改变；
 * 显式列字段则让键序由**这一处**决定，磁盘缓存里存的就是契约本身。
 *
 * @param stable - 只依赖 contact / sns / favorite / emoticon 的那一半。
 * @param volatileHalf - 依赖 session / message / resource 的那一半。
 * @returns 拆分前后逐字段等价的 `OverviewResult`。
 */
export function mergeOverview(stable: OverviewStableHalf, volatileHalf: OverviewVolatileHalf): OverviewResult {
  return {
    sessions: volatileHalf.sessions,
    groups: stable.groups,
    contacts: stable.contacts,
    official: stable.official,
    moments: stable.moments,
    favorites: stable.favorites,
    emoticons: stable.emoticons,
    revoked: volatileHalf.revoked,
    storage: volatileHalf.storage,
    moments_authors: stable.moments_authors,
  }
}
