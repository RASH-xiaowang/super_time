/**
 * 旧任务的取消与收口（原 `runner-pipeline.ts` 第 165–289、382–422 行）。
 *
 * 这里**绝不生成或投递**：从未生成过正文的预约直接删除（这不是失败，不留失败记录），
 * 其余 pending 一律标记失败，防止别的投递入口把旧问题再次发出去。
 *
 * @module ai-reply/pipeline-cancel
 */
import type {
  ChatAiReplyAnchor,
  ChatAiReplyMessageStatus,
  ChatAiReplyScanDeps,
  ChatAiReplySegmentSnapshot,
  ChatAiReplyState,
} from './types.ts'
import { inspectReply } from './runner-recovery.ts'
import { STALE_REPLY_REASON, dropOrFailStaleReservation } from './runner-coalesce.ts'
import {
  type ChatAiReplyRunRef,
  deferChatAiReplyRun,
  failChatAiReplyReservation,
  requireLiveLease,
  settleChatAiReplyRun,
  settleFromRecord,
} from './runner-state.ts'
import { failSegmentsAfter, readSegmentsForRun, reservationInputForRun, settleSegmentFailure } from './pipeline-segments.ts'

function isAcceptedStatus(status: ChatAiReplyMessageStatus): boolean {
  return status === 'success' || status === 'queued' || status === 'running'
}

/**
 * 收口已被会话新消息越过的旧任务。
 *
 * 这里绝不生成或投递：从未生成过正文的预约直接删除（这不是失败，不留失败记录），
 * 其余仍为 pending 的旧预约（含分段）标记失败，防止别的投递入口把旧问题再次发出去；
 * 已成功/已受理的段保留事实并直接收口。
 */
export async function cancelStaleChatAiReplyRun(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
): Promise<boolean> {
  if (run.recordId === undefined) {
    // 旧状态可能只剩 pending 锚点而丢了 recordId。先按同一 sourceRef 做一次
    // 幂等查询/预约，确保旧台账也被收口；否则后台批次仍可能捡到它。
    await requireLiveLease(deps, state, run)
    const reserved = await deps.reserveReply(reservationInputForRun(state, run))
    if (!reserved.ok || reserved.id === undefined) {
      run.recordOpen = false
      return settleChatAiReplyRun(
        deps,
        state,
        run,
        'failed',
        STALE_REPLY_REASON + '；旧回复台账查询失败，请人工核对',
        'stale reply without reservation',
      )
    }
    run.recordId = reserved.id
    run.reservationMade = true
  }
  let record = await inspectReply(deps, run.recordId)
  if (!record.found) {
    run.recordOpen = false
    return settleChatAiReplyRun(
      deps,
      state,
      run,
      'failed',
      STALE_REPLY_REASON + '；原消息列表记录暂不可读',
      'record=' + String(run.recordId) + ' stale; record unreadable',
    )
  }

  const loaded = await readSegmentsForRun(deps, run, record)
  const segments = loaded.ok ? loaded.segments : undefined
  if (segments !== undefined && segments.every((segment) => isAcceptedStatus(segment.status))) {
    run.recordOpen = false
    return settleChatAiReplyRun(
      deps,
      state,
      run,
      'success',
      '',
      'record=' + String(run.recordId) + ' stale but already accepted',
    )
  }

  const pendingSegments = segments?.filter((segment) => segment.status === 'pending') ?? []
  if (record.status === 'pending' || segments === undefined || pendingSegments.length > 0) {
    // 从未生成过正文的预约直接删除（这不是失败）；删不了才退回标失败。
    if (await dropOrFailStaleReservation(deps, state, run, pendingSegments)) return true
    record = await inspectReply(deps, run.recordId)
  }

  if (record.found && record.status === 'pending') {
    run.recordOpen = false
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      STALE_REPLY_REASON + '；旧预约尚未收口，等待下一次重试',
      'record=' + String(run.recordId) + ' stale cancellation retained',
    )
  }
  if (record.found && pendingSegments.length === 0 && isAcceptedStatus(record.status as ChatAiReplyMessageStatus)) {
    run.recordOpen = false
    return settleChatAiReplyRun(
      deps,
      state,
      run,
      'success',
      '',
      'record=' + String(run.recordId) + ' stale; accepted record retained',
    )
  }

  run.recordOpen = false
  const uncertain = record.found
    && (record.status === 'dispatching' || record.status === 'sent_unconfirmed')
  const previousError = record.found
    && record.status === 'failed'
    && record.error !== undefined
    && record.error !== ''
    ? '；原记录错误：' + record.error
    : ''
  return settleChatAiReplyRun(
    deps,
    state,
    run,
    'failed',
    STALE_REPLY_REASON + previousError
      + (uncertain ? '；原记录可能已发出，请人工核对' : ''),
    'record=' + String(run.recordId) + ' stale cancelled',
  )
}



/**
 * 设置 revision 已推进时，旧 pending 只能收口，不能沿用新配置继续生成或投递。
 * 若状态里丢了 recordId，先用 sourceRef 做一次幂等查找再标记失败。
 */
export async function cancelSupersededChatAiReplyRun(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
): Promise<boolean> {
  const reason = 'AI 回复设置已变更，旧任务已取消；请按当前配置重新触发'
  if (run.recordId === undefined) {
    await requireLiveLease(deps, state, run)
    const reserved = await deps.reserveReply(reservationInputForRun(state, run))
    if (!reserved.ok || reserved.id === undefined) {
      return await deferChatAiReplyRun(deps, state, run, reason, 'superseded; reservation lookup failed')
    }
    run.recordId = reserved.id
    run.reservationMade = true
  }
  let record = await inspectReply(deps, run.recordId)
  if (record.found && record.status === 'pending') {
    record = await failChatAiReplyReservation(deps, state, run, reason, 'config_changed')
  }
  run.recordOpen = false
  if (record.found) {
    return settleFromRecord(
      deps,
      state,
      run,
      record,
      reason,
    )
  }
  return await deferChatAiReplyRun(
    deps,
    state,
    run,
    reason + '；消息列表记录暂时不可读',
    'superseded; record unreadable',
  )
}
