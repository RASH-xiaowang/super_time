/**
 * AI 回复从预约到投递的执行流水线。
 *
 * 生成、消息列表补全和 Webhook 投递按阶段显式推进；每个阶段在产生副作用
 * 前重新校验租约、设置 revision 与记录状态，避免重复生成或重复出网。
 *
 * ## 2026-11-29：拆成 5 份（M21 单文件 ≤1000 行）
 *
 * 切分按**流水线的阶段**：预约（`pipeline-reserve`）→ 投递（本文件）→ 失败收口
 * （`pipeline-fail`）；穿插其中的「取消旧任务」与「分段读取」各自成模块（`pipeline-cancel`
 * / `pipeline-segments`）。本文件保留投递那两个入口，它们必须和投递闸门（`runner-policy`）
 * 读同一份 run 状态，搬走反而要多绕一层。
 *
 * @module ai-reply/runner-pipeline
 */
import {
  readChatAiReplyGenerationStrict,
  updateChatAiReplyRunStateResult,
} from './config-store.ts'
import type { ChatAiReplyLease } from './lease-store.ts'
import { normalizeChatAiReplyText } from './context.ts'
import { generateChatAiReply } from './runner-generate.ts'
import {
  CHAT_AI_REPLY_MAX_SEGMENTS,
  segmentLimitForChat,
  splitChatAiReplyText,
} from './segments.ts'
import type {
  ChatAiReplyAnchor,
  ChatAiReplyMessageStatus,
  ChatAiReplyRecordSnapshot,
  ChatAiReplyScanDeps,
  ChatAiReplySegmentSnapshot,
  ChatAiReplyState,
} from './types.ts'
import { FEATHER_MESSAGE_MAX_UTF16 } from '../message-list-store-shared.ts'
import {
  conversationProgressedAfter,
  cursorOf,
  errorText,
  inspectReply,
  isVisibleConversationMessage,
  messageAfterAnchor,
  sourceRefOf,
} from './runner-recovery.ts'
import { STALE_REPLY_REASON, dropOrFailStaleReservation } from './runner-coalesce.ts'
import { queueEntryOf } from './queue-plan.ts'
import { deliverChatAiReply } from './runner-policy.ts'
import {
  type ChatAiReplyRunRef,
  deferChatAiReplyRun,
  failChatAiReplyReservation,
  guardedUpdate,
  notifyChatAiReplyRecordUpdated,
  readCurrentChatAiReplyState,
  requireGuardedUpdate,
  requireLiveLease,
  settleChatAiReplyRun,
  settleFromRecord,
  waitForChatAiReplyConfig,
} from './runner-state.ts'
import {
  failSegmentsAfter,
  isAcceptedStatus,
  readSegmentsForRun,
  segmentProblemOf,
  settleSegmentFailure,
  type SegmentProblem,
} from './pipeline-segments.ts'
import { cancelStaleChatAiReplyRun, cancelSupersededChatAiReplyRun } from './pipeline-cancel.ts'
import { cancelAbortedChatAiReplyGeneration } from './pipeline-reserve.ts'

export async function dispatchChatAiReply(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (isCancelled()) return false
  if (run.recordId === undefined) throw new Error('AI 回复预约记录不存在')
  const baseRecordId = run.recordId
  const before = await inspectReply(deps, baseRecordId)
  if (!before.found) {
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      '消息列表记录暂时不可读，保留待恢复锚点',
      'record=' + String(baseRecordId) + ' inspect missing',
    )
  }
  const loaded = await readSegmentsForRun(deps, run, before)
  if (!loaded.ok) {
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      loaded.error + '；投递已暂缓，等待记录恢复可读',
      'record=' + String(baseRecordId) + ' segments unreadable; dispatch retained',
    )
  }
  let segments = loaded.segments

  if (segments.every((segment) => segment.status === 'pending')) {
    try {
      if (await conversationProgressedAfter(deps, state, run.anchor)) {
        return await cancelStaleChatAiReplyRun(deps, state, run)
      }
    } catch (e) {
      return await deferChatAiReplyRun(
        deps,
        state,
        run,
        '无法确认会话是否已有新消息，投递已暂缓：' + errorText(e),
        'record=' + String(baseRecordId) + ' conversation check failed before dispatch',
        { stage: 'dispatching' },
      )
    }
  }

  const fail = async (problem: SegmentProblem): Promise<boolean> => {
    const prefix = problem.uncertain ? '投递结果无法确认：' : '分段发送失败：'
    return settleSegmentFailure(
      deps,
      state,
      run,
      segments,
      problem.index,
      prefix + problem.error,
      'record=' + String(baseRecordId) + ' segment '
        + String(problem.index) + (problem.uncertain ? ' uncertain' : ' failed'),
      problem.uncertain ? 'unconfirmed' : 'send_failed',
    )
  }
  while (true) {
    if (isCancelled()) return false
    const problem = segmentProblemOf(segments)
    if (problem !== null) return fail(problem)
    const unfinished = segments.find((segment) => segment.status !== 'success')
    if (unfinished === undefined) {
      return await settleChatAiReplyRun(
        deps,
        state,
        run,
        'success',
        '',
        'record=' + String(baseRecordId) + ' all segments dispatched',
      )
    }
    if (segments.every((segment) => isAcceptedStatus(segment.status))) {
      return await settleChatAiReplyRun(
        deps,
        state,
        run,
        'success',
        '',
        'record=' + String(baseRecordId) + ' downstream accepted all segments',
      )
    }
    if (unfinished.status === 'queued' || unfinished.status === 'running') {
      return await deferChatAiReplyRun(
        deps,
        state,
        run,
        '前一分段正在下游异步发送，后续分段等待其完成后再按顺序发送',
        'record=' + String(baseRecordId) + ' waiting downstream segment order',
        { stage: 'dispatching' },
      )
    }
    if (unfinished.status !== 'pending') {
      throw new Error('AI 回复分段返回了无法识别的状态')
    }
    if (unfinished.text.trim() === '') {
      throw new Error('AI 回复第 ' + String(unfinished.segmentIndex) + ' 段正文为空，拒绝投递')
    }

    const currentResult = readCurrentChatAiReplyState(deps, state)
    if (!currentResult.ok) {
      return await deferChatAiReplyRun(
        deps,
        state,
        run,
        currentResult.error + '；投递已暂缓，等待设置恢复可读',
        'record=' + String(baseRecordId) + ' settings unreadable; dispatch retained',
      )
    }
    const current = currentResult.state
    if (!current.enabled || current.revision !== run.revision) {
      const reason = 'AI 回复已关闭或设置已变更，本次投递已取消'
      await failChatAiReplyReservation(deps, state, run, reason, 'config_changed')
      return await settleChatAiReplyRun(
        deps,
        state,
        run,
        'failed',
        reason,
        'record=' + String(baseRecordId) + ' superseded before segment dispatch',
      )
    }
    await requireGuardedUpdate(
      deps,
      state,
      run,
      { stage: 'dispatching', recordId: baseRecordId, error: '' },
    )
    await requireLiveLease(deps, state, run)
    if (isCancelled()) return false

    let dispatched: Awaited<ReturnType<ChatAiReplyScanDeps['dispatchReply']>>
    try {
      dispatched = await deps.dispatchReply(unfinished.id)
    } catch (e) {
      const latest = await inspectReply(deps, unfinished.id)
      if (latest.found && latest.status !== undefined && isAcceptedStatus(latest.status)) {
        // HTTP 已受理但调用在回写/返回前中断。消息列表是事实源：
        // 按已受理状态继续等待或推进，不能再把同一段自动重发。
        segments = segments.map((segment) => segment.id === unfinished.id
          ? { ...segment, status: latest.status ?? segment.status }
          : segment)
        continue
      }
      if (latest.found && latest.status === 'failed') {
        segments = segments.map((segment) => segment.id === unfinished.id
          ? { ...segment, status: 'failed', ...(latest.error === undefined ? {} : { error: latest.error }) }
          : segment)
        return fail({
          index: unfinished.segmentIndex,
          uncertain: false,
          error: latest.error ?? errorText(e),
        })
      }
      if (latest.found
        && (latest.status === 'dispatching' || latest.status === 'sent_unconfirmed')) {
        segments = segments.map((segment) => segment.id === unfinished.id
          ? { ...segment, status: latest.status ?? 'sent_unconfirmed' }
          : segment)
        return fail({
          index: unfinished.segmentIndex,
          uncertain: true,
          error: latest.error ?? errorText(e),
        })
      }
      return await deferChatAiReplyRun(
        deps,
        state,
        run,
        '已写入消息列表（记录 ' + String(unfinished.id) + '），但投递异常：' + errorText(e),
        'record=' + String(unfinished.id) + ' dispatch exception; retained for recovery',
      )
    }

    try {
      deps.onDispatchFinished?.({
        accountKey: state.accountKey,
        chatUsername: state.chatUsername,
        recordId: unfinished.id,
        ok: dispatched.ok,
      })
    } catch {
      // 投递结果广播不能改变已经发生的投递事实。
    }

    const latest = await inspectReply(deps, unfinished.id)
    if (dispatched.ok && (!latest.found || latest.status === 'pending')) {
      // 轻量 dispatcher 可能只返回成功、不写库；按成功推进，真实实现仍以台账为准。
      segments = segments.map((segment) => segment.id === unfinished.id
        ? { ...segment, status: 'success' }
        : segment)
      continue
    }
    const missingWebhook = dispatched.reason === 'missing_webhook'
      || (latest.found
        && latest.status === 'pending'
        && /未匹配到 Webhook/.test(dispatched.error ?? latest.error ?? ''))
    if (missingWebhook) {
      return await waitForChatAiReplyConfig(
        deps,
        state,
        run,
        '未匹配到 Webhook：请先在消息列表规则中为「'
          + (state.chatName || state.chatUsername)
          + '」配置发送地址；记录已保留，配置后会自动继续',
        'record=' + String(unfinished.id) + ' waiting for webhook configuration',
      )
    }
    if (dispatched.ok && latest.found && isAcceptedStatus(latest.status ?? 'pending')) {
      const nextStatus = latest.status ?? 'success'
      segments = segments.map((segment) => segment.id === unfinished.id
        ? { ...segment, status: nextStatus }
        : segment)
      if (nextStatus === 'queued' || nextStatus === 'running') {
        return await deferChatAiReplyRun(
          deps,
          state,
          run,
          '当前分段已提交下游异步任务，后续分段等待其完成后再发送',
          'record=' + String(unfinished.id) + ' downstream accepted; ordering retained',
          { stage: 'dispatching' },
        )
      }
      continue
    }
    if (latest.found && (latest.status === 'failed'
      || latest.status === 'dispatching'
      || latest.status === 'sent_unconfirmed')) {
      const uncertain = latest.status !== 'failed'
      segments = segments.map((segment) => segment.id === unfinished.id
        ? { ...segment, status: latest.status ?? 'failed',
            ...(latest.error === undefined ? {} : { error: latest.error }) }
        : segment)
      return fail({
        index: unfinished.segmentIndex,
        uncertain,
        error: latest.error ?? dispatched.error ?? '投递失败',
      })
    }
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      dispatched.error === undefined
        ? '投递未形成终态，保留记录等待下一次恢复'
        : '已写入消息列表（记录 ' + String(unfinished.id) + '），但投递失败：' + dispatched.error,
      'record=' + String(unfinished.id) + ' dispatch pending',
    )
  }
}

export async function saveAndDispatchChatAiReply(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (run.recordId === undefined) throw new Error('AI 回复预约记录不存在')
  try {
    if (await conversationProgressedAfter(deps, state, run.anchor)) {
      return await cancelStaleChatAiReplyRun(deps, state, run)
    }
  } catch (e) {
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      '无法确认会话是否已有新消息，本轮生成已暂缓：' + errorText(e),
      'record=' + String(run.recordId) + ' conversation check failed before generation',
    )
  }
  const generated = run.generatedText !== undefined
    ? { text: run.generatedText, canceled: false }
    : await generateChatAiReply(deps, state, run)
  const text = generated.text
  // 取消绝不进入补全/投递：已流出的部分正文只进生成快照，然后按原因收口。
  if (generated.canceled) {
    return await cancelAbortedChatAiReplyGeneration(deps, state, run, text)
  }
  if (isCancelled()) {
    const persisted = await guardedUpdate(
      deps,
      state,
      run,
      {
        stage: 'saving',
        generationState: 'result',
        generationSourceRef: run.sourceRef,
        generationText: text,
        generationRevision: run.revision,
        error: 'AI 回复运行器已停止；生成结果已保留，等待重启恢复',
      },
    )
    if (persisted === 'updated') run.generatedText = text
    return false
  }
  const currentResult = readCurrentChatAiReplyState(deps, state)
  if (!currentResult.ok) {
    const persisted = await guardedUpdate(
      deps,
      state,
      run,
      {
        stage: 'saving',
        generationState: 'result',
        generationSourceRef: run.sourceRef,
        generationText: text,
        generationRevision: run.revision,
      },
    )
    if (persisted !== 'updated') return false
    run.generatedText = text
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      currentResult.error + '；生成结果已保留，等待设置恢复可读',
      'record=' + String(run.recordId) + ' settings unreadable; generation retained',
    )
  }
  const current = currentResult.state
  if (!current.enabled || current.revision !== run.revision) {
    await failChatAiReplyReservation(
      deps,
      state,
      run,
      'AI 回复已关闭或设置已变更，本次生成已取消',
      'config_changed',
    )
    run.recordOpen = false
    deps.op('chat_ai_reply', false, 'record=' + String(run.recordId) + ' switch changed; generation cancelled')
    return false
  }
  await requireGuardedUpdate(
    deps,
    state,
    run,
    {
      stage: 'saving',
      generationState: 'result',
      generationSourceRef: run.sourceRef,
      generationText: text,
      generationRevision: run.revision,
    },
  )
  run.generatedText = text
  await requireLiveLease(deps, state, run)
  const planned = current.splitReply
    ? splitChatAiReplyText(text, segmentLimitForChat(state.chatUsername))
    : [normalizeChatAiReplyText(text, FEATHER_MESSAGE_MAX_UTF16)]
  const plannedSegments = planned.filter((segment) => segment.trim() !== '')
  if (plannedSegments.length === 0) throw new Error('模型没有返回可用回复')

  let materialized = false
  let materializedSegments: ChatAiReplySegmentSnapshot[] = []
  if (current.splitReply
    && plannedSegments.length > 1
    && deps.completeReplySegments !== undefined) {
    const completed = await deps.completeReplySegments({
      id: run.recordId,
      segments: plannedSegments,
      note: 'AI 回复 · 自动生成',
    })
    if (completed.ok && completed.segments !== undefined) {
      materializedSegments = completed.segments
      materialized = materializedSegments.length === plannedSegments.length
        && materializedSegments.every((segment, index) =>
          segment.text === plannedSegments[index])
    }
    if (!materialized) {
      // 返回值丢失时按 sourceRef 回查完整分组，避免重复生成或只发送首段。
      const latest = await inspectReply(deps, run.recordId)
      const reread = await readSegmentsForRun(deps, run, latest.found
        ? latest
        : { found: true, status: 'pending', text: plannedSegments[0] ?? '', sourceRef: run.sourceRef })
      materialized = reread.ok
        && reread.segments.length === plannedSegments.length
        && reread.segments.every((segment, index) => segment.text === plannedSegments[index])
      if (materialized && reread.ok) materializedSegments = reread.segments
    }
    if (!materialized) {
      throw new Error(completed.error ?? 'AI 回复分段补全消息列表失败')
    }
  } else {
    const singleText = current.splitReply && plannedSegments.length > 1
      ? normalizeChatAiReplyText(plannedSegments.join('\n\n'), FEATHER_MESSAGE_MAX_UTF16)
      : (plannedSegments[0] ?? '')
    if (current.splitReply && plannedSegments.length > 1) {
      deps.op(
        'chat_ai_reply',
        false,
        '分段能力不可用，已将长回复降级为单条发送',
      )
    }
    const completed = await deps.completeReply({
      id: run.recordId,
      text: singleText,
      note: 'AI 回复 · 自动生成',
    })
    if (!completed.ok) {
      const latest = await inspectReply(deps, run.recordId)
      if (!(latest.found && latest.status === 'pending' && (latest.text ?? '').trim() !== '')) {
        throw new Error(completed.error ?? '补全消息列表记录失败')
      }
      // 补全已经落库但返回值丢失：按「有正文 pending」继续补投，绝不再次生成。
    }
  }
  run.recordOpen = false
  notifyChatAiReplyRecordUpdated(deps, state, run.recordId)
  for (const segment of materializedSegments) {
    if (segment.id !== run.recordId) notifyChatAiReplyRecordUpdated(deps, state, segment.id)
  }
  await requireGuardedUpdate(
    deps,
    state,
    run,
    { stage: 'dispatching', recordId: run.recordId, error: '' },
  )
  if (isCancelled()) return false
  const beforeDispatchResult = readCurrentChatAiReplyState(deps, state)
  if (!beforeDispatchResult.ok) {
    return await deferChatAiReplyRun(
      deps,
      state,
      run,
      beforeDispatchResult.error + '；投递已暂缓，等待设置恢复可读',
      'record=' + String(run.recordId) + ' settings unreadable before dispatch',
    )
  }
  const beforeDispatch = beforeDispatchResult.state
  if (!beforeDispatch.enabled || beforeDispatch.revision !== run.revision) {
    await failChatAiReplyReservation(deps, state, run, 'AI 回复设置已变更，已取消投递', 'config_changed')
    deps.op('chat_ai_reply', false, 'record=' + String(run.recordId) + ' switch changed; dispatch skipped')
    return false
  }
  return deliverChatAiReply(deps, state, run, isCancelled, dispatchChatAiReply)
}

/* 2026-11-29 拆分：下面这五个入口随实现搬进了阶段模块，但仍从本文件导出 ——
   既有 import 点（`runner-regenerate` / `runner.ts` / 测试）一行都不用改。 */
export { beginChatAiReplyRun, reserveChatAiReplyRun } from './pipeline-reserve.ts'
export { cancelStaleChatAiReplyRun, cancelSupersededChatAiReplyRun } from './pipeline-cancel.ts'
export { failChatAiReplyRun } from './pipeline-fail.ts'
