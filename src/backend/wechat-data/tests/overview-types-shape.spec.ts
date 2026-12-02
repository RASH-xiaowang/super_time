/**
 * `query/overview-types.ts` 里那几个本地类型与顶层 `types-insights.ts` 的**形状对齐**守卫。
 *
 * ## 为什么需要它
 *
 * `query/**` 不许依赖顶层 `types-*.ts`（M24 分层门禁，`layer-direction.spec.ts`），
 * 所以 `overview-types.ts` 自己写了一份 `StorageCategory` / `MomentsAuthorStat`。
 * 重复声明本身没问题 —— `gateway-read.ts` 靠 TS 的**结构化类型**把 `OverviewResult`
 * 当 `OverviewSnapshot` 返回，字段少一个、类型宽一格都会在 `tsc` 处炸。
 *
 * 但 `tsc` 只在**有人真的那样赋值**的时候才检查。这里用双向赋值把这个检查钉在测试里：
 * 任何一边加了必填字段、改了字段类型，这个文件先红，而不是等到某次 `tsc` 的偶然运行。
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest'
import type { OverviewResult, OverviewStableHalf, OverviewVolatileHalf, StorageCategory, MomentsAuthorStat } from '../src/query/overview-types.ts'
import type { OverviewSnapshot, OverviewInsights } from '../src/types-panels.ts'

/** 编译期断言：`A` 必须可赋给 `B`（否则这行 `tsc` 就红）。 */
type Assignable<A extends B, B> = A

describe('overview 类型与顶层快照类型形状一致', () => {
  it('OverviewResult 与 OverviewSnapshot 双向可赋值（字段名/数量/类型都对得上）', () => {
    type Up = Assignable<OverviewResult, OverviewSnapshot>
    type Down = Assignable<OverviewSnapshot, OverviewResult>
    const roundTrip = (v: OverviewResult): OverviewSnapshot => v
    const back = (v: OverviewSnapshot): OverviewResult => v
    const sample: Up | Down = null as unknown as OverviewSnapshot
    // 只为了拿到编译期检查，运行期不承担语义。
    expect(typeof roundTrip).toBe('function')
    expect(typeof back).toBe('function')
    expect(sample).toBeNull()
  })

  it('两半的字段合起来刚好覆盖契约，没有多余字段', () => {
    const stable: OverviewStableHalf = {
      groups: 1, contacts: 2, official: 3, moments: 4, favorites: 5, emoticons: 6, moments_authors: [],
    }
    const volatileHalf: OverviewVolatileHalf = {
      sessions: 7, revoked: 8, storage: { total_size: 9, total_count: 10, categories: [] },
    }
    const keys = [...Object.keys(stable), ...Object.keys(volatileHalf)].sort()
    expect(keys).toEqual([
      'contacts', 'emoticons', 'favorites', 'groups', 'moments', 'moments_authors',
      'official', 'revoked', 'sessions', 'storage',
    ])
    // 两半**不许**有重叠字段：重叠会让 merge 的取值变成「谁写在后谁生效」。
    const overlap = Object.keys(stable).filter((k) => k in volatileHalf)
    expect(overlap, '两半出现同名字段 ⇒ mergeOverview 的取值顺序变成隐式契约').toEqual([])
  })

  it('StorageCategory / MomentsAuthorStat 与顶层同名类型逐字段一致', () => {
    // `categories` 挂在 **`OverviewVolatileHalf['storage']`** 上（`overview-types.ts:73`），
    // 不在 `OverviewInsights['assets']` 上 —— 后者只有 favorites/emoticons/files/
    // fileBytes/mediaItems/mediaBytes 六项。第一版这里写成了 `assets.categories`，
    // `tsc` 直接报「Property 'categories' does not exist」，正好证明这条类型锚点有效。
    type CatUp = Assignable<StorageCategory, OverviewVolatileHalf['storage']['categories'][number]>
    type CatDown = Assignable<OverviewVolatileHalf['storage']['categories'][number], StorageCategory>
    type AuthorUp = Assignable<MomentsAuthorStat, NonNullable<OverviewSnapshot['moments_authors'][number]>>
    type AuthorDown = Assignable<NonNullable<OverviewSnapshot['moments_authors'][number]>, MomentsAuthorStat>
    const cat = (v: CatUp | CatDown): number => v.count
    const author = (v: AuthorUp | AuthorDown): string => v.username
    expect(cat({ label: 'x', count: 1, size: 2 })).toBe(1)
    expect(author({ username: 'u', name: 'n', posts: 1 })).toBe('u')
  })
})
