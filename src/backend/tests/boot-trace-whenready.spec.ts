/**
 * ST-11：`whenReady` → `createWindow()` 之间必须有启动打点（2026-11-30 W8）。
 *
 * ## 背景
 *
 * 主进程的 `bootT0` 是 `bootstrap()` 里才置零的（`backend-supervisor.js:520`），
 * `bootTrace('main:spawn-called')` 也在 `start()` 内 —— 于是 **`whenReady` 到
 * `createWindow()` 这整段没有任何起点时间戳**，只有窗口的 `ready-to-show` 事后可见。
 *
 * 那段里有 240 行同步装配：`installSessionHardening` / `protocol.handle` /
 * 13 个 `register*Ipc` / `createWechatOcrService` / `createWechatImageAiService` /
 * `createRemoteAccessServer` / `createUpdateServiceSafe` / `createAppBroker` +
 * `appBroker.start()` / `createAppHost`。require 部分本机实测 **21ms**，
 * 而 `appBroker.start()` / `createAppHost()` 与「让窗口出现」**零耦合**却排在它前面。
 *
 * ## 这条 spec 钉什么
 *
 * 不是「有日志」，而是三条**结构**事实：
 * 1. `whenready` 打点在 `whenReady` 回调的**开头**（在 `installSessionHardening` 之前）；
 * 2. `ipc-ready` 打点在 `createWindow()` **紧邻之前**；
 * 3. 打点受 `SUPERTIME_BOOT_TRACE=1` 门控（默认关闭，不在热路径上拼字符串）。
 *
 * 另外钉住「格式与后端那份一致」，否则两份日志没法按时间线拼起来读。
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..', '..')
const MAIN = readFileSync(join(ROOT, 'main.js'), 'utf8')

/** 一行在文件里的字符偏移，找不到返回 -1。 */
function at(needle: string): number {
  return MAIN.indexOf(needle)
}

describe('ST-11 whenReady → createWindow 的启动打点', () => {
  it('有 whenready 与 ipc-ready 两条打点', () => {
    expect(at("bootMark('whenready')"), '缺 whenready 打点 ⇒ 这一段没有起点时间戳').toBeGreaterThan(-1)
    expect(at("bootMark('ipc-ready')"), '缺 ipc-ready 打点 ⇒ 量不出这一段的总长').toBeGreaterThan(-1)
  })

  it('whenready 在 installSessionHardening **之前**（否则漏掉最早那段装配）', () => {
    const mark = at("bootMark('whenready')")
    const hardening = MAIN.indexOf('installSessionHardening(session.defaultSession')
    expect(hardening, '找不到 installSessionHardening 调用点').toBeGreaterThan(-1)
    expect(mark, 'whenready 打点晚于 installSessionHardening ⇒ 少量了一段').toBeLessThan(hardening)
  })

  it('ipc-ready 紧邻 createWindow() **之前**', () => {
    const mark = at("bootMark('ipc-ready')")
    // 首个顶层 `createWindow();` 调用（不是 `function createWindow()` 定义）。
    const call = MAIN.indexOf('\n  createWindow();')
    expect(call, '找不到 createWindow() 调用点').toBeGreaterThan(-1)
    expect(mark, 'ipc-ready 在 createWindow 之后 ⇒ 量的是「窗口已经开始建」而不是「装配完了」').toBeLessThan(call)
    // 且两者之间不该夹别的语句（只允许注释与空行）—— 否则这个读数就不是「装配结束」。
    // 切片从打点那一行的**行尾**开始（`indexOf` 会停在 `)` 之后，留下行尾的 `;`）。
    const markLineEnd = MAIN.indexOf('\n', mark)
    const between = MAIN.slice(markLineEnd, call)
    const statements = between.split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('//'))
    expect(statements, `打点与 createWindow 之间夹了语句：\n${statements.join('\n')}`).toEqual([])
  })

  it('打点受 SUPERTIME_BOOT_TRACE=1 门控（默认关闭，不在热路径拼字符串）', () => {
    expect(MAIN, '没有环境变量门控 ⇒ 每次启动都拼字符串').toContain("process.env.SUPERTIME_BOOT_TRACE !== '1'")
  })

  it('日志格式与 backend-supervisor 那份一致（否则两份日志拼不起来）', () => {
    expect(MAIN, '前缀不是 [boot-phase] main: ⇒ 与后端那份对不齐').toContain("'[boot-phase] main:' + label + ' t='")
    // 后端那份的格式作为对照，钉在这里，改任一边都能被发现。
    const SUP = readFileSync(join(ROOT, 'src', 'backend', 'backend-supervisor.js'), 'utf8')
    expect(SUP, '后端那份的前缀变了 —— 两份日志会对不齐').toContain("'[boot-phase] main:' + label + ' t='")
  })
})
