/**
 * 失败收口（原 `runner-pipeline.ts` 第 1131–1241 行）。
 *
 * @module ai-reply/pipeline-fail
 */
import { readChatAiReplyGenerationStrict } from './config-store.ts'
import type { ChatAiReplyScanDeps, ChatAiReplyState } from './types.ts'
import { inspectReply } from './runner-recovery.ts'
import {
  type ChatAiReplyRunRef,
  deferChatAiReplyRun,
  failChatAiReplyReservation,
  settleChatAiReplyRun,
  settleFromRecord,
} from './runner-state.ts'
import { failSegmentsAfter, isAcceptedStatus, readSegmentsForRun, segmentProblemOf, settleSegmentFailure } from './pipeline-segments.ts'

export async function failChatAiReplyRun(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
  error: string,
  failureKind?: string,
): Promise<boolean> {
  if (!run.reservationMade || run.recordId === undefined) {
    // 预约本身失败：没有消息列表记录，不能推进水位；保留 pending 锚点供下一拍重试。
    await deferChatAiReplyRun(deps, state, run, error, 'reservation failed; retained for retry')
    return false
  }
  let record = await inspectReply(deps, run.recordId)
  const loaded = await readSegmentsForRun(deps, run, record)
  if (loaded.ok) {
    const problem = segmentProblemOf(loaded.segments)
    if (problem !== null) {
      return await settleSegmentFailure(
        deps,
        state,
        run,
        loaded.segments,
        problem.index,
        problem.error,
        'record=' + String(run.recordId) + ' segment recovered failed',
        problem.uncertain ? 'unconfirmed' : 'send_failed',
      )
    }
    if (loaded.segments.every((segment) => isAcceptedStatus(segment.status))) {
      return await settleChatAiReplyRun(
        deps,
        state,
        run,
        'success',
        '',
        'record=' + String(run.recordId) + ' recovered accepted segments',
      )
    }
    const pending = loaded.segments.filter((segment) => segment.status === 'pending')
    const hasLaterPending = pending.some((segment) => segment.segmentIndex > 1)
    if (hasLaterPending && pending.some((segment) => segment.segmentIndex > 1
      && segment.text.trim() === '')) {
      const reason = 'AI 回复分段正文补全不完整；为避免乱序发送，已停止本组投递'
      return await settleSegmentFailure(
        deps,
        state,
        run,
        loaded.segments,
        1,
        reason,
        'record=' + String(run.recordId) + ' incomplete segments; failed closed',
        'generation_failed',
      )
    }
    if (hasLaterPending
      || loaded.segments.some((segment) => segment.status === 'pending'
        && segment.text.trim() !== '')) {
      return await deferChatAiReplyRun(
        deps,
        state,
        run,
        error,
        'record=' + String(run.recordId) + ' generated segments; retained for dispatch recovery',
      )
    }
  }
  if (record.found && record.status === 'pending' && (record.text ?? '').trim() !== '') {
    // 正文已经保存，只有生成之后的步骤失败。保留 pending 正文可直接补投，不重跑模型。
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      error,
      'record=' + String(run.recordId) + ' generated; retained for dispatch recovery',
    )
  }
  if (record.found && record.status === 'pending' && (record.text ?? '').trim() === '') {
    const generationResult = readChatAiReplyGenerationStrict(
      deps.decryptedDir(),
      state.accountKey,
      state.chatUsername,
    )
    if (!generationResult.ok) {
      return await deferChatAiReplyRun(
        deps,
        state,
        run,
        generationResult.error + '；保留待恢复锚点',
        'record=' + String(run.recordId) + ' generation snapshot unreadable; retained',
      )
    }
    const generation = generationResult.generation
    if (generation !== undefined
      && generation.state === 'result'
      && generation.sourceRef === run.sourceRef
      && generation.revision === run.revision
      && generation.text.trim() !== '') {
      return await deferChatAiReplyRun(
        deps,
        state,
        run,
        error,
        'record=' + String(run.recordId) + ' generated result persisted; retained for materialization',
      )
    }
  }
  if (record.found && record.status === 'pending' && run.recordOpen) {
    record = await failChatAiReplyReservation(deps, state, run, error, failureKind)
  }
  return settleFromRecord(deps, state, run, record, error)
}
