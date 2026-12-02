/**
 * 变异登记 · **定时任务的两条语义**（2026-11-29，M852–M854 见 batch3zf）。
 *
 * 这一批守的是「投递这一段接线」：定时任务到点只负责把内容写进消息列表，
 * 真正出网由已配置的 Webhook / 托管应用完成。写完不推，记录就永远停在
 * pending —— 用户看到的是「到点了，但消息一直不发出」，而**单测全绿**：
 * 库里的行是对的，只是没人来取。
 *
 *   M854 后台到点执行后不再调 `scheduleMessageListDispatch` ⇒ pending 积压。
 *
 * 判据 `scheduled-jobs-dispatch.wiring.spec.ts` 读 `gateway-taskcenter.ts` 的
 * 源码接线（这个仓库没有组件级 DOM 环境，接线守卫是这类事实的既有做法）。
 *
 * @module mutations-registry/batch3zg
 */
export const MUTATIONS_BATCH3ZG = [
  {
    id: 'M854-scheduled-dispatch-not-scheduled',
    why: '到点执行后不再推一次消息列表投递 ⇒ 记录落成 pending 就一直停在那儿，用户以为定时任务没生效；判据 scheduled-jobs-dispatch.wiring.spec.ts 要求「改了消息列表之后必须有人叫醒投递」。',
    file: 'src/backend/wechat-data/src/gateway-taskcenter.ts',
    from: '    this.emitMessageListUpdated(ran, 0)',
    to: '    this.emitMessageListUpdated(ran, 0)\n    return',
    spec: 'src/backend/wechat-data/tests/scheduled-jobs-dispatch.wiring.spec.ts',
  },
]
