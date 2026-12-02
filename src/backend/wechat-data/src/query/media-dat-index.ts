/**
 * `msg/attach` 的**图片 `.dat` 索引**（md5 → 候选路径）。
 *
 * ## 为什么要有它
 *
 * `media-image.ts:findDatFiles` 是**同步递归**整棵树（逐层 `existsSync` + `readdirSync`），
 * 零缓存零索引。实测（目录已热）240 文件 0.96ms/张 → 2,8800 文件 **52.81ms/张**；
 * 一屏 30 张就是 0.5–1.6 秒，而且**同一张图第二次请求仍要重走整棵树**。
 * 这里把「每张图扫一遍树」换成「建一次索引 + 查表」。
 *
 * ## 与 `findDatFiles` 的等价性（关键，别「顺手统一口径」）
 *
 * `findDatFiles` 的判据是 `name.startsWith(fileMd5) && name.endsWith('.dat')`
 * —— **大小写敏感的前缀匹配**。而生产上现成的 `groupImageDatsByMd5` 用的是
 * 「下划线前第一段 32 位 hex 且 `i` 标志」的**另一套口径**：它会把 `.DAT` 收进来、
 * 会把大写名与大小写敏感的前缀匹配混为一谈。套用它会让「索引说没有、慢路径说有」
 * 这类偏差悄悄出现，所以这里**按 `findDatFiles` 的原判据自己分组**，
 * 只把「区间内必然等价的那些查询」交给索引，其余一律回落慢路径。
 *
 * 具体：只索引**文件名以小写 32 位 hex 开头且以 `.dat` 结尾**的条目，
 * 也只应答**小写 32 位 hex** 的查询 —— 这两种口径下「按前缀分组」与
 * 「逐个 `startsWith`」的结果集合完全相同。
 *
 * ## 为什么用动态 import 拿收集器
 *
 * `decrypt-images.ts` 已经 import 了 `media-image-async.ts`（为了 `decodeDatBytesAsync`）。
 * 若本模块静态 import 它，就形成 `media-image-async → media-dat-index → decrypt-images →
 * media-image-async` 的值依赖环（`module-cycle-guard` 零容忍）。动态导入不建静态边，
 * 且顺带把「只有真要建索引时才加载批量解密模块」这件事做对了。
 */
import { readdirSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { MD5_SEGMENT } from '../md5.ts'
import { datTierRank, findDatFiles } from './media-image.ts'

/** 只认「小写 32 位 hex 开头」的文件名（与 `findDatFiles` 的小写前缀口径一致）。 */
const LOWER_MD5_PREFIX_RE = new RegExp('^(' + MD5_SEGMENT + ')')

/** 一个 attach 根上的索引；`sig` 是建索引那一刻的目录签名。 */
interface DatIndexEntry {
  /** 目录签名（根 + 各一级子目录的 mtimeNs:size），用来判断索引是否过期。 */
  sig: string
  /** md5 → 该 md5 的 `.dat` 路径（按档位排序，口径同 `groupImageDatsByMd5`）。 */
  byMd5: Map<string, string[]>
  /** 建索引时刻（诊断用）。 */
  at: number
}

/** 进程内索引：键是 attach 根（每个会话一个目录）。 */
const indexes = new Map<string, DatIndexEntry>()
/** 进行中的构建：并发请求共享同一个 Promise，**不会各自建一遍**。 */
const building = new Map<string, Promise<DatIndexEntry | null>>()

/**
 * 目录签名：根 + 各一级子目录的 `mtimeNs:size`。
 *
 * 为什么不是只看根目录：`msg/attach/<hash>/` 下按月份分子目录，新图落在**新的月份目录**里，
 * 根目录 mtime 会变；但同一月份目录里新增文件时根目录未必刷新，而一级子目录会。
 * 用 `mtimeNs`（NTFS 100ns）而不是 `mtimeMs`：毫秒精度下同一毫秒内的两次写入签名相同，
 * 过期索引就会一直回旧结果（本仓在 `meta.ts` 已经为这个坑付过一次学费）。
 * @param attachRoot - `msg/attach/<会话 hash>` 绝对路径。
 * @returns 签名串；读不到目录时为空串（调用方据此判定「索引不可用」）。
 */
function dirSignature(attachRoot: string): string {
  let sig = ''
  try {
    const st = statSync(attachRoot, { bigint: true })
    sig = String(st.mtimeNs) + ':' + String(st.size)
    for (const e of readdirSync(attachRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      try {
        const sub = statSync(join(attachRoot, e.name), { bigint: true })
        sig += '|' + e.name + ':' + String(sub.mtimeNs) + ':' + String(sub.size)
      } catch { /* 目录刚好被删：忽略这一项，签名照样能比 */ }
    }
  } catch {
    return ''
  }
  return sig
}

/**
 * 把 attach 根推导成 `collectImageDatFilesAsync` 需要的「账号原始根」。
 *
 * 收集器固定拼 `msg/attach` 前缀，而调用方给的是**会话子目录**。所以这里切出
 * `…/msg/attach` 之前的部分，让索引覆盖整棵 attach 树，查询时再按前缀过滤回本会话
 * —— 这样不必在别处再写一份遍历（本仓明令「attach 的遍历只有一份实现」）。
 * @param attachRoot - `msg/attach/<会话 hash>`。
 * @returns 账号原始根；路径里没有 `msg/attach` 段时返回空串（调用方回落慢路径）。
 */
function rawRootOf(attachRoot: string): string {
  const marker = sep + join('msg', 'attach')
  const i = attachRoot.lastIndexOf(marker)
  if (i <= 0) return ''
  return attachRoot.slice(0, i)
}

/**
 * 按 `findDatFiles` 的原判据分组：`name.startsWith(md5) && name.endsWith('.dat')`。
 * @param files - 整棵 attach 树的 `.dat` 路径（收集器结果，未排序）。
 * @param attachRoot - 只保留这个会话目录下的条目（收集器给的是整棵树）。
 * @returns md5 → 路径（组内按档位排序，便于调用方直接解码）。
 */
function groupByPrefix(files: readonly string[], attachRoot: string): Map<string, string[]> {
  const prefix = attachRoot.endsWith(sep) ? attachRoot : attachRoot + sep
  const picked: string[] = []
  for (const f of files) {
    if (!f.startsWith(prefix)) continue
    const name = f.slice(f.lastIndexOf(sep) + 1)
    // 与 `findDatFiles` 完全同一条判据（大小写敏感的 `.dat`）。
    if (!name.endsWith('.dat')) continue
    if (!LOWER_MD5_PREFIX_RE.test(name)) continue
    picked.push(f)
  }
  picked.sort((a, b) => datTierRank(a) - datTierRank(b))
  const out = new Map<string, string[]>()
  for (const f of picked) {
    const name = f.slice(f.lastIndexOf(sep) + 1)
    const md5 = LOWER_MD5_PREFIX_RE.exec(name)?.[1] ?? ''
    if (md5 === '') continue
    const bucket = out.get(md5)
    if (bucket) bucket.push(f)
    else out.set(md5, [f])
  }
  return out
}

/**
 * 建（或复用）某个 attach 根的索引；并发调用共享同一个进行中的 Promise。
 * @param attachRoot - `msg/attach/<会话 hash>`。
 * @returns 索引条目；树不存在/推导不出原始根/构建失败时返回 null（调用方回落慢路径）。
 */
export async function indexDatFilesByMd5(attachRoot: string): Promise<Map<string, string[]> | null> {
  const sig = dirSignature(attachRoot)
  if (sig === '') return null // 树不存在：不缓存「空结果」，否则新建目录后永远看不见
  const hit = indexes.get(attachRoot)
  if (hit !== undefined && hit.sig === sig) return hit.byMd5
  const running = building.get(attachRoot)
  if (running !== undefined) {
    const done = await running
    return done === null ? null : done.byMd5
  }
  const rawRoot = rawRootOf(attachRoot)
  if (rawRoot === '') return null
  const task = (async (): Promise<DatIndexEntry | null> => {
    try {
      // 动态导入：避免 media-image-async → 本模块 → decrypt-images → media-image-async 的值依赖环。
      const { collectImageDatFilesAsync } = await import('./decrypt-images.ts')
      const files = await collectImageDatFilesAsync(rawRoot)
      const entry: DatIndexEntry = { sig, byMd5: groupByPrefix(files, attachRoot), at: Date.now() }
      indexes.set(attachRoot, entry)
      return entry
    } catch {
      return null // 构建失败不缓存：下一次请求还能重试，而不是永久钉在降级路径上
    } finally {
      building.delete(attachRoot)
    }
  })()
  building.set(attachRoot, task)
  const done = await task
  return done === null ? null : done.byMd5
}

/**
 * 查某个 md5 的 `.dat` 候选（等价于 `findDatFiles(attachRoot, md5)`）。
 *
 * 三种情况下**回落 `findDatFiles`**，行为与未加索引时完全一致：
 * ① 查询的 md5 不是小写 32 位 hex（索引只对这个口径保证等价）；
 * ② 索引不可用（树不存在 / 构建失败 / 路径推导不出原始根）；
 * ③ 索引里没有这个 md5 —— 慢路径兜底，并顺手把索引标脏重建，
 *    这样「新建文件后目录签名没刷新」这类盲区不会变成「永远查不到」。
 * @param attachRoot - `msg/attach/<会话 hash>`。
 * @param fileMd5 - 图片 md5（生产上来自消息表，恒为小写 32 位 hex）。
 * @returns 候选路径（内容与 `findDatFiles` 相同）。
 */
export async function lookupDatFiles(attachRoot: string, fileMd5: string): Promise<string[]> {
  if (!LOWER_MD5_PREFIX_RE.test(fileMd5) || fileMd5.length !== 32) return findDatFiles(attachRoot, fileMd5)
  const byMd5 = await indexDatFilesByMd5(attachRoot)
  if (byMd5 === null) return findDatFiles(attachRoot, fileMd5)
  const hit = byMd5.get(fileMd5)
  // 回一份拷贝：`findDatFiles` 每次都给新数组，调用方改动结果不该污染索引。
  if (hit !== undefined) return [...hit]
  // miss 才走慢路径：命中是常态（图片存在），miss 本来就是今天的成本，不会更慢。
  const slow = findDatFiles(attachRoot, fileMd5)
  if (slow.length > 0) indexes.delete(attachRoot) // 索引过期 ⇒ 下次请求重建
  return slow
}

/** 测试用：清空索引与进行中的构建（模块级状态，测试之间必须隔离）。 */
export function resetMediaDatIndexForTest(): void {
  indexes.clear()
  building.clear()
}
