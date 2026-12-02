// @vitest-environment node
/**
 * W2-8.2 的接线判据 —— **补行为判据的盲区**。
 *
 * ## 为什么还需要这一层
 *
 * `export-cancel-82.spec.ts` 是行为判据（真造 2600 行、真并发取消、真验没有半成品）。
 * 它能钉住「取消会发生」，但**钉不住检查点的位置**，实测三个变异对着它全绿：
 *
 *   ① 去掉「写盘前」那次取消检查 ⇒ 仍绿 —— 因为取消是从**第一条进度事件**触发的，
 *      而那条事件在拼行之前就已经发了，逐行检查照样拦得住；
 *   ② 去掉年报**扫描里**的取消检查点 ⇒ 仍绿 —— 因为 `exportAnnualReport` 在调
 *      `queryAnnualReport` **之前**与**之后**各查了一次，扫描里那次去掉不影响结果；
 *   ③ 把 `throwIfCancelled` 换成 `throw new Error('操作已取消')` ⇒ 仍绿 ——
 *      因为被换掉的是**第一处**，后面几处还在抛 `CancelledError`。
 *
 * 三条都是「别的地方还兜着」，所以行为判据看不出来。这类只能按**接线**钉。
 * @module export-cancel-82-wiring
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const FLOWS = fileURLToPath(new URL('../src/query/export-flows.ts', import.meta.url))
const ANNUAL = fileURLToPath(new URL('../src/query/annual-report.ts', import.meta.url))
const REMOTES = fileURLToPath(new URL('../src/remotes/export.ts', import.meta.url))
const OPS = fileURLToPath(new URL('../src/gateway-export-ops.ts', import.meta.url))
const flows = readFileSync(FLOWS, 'utf8')
const annual = readFileSync(ANNUAL, 'utf8')
const remotes = readFileSync(REMOTES, 'utf8')
const ops = readFileSync(OPS, 'utf8')

/** 取某个函数体（从它的定义行到下一个顶格 `}`）。 */
function bodyOf(src: string, sig: string): string {
  const at = src.indexOf(sig)
  expect(at, '找不到：' + sig).toBeGreaterThan(-1)
  // 按行切，不能按 `\n}` 找边界 —— 这些源文件是 CRLF，
  // 那样会把整个文件后半段都算进来（第一版就这么把 finishStreamJob 数成了 8 次）。
  const startLine = src.slice(0, at).split(/\r?\n/).length
  const all = src.split(/\r?\n/)
  const indent = /^[ \t]*/.exec(all[startLine - 1] ?? '')?.[0] ?? ''
  const out = [all[startLine - 1]]
  for (let i = startLine; i < all.length; i += 1) {
    // 对象字面量里的方法收尾是 `},` 而不是 `}` —— 两种都要认，
    // 否则会一路扫到文件末尾（第一版就这么把 finishStreamJob 数成了 8 次）。
    if (all[i] === indent + '}' || all[i] === indent + '},') { out.push(all[i]); break }
    out.push(all[i])
  }
  return out.join('\n')
}

describe('W2-8.2 exportCsv 的检查点位置', () => {
  const body = bodyOf(flows, 'export async function exportCsv(')
  const checks = body.match(/throwIfCancelled\(ctrl\?\.signal\)/g) ?? []

  /**
   * 2026-11-30（W6 分块化）：拼行循环搬到了 `export-csv-rows.ts`（`export-flows.ts`
   * 撞 1000 行棘轮），所以「循环长什么样」要在那份里看。判据的本意没变：
   * **每个拼行分支都能停**。函数体里数 8 处检查仍然是这一条的主判据。
   */
  const rowsSrc = readFileSync(fileURLToPath(new URL('../src/query/export-csv-rows.ts', import.meta.url)), 'utf8')

  it('每个拼行分支都有一处取消检查（七种导出类型一个都不能少）', () => {
    // contacts / favorites / files / records / moments / privacy 六个分支 + 函数开头 + 写盘前 = 8。
    expect(checks.length, '取消检查点比预期少 ⇒ 有某条导出路径停不下来').toBe(8)
    // 六个分支逐个确认：分支里有取消检查，且它套着该分支的行源。
    // privacy 是最后的 `else` 兜底（`isExportCsvKind` 已在前面把未知值挡掉），标记与其余五条不同。
    const branches: ReadonlyArray<[string, string]> = [
      ["if (kind === 'contacts') {", 'contactCsvRows'],
      ["} else if (kind === 'favorites') {", 'favoriteCsvRows'],
      ["} else if (kind === 'files') {", 'fileCsvRows'],
      ["} else if (kind === 'records') {", 'recordCsvRows'],
      ["} else if (kind === 'moments') {", 'momentCsvRows'],
      ['CSV_PRIVACY_HEADER', 'privacyCsvRows'],
    ]
    for (const [marker, source] of branches) {
      const i = body.indexOf(marker)
      expect(i, '导出分支不见了：' + marker).toBeGreaterThan(-1)
      const seg = body.slice(i, i + 420)
      expect(seg, '这个分支里没有取消检查 ⇒ 几万行的那几种 CSV 停不下来：' + marker).toContain('throwIfCancelled(ctrl?.signal)')
      expect(seg, '这个分支没有接上自己的行源：' + marker).toContain(source)
    }
    // 行源本身在 `export-csv-rows.ts` 里，逐条确认六个生成器都还在。
    for (const fn of ['contactCsvRows', 'favoriteCsvRows', 'fileCsvRows', 'recordCsvRows', 'momentCsvRows', 'privacyCsvRows']) {
      expect(rowsSrc, '行源生成器不见了：' + fn).toContain('export function* ' + fn + '(')
    }
    // `files` 是唯一要翻页的一条：翻页循环必须还在（少翻一页就是静默丢数据）。
    const files = rowsSrc.indexOf('export function* fileCsvRows(')
    expect(files, '文件清单行源不见了').toBeGreaterThan(-1)
    expect(rowsSrc.slice(files, files + 900), '文件清单分页没有翻页').toContain('offset += env.files.length')
  })

  it('写盘前那一道必须在（取消 ⇒ 一个字节都不落盘）', () => {
    const i = body.indexOf('const csvDenial = writeDenialReason(')
    expect(i).toBeGreaterThan(-1)
    const before = body.slice(Math.max(0, i - 400), i)
    expect(before, '写盘前没有取消检查').toContain('throwIfCancelled(ctrl?.signal)')
  })

  it('进度两段都有：collect 的收尾是「行数 = 总行数」，write 是 0/1 → 1/1', () => {
    expect(body).toContain("ctrl?.onProgress?.({ phase: 'collect', done: 0, total: 0 })")
    // 分块化之后行数不再是 `rows.length`（数组没了），而是消费时累计的 `rows` 计数。
    // 判据本意不变：collect 的收尾必须「done === total === 实际行数」。
    expect(body).toMatch(/phase: 'collect', done: rows, total: rows/)
    expect(body).toContain("ctrl?.onProgress?.({ phase: 'write', done: 0, total: 1 })")
    expect(body).toContain("ctrl?.onProgress?.({ phase: 'write', done: 1, total: 1 })")
    // 防空转：那个 `rows` 必须是**写盘后**的累计值，不能是 0。
    expect(body, 'collect 收尾上报了 0 行').not.toMatch(/phase: 'collect', done: 0, total: 0 \}\)\r?\n  reportProgress/)
  })
})

describe('W2-8.2 exportAnnualReport 的检查点位置', () => {
  const body = bodyOf(flows, 'export async function exportAnnualReport(')

  it('扫描**之前**与**之后**各查一次取消', () => {
    expect(body.indexOf("phase: 'collect', done: 0, total: 0")).toBeGreaterThan(-1)
    const i = body.indexOf('queryAnnualReport(')
    const after = body.slice(i, i + 400)
    expect(after, '扫描刚回来那一道取消检查没了 ⇒ 用户在这几毫秒里点停止仍会落盘').toContain('throwIfCancelled(ctrl?.signal)')
  })

  it('写盘前再查一次，且 write 进度 0/1 → 1/1', () => {
    const i = body.indexOf('writeFileAtomicSync(path, content)')
    expect(i).toBeGreaterThan(-1)
    const seg = body.slice(Math.max(0, i - 300), i + 200)
    expect(seg).toContain('throwIfCancelled(ctrl?.signal)')
    expect(seg).toContain("phase: 'write', done: 0, total: 1")
    expect(seg).toContain("phase: 'write', done: 1, total: 1")
  })

  it('ctrl 透传进 queryAnnualReport（否则扫描里那份根本收不到）', () => {
    expect(body).toContain('queryAnnualReport(decryptedDir, year, ctrl)')
  })
})

describe('W2-8.2 年报扫描内部', () => {
  it('取消与进度挂在**让出点**上（那一大坨 CPU 重活的天然边界）', () => {
    const i = annual.indexOf('await yieldToLoop()')
    expect(i).toBeGreaterThan(-1)
    const seg = annual.slice(i, i + 400)
    expect(seg, '让出点之后没有取消检查').toContain('throwIfCancelled(ctrl?.signal)')
    expect(seg, '让出点之后没有进度上报').toMatch(/onProgress\?\.\(\{ phase: 'collect'/)
  })

  it('ctrl 从 queryAnnualReport 一路透到 computeAnnualReport', () => {
    expect(annual).toContain('computeAnnualReport(decryptedDir, year, ctrl)')
    expect(annual).toMatch(/async function computeAnnualReport\(decryptedDir: string, year: number, ctrl\?: StreamControl\)/)
  })

  it('取消在 loader **内部**抛 ⇒ 缓存不会写（半张年报进缓存 = 接下来 60 秒都拿到残缺的）', () => {
    const i = annual.indexOf('cachedBySigAsync(')
    expect(i).toBeGreaterThan(-1)
    const seg = annual.slice(i, i + 300)
    expect(seg).toContain('computeAnnualReport(decryptedDir, year, ctrl)')
  })
})

describe('W2-8.2 gateway 接线', () => {
  it('两条入口都经 withStreamJob 传 streamControl，并在成功/失败两条路径上按本轮 token 结算', () => {
    // withStreamJob 是模块级助手：成功与异常都必须收尾，而且要把本轮 token 传回去，
    // 否则复用同一个 jobId 时旧任务晚到的 finish 会误伤新任务。
    expect(remotes).toContain('rc.streamControl(jobId)')
    const helper = bodyOf(remotes, 'async function withStreamJob<T>')
    expect(helper).toContain('rc.finishStreamJob(jobId, undefined, ctrl.jobToken)')
    expect(helper).toContain('rc.finishStreamJob(jobId, message, ctrl.jobToken, isCancelMessage(message))')
    const ar = bodyOf(remotes, 'async exportAnnualReport(')
    expect(ar).toContain('withStreamJob(rc, normalizeJobId(options?.jobId)')
    expect(ar, '年报的失败路径没清在飞槽').toContain("failStreamJob(rc, normalizeJobId(options?.jobId), 'export_annual_report'")
    const csv = bodyOf(remotes, 'async exportCsv(')
    expect(csv).toContain('withStreamJob(rc, normalizeJobId(options?.jobId)')
    expect(csv, 'CSV 的失败路径没清在飞槽').toContain("failStreamJob(rc, normalizeJobId(options?.jobId), 'export_csv'")
  })

  it('@Remote 契约上确实有 jobId（没有它前端连取消都发不出来）', () => {
    expect(ops).toMatch(/async exportAnnualReport\(options: \{[^}]*jobId\?: string/)
    expect(ops).toMatch(/async exportCsv\(options: \{[^}]*jobId\?: string/)
    expect(remotes).toMatch(/async exportAnnualReport\(options: \{[^}]*jobId\?: string/)
    expect(remotes).toMatch(/async exportCsv\(options: \{[^}]*jobId\?: string/)
  })
})
