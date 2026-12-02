/**
 * 变异登记 · **定时任务的两条语义**（2026-11-29）。
 *
 * 这一批守的是定时任务落地时最容易被"顺手改回去"的两处 —— 它们都不影响
 * "能不能跑通"，所以单测全绿时也看不出来，只有专门盯住才拦得住：
 *
 *   M852 把定时任务的来源写回 `manual` ⇒ 消息列表里分辨不出「人到点写的」
 *        与「机器到点写的」，下游台账与排查对不上账；
 *   M853 到点执行后不再推投递 ⇒ 记录落成 pending 就一直停在那儿，用户看到的
 *        是「定时任务到点了，但消息一直不发出」。
 *
 * 判据都在 `scheduled-jobs-run.spec.ts`：前者的断言直接读库里的 `source` 列，
 * 后者断言「后台执行结束会触发一次消息列表投递」（由 gateway 层单飞调度器接住）。
 *
 * @module mutations-registry/batch3zf
 */
export const MUTATIONS_BATCH3ZF = [
  {
    id: 'M852-scheduled-record-source-manual',
    why: '把定时任务的入口退回「按 manual 落库」⇒ 面板与下游台账里，机器到点写的记录冒充人工操作，排查时对不上账；`scheduled-jobs-run.spec.ts` 的「来源是 schedule，不是 manual」用例直接读库里的 source 列。',
    file: 'src/backend/wechat-data/src/query/message-list-store-records.ts',
    from: "  return insertOutboundRecord(decryptedDir, input, 'schedule')",
    to: "  return insertOutboundRecord(decryptedDir, input, 'manual')",
    spec: 'src/backend/wechat-data/tests/scheduled-jobs-run.spec.ts',
  },
  {
    id: 'M853-scheduled-once-not-disabled',
    why: '只跑一次的任务执行成功后不停用 ⇒ 第二天同一分钟它还会再跑一遍，用户会收到重复内容；`scheduled-jobs-run.spec.ts` 的「只跑一次的任务会自己停用」用例盯 enabled 位。',
    file: 'src/backend/wechat-data/src/query/scheduled-jobs-run.ts',
    from: "    markScheduledJobRun(decryptedDir, job.id, 'ok', '', job.repeat === 'once')",
    to: "    markScheduledJobRun(decryptedDir, job.id, 'ok', '', false)",
    spec: 'src/backend/wechat-data/tests/scheduled-jobs-run.spec.ts',
  },
]
