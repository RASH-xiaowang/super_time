/**
 * 接线守卫：定时任务写完消息列表之后，**必须有人叫醒投递**。
 *
 * 为什么这条要单独守：定时任务的「发消息」这一路是**只写不投**的 ——
 * `runScheduledJob` 把正文插进 `message_list_records`（状态 pending），
 * 真正的出网由 `scheduleMessageListDispatch()` 那一批完成。谁都可以让
 * 「插一条记录」跑通，却很容易漏掉后面那句 `void this.scheduleMessageListDispatch()`；
 * 漏了以后**所有单测仍然全绿**（库里的行是对的、字段也是对的），只有用户会看到
 * 「到点了，消息一直不发出」。
 *
 * 这个仓库没有组件级 DOM 环境（见 docs/CONTRIBUTING §7），这类「A 改了之后
 * 有没有人叫 B」的事实只能用源码接线来钉 —— 与 `remote-image-wiring.spec.ts`
 * 同一做法。判据不钉具体行号，只要求：两个入口（立即运行 / 后台到点）在读得到
 * 的那段代码里都出现 `scheduleMessageListDispatch`。
 *
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const GATEWAY = join(ROOT, 'src', 'backend', 'wechat-data', 'src', 'gateway-taskcenter.ts')

/** 取一个方法体：从签名所在行到下一个顶格 `}`（本仓方法体都按两格缩进）。 */
function methodBody(source: string, signature: string): string {
  const start = source.indexOf(signature)
  expect(start, `找不到方法签名：${signature}`).toBeGreaterThanOrEqual(0)
  const end = source.indexOf('\n  }\n', start)
  return source.slice(start, end === -1 ? source.length : end)
}

describe('定时任务 → 消息列表投递的接线', () => {
  const source = readFileSync(GATEWAY, 'utf8')

  it('后台到点执行会推一次投递', () => {
    const body = methodBody(source, 'protected override async runScheduledJobsBackground()')
    // 光发事件不够：事件只让面板刷新，投递要靠这个调度器真的去取 pending。
    expect(body, 'runScheduledJobsBackground 里必须调 scheduleMessageListDispatch，否则记录永远停在 pending')
      .toContain('scheduleMessageListDispatch')
  })

  it('「立即运行」发消息这一类也会立刻推一次投递', () => {
    const body = methodBody(source, '@Remote(\'runScheduledJobNow\')')
    expect(body, 'runScheduledJobNow 里必须调 scheduleMessageListDispatch')
      .toContain('scheduleMessageListDispatch')
    // 触发任务那一路走的是 dispatchTaskCallback，不该再叫消息列表投递 ——
    // 所以这一句必须挂在 `kind === 'message'` 的分支上，不是无条件调用。
    expect(body, '投递只在发消息这一类上叫，触发任务走它自己的回调')
      .toContain("job.kind === 'message'")
  })

  it('生成正文读宿主上下文上的模型，不读网关实例自己', () => {
    const body = methodBody(source, 'private scheduleRunDeps()')
    expect(body, '模型选择必须来自 this._ctx，否则已配置的大模型也会被报成没有').toContain('this._ctx')
    expect(body, '不能再从网关实例上取 agentDefaultModel').not.toContain('host.agentDefaultModel')
  })
})
