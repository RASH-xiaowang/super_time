// @vitest-environment node
/**
 * 分片缓存的键**不许**再嵌「每次启动都会变」的库签名。
 *
 * ## 为什么这条要单独守
 *
 * 2026-11-30 实测（`.tmp/perf/measure-insights-shardkey.mjs`，本机真实库）：
 *
 * | 事实 | 数字 |
 * |---|---|
 * | 分片 db 文件 | 13 个 |
 * | 分片内 `Msg_` 表 | 1,027 张 |
 * | 全量重算（13 片 × 68ms） | **886 ms** |
 * | 磁盘分片缓存 | 64 条 / 1.7MB / **7 个不同签名尾** |
 * | 冷启动命中 | **0 / 10 = 0%** |
 *
 * 根因：`shardCacheKey` 原来把 `fileSigOf(session.db)` 拼进**每一条**键里，而
 * `session.db` 每次启动的 WAL checkpoint 都会改变更计数器 ⇒ 整批键不匹配。
 *
 * 而那两个库签名**不参与正确性校验**：命中判定是 `applyCachedShard` 里的
 * `hit.sig !== sig`，那个 `sig` 是分片自己的 `fileSigOf(sh.file)`。库级变化的
 * 保护在 `queryOverviewInsights` 的整份 `sig` 数组里（contact / session / sns /
 * favorite / emoticon / hardlink / message_resource 各一项）。
 *
 * ## 判据
 *
 * ① 源码层面：`shardCacheKey` 的函数体内不许出现 `fileSigOf(` / `stableFileSigOf(`。
 * ② 函数体里不许再出现 `contact.db` / `session.db` 的路径拼接。
 * ③ 函数体里不许出现 `|` 分隔符（那是两个签名的拼接符）。
 * ④ 整份缓存的 `sig` 数组必须仍然包含 7 项 + 分片目录签名 —— 键瘦身后它是
 *    唯一还在守库级变化的地方，删任一项都会让脏数据被复用。
 *
 * ①–③ 是防回归的关键：光断言「键的形状」可能因为函数改名/返回值巧合而通过，
 * 只有直接扫函数体才能咬住「又把签名塞回去了」。
 * @module insights-shard-key-stability
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src', 'query', 'overview-insights.ts')

/** 取出 `shardCacheKey` 的函数体（从声明到下一个行首 `}`）。 */
function shardCacheKeyBody(): string {
  const text = readFileSync(SRC, 'utf8')
  const start = text.indexOf('function shardCacheKey')
  if (start < 0) throw new Error('找不到 shardCacheKey —— 改名了就要同步更新这条 spec')
  const rest = text.slice(start)
  // 函数体结束：从 start 起找第一个行首 `}`（本仓库的函数都不嵌套到列 0）
  const end = rest.search(/\n\}/)
  if (end < 0) throw new Error('找不到 shardCacheKey 的函数体结尾')
  return rest.slice(0, end + 2)
}

describe('insights 分片缓存键的稳定性', () => {
  it('shardCacheKey 的函数体里不许出现文件签名调用（否则每次启动整批失效）', () => {
    const body = shardCacheKeyBody()
    expect(body.includes('fileSigOf('), '键构造里又调了 fileSigOf ⇒ session.db 的 checkpoint 会让整批分片缓存失效（实测 886ms 白烧）').toBe(false)
    expect(body.includes('stableFileSigOf('), '键构造里调了 stableFileSigOf：即便它跨启动稳定，键也不该随任何库文件变化 —— 分片自己的 fileSigOf 已经是命中判据').toBe(false)
  })

  it('函数体里不许再出现 contact.db / session.db 的路径拼接', () => {
    const body = shardCacheKeyBody()
    expect(body.includes("'contact.db'")).toBe(false)
    expect(body.includes("'session.db'")).toBe(false)
  })

  it('键形状是「分片路径#账号」：不含 `|`，用 `#` 分段', () => {
    const body = shardCacheKeyBody()
    expect(body.includes("'|'"), '键里出现 `|` 说明又把两个签名拼进去了').toBe(false)
    expect(body.includes("'#'")).toBe(true)
  })

  it('库级变化的保护仍然在整份缓存的 sig 数组里（不许顺手删掉）', () => {
    const text = readFileSync(SRC, 'utf8')
    // 这是「键瘦身」后唯一还在守库级变化的地方，删任一项都会让脏数据被复用。
    for (const needle of [
      "shardCatalogSig(dec, ['message', 'bizchat'])",
      "fileSigOf(join(dec, 'contact', 'contact.db'))",
      "fileSigOf(join(dec, 'session', 'session.db'))",
      "fileSigOf(join(dec, 'favorite', 'favorite.db'))",
      "fileSigOf(join(dec, 'emoticon', 'emoticon.db'))",
      "fileSigOf(join(dec, 'hardlink', 'hardlink.db'))",
      "fileSigOf(join(dec, 'message', 'message_resource.db'))",
    ]) {
      expect(text.includes(needle), '整份缓存的 sig 少了 `' + needle + '` ⇒ 那一类库变化不再让缓存失效').toBe(true)
    }
  })
})
