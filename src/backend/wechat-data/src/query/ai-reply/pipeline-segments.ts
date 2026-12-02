/**
 * 分段读取与结构校验（原 `runner-pipeline.ts` 第 54–167 行）。
 *
 * 单独成文件的理由：`dispatch` 与 `fail` 两条路都要读同一份分段快照，
 * 而校验规则（段数上限、段号连续、首段 id 对齐）一旦分头写就会静默错位。
 *
 * 依赖方向：本文件**不引** `runner-state`，只调 `deps` 与 `notify` 这类注入能力 ——
 * 否则 `runner-state` 与流水线阶段之间会出现值 import 环。
 *
 * @module ai-reply/pipeline-segments
 */
import { CHAT_AI_REPLY_MAX_SEGMENTS } from './segments.ts'
import type {
  ChatAiReplyMessageStatus,
  ChatAiReplyRecordSnapshot,
  ChatAiReplyScanDeps,
  ChatAiReplySegmentSnapshot,
  ChatAiReplyState,
} from './types.ts'
import { errorText } from './runner-recovery.ts'
import type { ChatAiReplyRunRef } from './runner-state.ts'
import { queueEntryOf } from './queue-plan.ts'
import { notifyChatAiReplyRecordUpdated, settleChatAiReplyRun } from './runner-state.ts'

type SegmentReadResult =
  | { ok: true; segments: ChatAiReplySegmentSnapshot[]; grouped: boolean }
  | { ok: false; error: string }

export async function readSegmentsForRun(
  deps: ChatAiReplyScanDeps,
  run: ChatAiReplyRunRef,
  fallback: ChatAiReplyRecordSnapshot,
): Promise<SegmentReadResult> {
  if (deps.listReplySegments === undefined) {
    return {
      ok: true,
      grouped: false,
      segments: [{
        id: run.recordId ?? 0,
        segmentIndex: 1,
        segmentCount: 1,
        status: fallback.status ?? 'pending',
        text: fallback.text ?? '',
        sourceRef: fallback.sourceRef ?? run.sourceRef,
        ...(fallback.error === undefined ? {} : { error: fallback.error }),
        ...(fallback.imageCount === undefined ? {} : { imageCount: fallback.imageCount }),
        ...(fallback.jobId === undefined ? {} : { jobId: fallback.jobId }),
        ...(fallback.attempts === undefined ? {} : { attempts: fallback.attempts }),
        ...(fallback.failureKind === undefined ? {} : { failureKind: fallback.failureKind }),
      }],
    }
  }
  let segments: ChatAiReplySegmentSnapshot[]
  try {
    segments = await deps.listReplySegments(run.sourceRef)
  } catch (e) {
    return { ok: false, error: 'AI 回复分段暂时不可读：' + errorText(e) }
  }
  if (segments.length === 0) {
    return { ok: false, error: 'AI 回复分段记录暂时不可读或不存在' }
  }
  if (segments.length > CHAT_AI_REPLY_MAX_SEGMENTS) {
    return { ok: false, error: 'AI 回复分段数超过安全上限' }
  }
  const count = segments[0]?.segmentCount ?? 0
  if (count !== segments.length
    || segments.some((segment, index) =>
      segment.segmentIndex !== index + 1 || segment.segmentCount !== count)
    || segments[0]?.id !== run.recordId) {
    return { ok: false, error: 'AI 回复分段记录结构不完整，已停止自动发送' }
  }
  return {
    ok: true,
    segments,
    grouped: segments.length > 1,
  }
}

export interface SegmentProblem {
  index: number
  error: string
  uncertain: boolean
}

export function segmentProblemOf(
  segments: ChatAiReplySegmentSnapshot[],
): SegmentProblem | null {
  // Uncertain delivery takes precedence over ordinary failures; preserve the first segment.
  const uncertain = segments.find(segment => segment.status === 'dispatching' || segment.status === 'sent_unconfirmed')
  if (uncertain !== undefined) return {
    index: uncertain.segmentIndex,
    uncertain: true,
    error: uncertain.error ?? '消息已进入投递但结果无法确认，请人工核对后处理',
  }
  const failed = segments.find((segment) => segment.status === 'failed')
  return failed === undefined
    ? null
    : {
        index: failed.segmentIndex,
        uncertain: false,
        error: failed.error ?? 'AI 回复分段发送失败',
      }
}

export async function failSegmentsAfter(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
  segments: ChatAiReplySegmentSnapshot[],
  failedIndex: number,
  error: string,
  failureKind?: string,
): Promise<void> {
  const laterPending = segments.filter((segment) =>
    segment.segmentIndex > failedIndex && segment.status === 'pending')
  if (laterPending.length === 0) return
  const detail = '第 ' + String(failedIndex) + ' 段未发送成功，后续分段已取消：' + error
  try {
    const result = await deps.failReplySegmentsAfter?.({
      sourceRef: run.sourceRef,
      segmentIndex: failedIndex,
      error: detail,
      ...(failureKind === undefined ? {} : { failureKind }),
    })
    if (result !== undefined && !result.ok) {
      deps.op('chat_ai_reply', false, result.error ?? '后续分段失败收口未完成')
    }
  } catch (e) {
    deps.op('chat_ai_reply', false, '后续分段失败收口异常：' + errorText(e))
  }
  for (const segment of laterPending) {
    notifyChatAiReplyRecordUpdated(deps, state, segment.id)
  }
}

export function isAcceptedStatus(status: ChatAiReplyMessageStatus): boolean {
  return status === 'success' || status === 'queued' || status === 'running'
}

/**
 * 把分段失败收口成一次「run 失败」。
 *
 * 原在 `runner-pipeline.ts` 的 276–289 行；拆分后 `pipeline-cancel` 与 `pipeline-fail`
 * 都要它，所以随 {@link failSegmentsAfter} 放在同一份里（同一族职责）。
 */
export async function settleSegmentFailure(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
  segments: ChatAiReplySegmentSnapshot[],
  failedIndex: number,
  error: string,
  opDetail: string,
  failureKind?: string,
): Promise<boolean> {
  await failSegmentsAfter(deps, state, run, segments, failedIndex, error, failureKind)
  run.recordOpen = false
  return settleChatAiReplyRun(deps, state, run, 'failed', error, opDetail)
}

/**
 * 把 run 摊成消息列表预约请求（原 `runner-pipeline.ts` 第 355–380 行）。
 *
 * 放在底座而不是 `pipeline-reserve`：`pipeline-cancel` 也要它，而 cancel 与 reserve
 * 之间不能有值 import（会成环）。
 */
export function reservationInputForRun(
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
): Parameters<ChatAiReplyScanDeps['reserveReply']>[0] {
  // 入队规则收在 `queue-plan.ts`：私聊 target=对方（永不发 mention），
  // 群聊 target=提问者（只有批次首条 @ 他）。runner 这里只传原始身份。
  const entry = queueEntryOf({
    chatUsername: state.chatUsername,
    chatName: state.chatName,
    ...(run.anchor.mentionName === undefined ? {} : { mentionName: run.anchor.mentionName }),
    ...(run.anchor.mentionUsername === undefined
      ? {}
      : { mentionUsername: run.anchor.mentionUsername }),
  })
  return {
    chatName: entry.chatName,
    chatUsername: entry.chatUsername,
    targetName: entry.targetName,
    targetUsername: entry.targetUsername,
    // 台账按触发时间倒序展示。若沿用历史消息时间，开启 AI 回复后的
    // pending 记录会被首屏 200 条遮住；原始消息时间仍由 sourceRef 保留。
    triggeredAt: run.now(),
    sourceRef: run.sourceRef,
    note: 'AI 回复 · 生成中',
  }
}

