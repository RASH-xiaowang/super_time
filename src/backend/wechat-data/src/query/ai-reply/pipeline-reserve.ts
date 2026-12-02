/**
 * 预约与配置等待（原 `runner-pipeline.ts` 第 291–380、424–686 行）。
 *
 * 「入队规则收在 `queue-plan.ts`」这条边界就落在这里：本模块只传原始身份，
 * 谁被 @、私聊发给谁由 `queueEntryOf` 决定。
 *
 * @module ai-reply/pipeline-reserve
 */
import { readChatAiReplyGenerationStrict, updateChatAiReplyRunStateResult } from './config-store.ts'
import type { ChatAiReplyLease } from './lease-store.ts'
import { generateChatAiReply } from './runner-generate.ts'
import { segmentLimitForChat, splitChatAiReplyText } from './segments.ts'
import type { ChatAiReplyAnchor, ChatAiReplyScanDeps, ChatAiReplyState } from './types.ts'
import {
  conversationProgressedAfter,
  cursorOf,
  inspectReply,
  isVisibleConversationMessage,
  messageAfterAnchor,
  sourceRefOf,
} from './runner-recovery.ts'
import { queueEntryOf } from './queue-plan.ts'
import {
  type ChatAiReplyRunRef,
  failChatAiReplyReservation,
  guardedUpdate,
  readCurrentChatAiReplyState,
  requireGuardedUpdate,
  requireLiveLease,
  settleChatAiReplyRun,
  settleFromRecord,
  waitForChatAiReplyConfig,
} from './runner-state.ts'
import { cancelStaleChatAiReplyRun, cancelSupersededChatAiReplyRun } from './pipeline-cancel.ts'
import { failSegmentsAfter, isAcceptedStatus, readSegmentsForRun, reservationInputForRun, segmentProblemOf } from './pipeline-segments.ts'

export async function beginChatAiReplyRun(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  anchor: ChatAiReplyAnchor,
  resumed: boolean,
  lease: ChatAiReplyLease,
  expectedRevision: number,
  options: { leaseMs: number; now: () => number; stale?: boolean },
): Promise<ChatAiReplyRunRef | null> {
  const initialResult = readCurrentChatAiReplyState(deps, state)
  if (!initialResult.ok) throw new Error(initialResult.error)
  const initial = initialResult.state
  if (!initial.enabled) return null
  if (initial.revision !== expectedRevision) return null
  if (!Number.isSafeInteger(initial.revision) || initial.revision <= 0) {
    throw new Error('AI 回复设置 revision 无效；已停止本会话自动扫描')
  }
  const sourceRef = sourceRefOf(state, anchor)
  const samePending = initial.pendingSourceRef === sourceRef
  if (samePending && (initial.pendingRevision === undefined
    || !Number.isSafeInteger(initial.pendingRevision)
    || initial.pendingRevision <= 0)) {
    throw new Error('AI 回复 pendingRevision 缺失或不合法；已停止本会话自动扫描')
  }
  const pendingRevision = samePending ? initial.pendingRevision : initial.revision
  const revisionChanged = samePending && pendingRevision !== initial.revision
  const stale = options.stale === true
  const patch: Parameters<typeof updateChatAiReplyRunStateResult>[3] = {
    stage: 'generating',
    pendingCursor: cursorOf(anchor),
    pendingSourceRef: sourceRef,
    pendingRevision: initial.revision,
    lastRunAt: Date.now(),
    error: '',
  }
  if (!samePending) {
    patch.recordId = null
    patch.generationState = ''
    patch.generationSourceRef = null
    patch.generationText = null
    patch.generationRevision = null
  }
  const run: ChatAiReplyRunRef = {
    revision: initial.revision,
    anchor,
    sourceRef,
    lease,
    leaseMs: options.leaseMs,
    now: options.now,
    leaseLost: false,
    reservationMade: false,
    ...((samePending || stale) && initial.recordId !== undefined
      ? { recordId: initial.recordId }
      : {}),
    recordOpen: false,
    resumed,
    revisionChanged,
  }
  if (!revisionChanged
    && !stale
    && (await guardedUpdate(deps, state, run, patch)) !== 'updated') return null
  return run
}

export async function reserveChatAiReplyRun(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
): Promise<'generate' | 'dispatch' | 'done'> {
  await requireLiveLease(deps, state, run)
  const reserved = await deps.reserveReply(reservationInputForRun(state, run))
  if (!reserved.ok || reserved.id === undefined) {
    throw new Error(reserved.error ?? '预约消息列表记录失败')
  }
  run.recordId = reserved.id
  run.reservationMade = true
  const current = await inspectReply(deps, reserved.id)
  const fallback = current.found
    ? current
    : {
        found: true,
        status: reserved.status ?? 'pending',
        text: reserved.text ?? '',
        sourceRef: run.sourceRef,
      }

  try {
    deps.onRecordSaved?.({
      accountKey: state.accountKey,
      chatUsername: state.chatUsername,
      recordId: run.recordId,
      created: reserved.created !== false,
    })
  } catch {
    // 预约已经落库；广播失败只会让界面等下一次定时回源。
  }

  const loaded = await readSegmentsForRun(deps, run, fallback)
  if (!loaded.ok) throw new Error(loaded.error)
  const segments = loaded.segments
  const base = segments[0]
  if (base === undefined) throw new Error('AI 回复预约记录不存在')
  const problem = segmentProblemOf(segments)
  if (problem !== null) {
    const kind = problem.uncertain ? 'unconfirmed' : 'send_failed'
    await failSegmentsAfter(deps, state, run, segments, problem.index, problem.error, kind)
    run.recordOpen = false
    await settleChatAiReplyRun(
      deps,
      state,
      run,
      'failed',
      problem.error,
      'record=' + String(run.recordId) + (problem.uncertain
        ? ' recovered uncertain'
        : ' recovered failed'),
    )
    return 'done'
  }
  if (segments.every((segment) => segment.status === 'success')) {
    run.recordOpen = false
    await settleChatAiReplyRun(
      deps,
      state,
      run,
      'success',
      '',
      'record=' + String(run.recordId) + ' duplicate success',
    )
    return 'done'
  }
  if (segments.every((segment) => isAcceptedStatus(segment.status))) {
    run.recordOpen = false
    await settleChatAiReplyRun(
      deps,
      state,
      run,
      'success',
      '',
      'record=' + String(run.recordId) + ' downstream accepted',
    )
    return 'done'
  }
  if (segments.some((segment) => segment.status === 'pending'
    && segment.segmentIndex > 1
    && segment.text.trim() === '')) {
    const reason = 'AI 回复分段正文补全不完整；为避免乱序发送，已停止本组投递'
    await failSegmentsAfter(deps, state, run, segments, 1, reason, 'generation_failed')
    run.recordOpen = false
    await settleChatAiReplyRun(
      deps,
      state,
      run,
      'failed',
      reason,
      'record=' + String(run.recordId) + ' incomplete segments; failed closed',
    )
    return 'done'
  }
  if (segments.some((segment) => segment.segmentIndex > 1 && segment.status === 'pending')) {
    run.recordOpen = false
    await requireGuardedUpdate(
      deps,
      state,
      run,
      { stage: 'dispatching', recordId: run.recordId, error: '' },
    )
    return 'dispatch'
  }
  if (base.status === 'pending') {
    if (segments.length > 1 && base.text.trim() === '') {
      const reason = 'AI 回复首段正文为空但分组已存在；为避免乱序发送，已停止本组投递'
      await failSegmentsAfter(deps, state, run, segments, 1, reason, 'generation_failed')
      run.recordOpen = false
      await settleChatAiReplyRun(
        deps,
        state,
        run,
        'failed',
        reason,
        'record=' + String(run.recordId) + ' empty first segment; failed closed',
      )
      return 'done'
    }
    if (base.text.trim() !== '') {
      // 正文已经落库，但进程在预约和投递之间退出。此处只能续投，
      // 不能再次进入生成快照判断，否则会把合法恢复误判为缺少生成意图。
      run.recordOpen = false
      await requireGuardedUpdate(
        deps,
        state,
        run,
        { stage: 'dispatching', recordId: run.recordId, error: '' },
      )
      return 'dispatch'
    }
    const generationResult = readChatAiReplyGenerationStrict(
      deps.decryptedDir(),
      state.accountKey,
      state.chatUsername,
    )
    if (!generationResult.ok) throw new Error(generationResult.error)
    const generation = generationResult.generation
    if (generation !== undefined
      && generation.sourceRef === run.sourceRef
      && generation.revision === run.revision) {
      if (generation.state === 'result' && generation.text.trim() !== '') {
        run.generatedText = generation.text
        run.recordOpen = true
        return 'generate'
      }
      if (generation.state === 'intent') {
        const reason = 'AI 回复模型生成已开始但没有可恢复结果；为避免重复生成，已 fail-closed，等待人工重新触发'
        const failed = await failChatAiReplyReservation(deps, state, run, reason, 'generation_failed')
        deps.op('chat_ai_reply', false, 'record=' + String(run.recordId) + ' interrupted generation; failed closed')
        await settleFromRecord(deps, state, run, failed, reason)
        return 'done'
      }
      const reason = 'AI 回复生成快照不完整；为避免重复生成，已 fail-closed'
      const failed = await failChatAiReplyReservation(deps, state, run, reason, 'generation_failed')
      deps.op('chat_ai_reply', false, 'record=' + String(run.recordId) + ' invalid generation snapshot; failed closed')
      await settleFromRecord(deps, state, run, failed, reason)
      return 'done'
    }
    // A record that was already present before this run has no durable
    // generation intent. It is a legacy/unknown window: never guess whether
    // the model was called, fail closed instead of paying for a second call.
    if (reserved.created === false) {
      const reason = 'AI 回复预约缺少生成意图；无法证明模型是否已执行，已 fail-closed'
      const failed = await failChatAiReplyReservation(deps, state, run, reason, 'generation_failed')
      deps.op('chat_ai_reply', false, 'record=' + String(run.recordId) + ' legacy blank pending; failed closed')
      await settleFromRecord(deps, state, run, failed, reason)
      return 'done'
    }
    run.recordOpen = true
    await requireGuardedUpdate(
      deps,
      state,
      run,
      {
        stage: 'generating',
        recordId: run.recordId,
        generationState: 'intent',
        generationSourceRef: run.sourceRef,
        generationText: '',
        generationRevision: run.revision,
        error: '',
      },
    )
    return 'generate'
  }
  if (isAcceptedStatus(base.status)) {
    // 前一段已受理但后续仍有 pending 时，交给 dispatch 逻辑等待其终态，
    // 绝不能在这里误把整组标记成功而越过后续分段。
    run.recordOpen = false
    await requireGuardedUpdate(
      deps,
      state,
      run,
      { stage: 'dispatching', recordId: run.recordId, error: '' },
    )
    return 'dispatch'
  }
  throw new Error('消息列表返回了无法识别的 AI 回复状态')
}

/**
 * 生成被取消后的收口。
 *
 * 取消不是失败：模型已经流出的部分正文先写进 generation 快照（绝不补全消息
 * 列表、绝不投递），再按原因收口——会话已被新消息越过走 stale，设置 revision
 * 变了走 superseded；租约丢失时没有写入资格，直接结束本次执行。
 */
export async function cancelAbortedChatAiReplyGeneration(
  deps: ChatAiReplyScanDeps,
  state: ChatAiReplyState,
  run: ChatAiReplyRunRef,
  text: string,
): Promise<boolean> {
  if (run.leaseLost || run.lease === undefined) return false
  const partial = text.trim()
  if (partial !== '') {
    const persisted = await guardedUpdate(deps, state, run, {
      stage: 'saving',
      generationState: 'result',
      generationSourceRef: run.sourceRef,
      generationText: partial,
      generationRevision: run.revision,
      // 部分正文只作本次执行内的诊断快照；收口时按既有语义清空，绝不补全或投递。
      error: 'AI 回复生成已取消；本次结果不会发送',
    })
    if (persisted === 'guard-mismatch') {
      run.leaseLost = true
      return false
    }
    if (persisted !== 'updated') return false
    run.generatedText = partial
  }
  const currentResult = readCurrentChatAiReplyState(deps, state)
  if (!currentResult.ok) return false
  const current = currentResult.state
  if (!current.enabled || current.revision !== run.revision) {
    return await cancelSupersededChatAiReplyRun(deps, state, run)
  }
  try {
    if (await conversationProgressedAfter(deps, state, run.anchor)) {
      return await cancelStaleChatAiReplyRun(deps, state, run)
    }
  } catch {
    // 读不到新消息时保留生成快照与 pending 锚点，下一拍再收口；本拍不投递。
    return false
  }
  // 轻量/测试适配器可能没注入 listMessagesAfter；最新一页同样能证明会话推进。
  try {
    const latest = await deps.listMessages(state.chatUsername, 80)
    if (latest.some((message) =>
      message.isSender !== 1
      && isVisibleConversationMessage(message)
      && messageAfterAnchor(message, run.anchor))) {
      return await cancelStaleChatAiReplyRun(deps, state, run)
    }
  } catch {
    return false
  }
  // dispose 导致的取消没有会话推进可收口：保留快照等重启恢复，本拍不投递。
  return false
}
