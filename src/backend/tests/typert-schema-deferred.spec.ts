/**
 * ST-5：typert schema **不许**回到 init 的 `await` 链上（2026-11-30 W8）。
 *
 * ## 背景
 *
 * `src/backend/wechat-data/lib/typert.host.js` 是 **187KB** 的生成物，
 * 冷启动实测单次 `import` **27ms**。它只服务一张**影子**校验表 ——
 * 真正强制校验的 `ENFORCED_SCHEMA_METHODS` 目前只有 `deleteTask` 一个方法。
 * 原先它在 `loadBackendRuntime` 的 await 链上无条件加载，于是每一个冷启动都为
 * 一张几乎用不到的表付 27ms，且那 27ms 直接记在「后端 ready」上。
 *
 * ## 这条守卫钉什么
 *
 * 1. `typert.host.js` 的 `import` **只出现在** `createDeferredArgSchemas` 的 `ready()` 里
 *    （也就是延迟载入那条路），不许在 `loadBackendRuntime` 的函数体里再出现一次；
 * 2. 强制名单里的方法在校验前必须 `await ready()` —— 否则 `deleteTask` 会读不到表、
 *    静默失去校验（那比「慢 27ms」严重得多）；
 * 3. 载入失败也要落定（`loading` 不被重置），否则每条强制调用都重试一次 import。
 *
 * 判据是**代码结构**（能数出来的东西），不是耗时 —— 耗时会被机器噪音影响。
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'wechat-host.js'), 'utf8')

/** 取一个具名函数的函数体（按大括号配平，够用且不引 AST 依赖）。 */
function bodyOf(name: string): string {
  const start = SRC.indexOf(`function ${name}(`)
  expect(start, `找不到 ${name} —— 守卫失效了`).toBeGreaterThan(-1)
  const open = SRC.indexOf('{', start)
  expect(open).toBeGreaterThan(-1)
  let depth = 0
  for (let i = open; i < SRC.length; i++) {
    if (SRC[i] === '{') depth += 1
    else if (SRC[i] === '}') {
      depth -= 1
      if (depth === 0) return SRC.slice(open, i + 1)
    }
  }
  throw new Error(`${name} 的大括号没配平`)
}

describe('ST-5 typert schema 的延迟载入', () => {
  it('`typert.host.js` 的 import 只出现一次，且在延迟载入的 ready() 里', () => {
    // 只数**真正的 import 语句**（注释/文档里提到文件名不算）。
    const importLines = SRC.split('\n').filter(
      (line) => /(?:await\s+)?import\(/.test(line) && line.includes('typert.host.js'),
    )
    expect(importLines.length, `import typert.host.js 出现了 ${String(importLines.length)} 次 ⇒ 有人在别处又 await 了一遍`).toBe(1)
    const deferred = bodyOf('createDeferredArgSchemas')
    expect(deferred, '那唯一一处不在 createDeferredArgSchemas 里 ⇒ 优化被回退了').toContain('typert.host.js')
  })

  it('loadBackendRuntime 里不再 await import typert（这是 27ms 的来源）', () => {
    const runtime = bodyOf('loadBackendRuntime')
    const importInRuntime = runtime.split('\n').filter(
      (line) => /(?:await\s+)?import\(/.test(line) && line.includes('typert.host.js'),
    )
    expect(importInRuntime, 'loadBackendRuntime 里又出现了 import typert ⇒ 27ms 回到 init 链上了').toEqual([])
    // 它应该改成走延迟把手。
    expect(runtime, '没接 createDeferredArgSchemas ⇒ 表根本不会载入').toContain('createDeferredArgSchemas')
  })

  it('强制名单的方法在校验前会 await ready()（否则 deleteTask 静默失去校验）', () => {
    // `checkSchema` 那一侧必须能拿到「等表落定」的把手。
    expect(SRC, '没有 ready() 调用点 ⇒ 强制方法可能在表还没载入时就放行').toMatch(/await\s+\w+\.ready\(\)/)
    // 且 ready() 必须幂等（loading 缓存），否则每条调用都 import 一次。
    const deferred = bodyOf('createDeferredArgSchemas')
    expect(deferred, 'ready() 不幂等 ⇒ 每次调用都重试 import').toContain('if (loading !== null) return loading')
  })

  it('载入失败也算落定（不重置 loading）', () => {
    const deferred = bodyOf('createDeferredArgSchemas')
    // catch 里只允许 warn/打点，不允许把 loading 置回 null。
    const catchBlock = deferred.slice(deferred.indexOf('catch'))
    expect(catchBlock, 'catch 里把 loading 置回 null ⇒ 每条强制调用都重试 27ms').not.toMatch(/loading\s*=\s*null/)
    expect(catchBlock, 'catch 里没有落定打点 ⇒ 分不清「没载入」和「载入失败」').toContain('typert-schema')
  })
})
