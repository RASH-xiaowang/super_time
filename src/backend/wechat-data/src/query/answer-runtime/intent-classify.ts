/**
 * 对外入口：规则分类 + LLM 建议合并（原 `intent.ts` 第 1075–1311 行）。
 *
 * 三条设计约束在这里落地：规则是默认路径（零网络）、LLM 只是注入式补充、
 * LLM 不得覆盖规则已高置信识别的明确问法。
 *
 * @module answer-runtime/intent-classify
 */
import { RECENCY_RE, classifyIntent as classifyLegacyIntent } from '../retrieval/intent.ts'
import { normalizeQuestion } from '../retrieval/rewrite.ts'
import { toolHintsFor } from './intent-tool-hints.ts'
import { LEGACY_TO_ANSWER, isAnswerIntentKind, toLegacyIntent } from './intent-legacy.ts'
import { COMPARE_RE, DEICTIC_SESSION_RE, PERSON_PRONOUN_RE } from './intent-patterns.ts'
import { clamp, resolvePrivateSessionContact, unique } from './intent-util.ts'
import {
  detectMessageReference,
  extractContactFromHistory,
  extractQuotedSession,
  findKnownEntity,
  historyHasReferenceContext,
  inferAggregationDimensions,
  inferMediaTypes,
} from './intent-scope.ts'
import { asTimeRange, resolveAnswerTimeRange } from './intent-time.ts'
import { decideKind } from './intent-kind.ts'
import type {
  AnswerHistoryMessage,
  AnswerIntent,
  AnswerIntentDecision,
  AnswerIntentKind,
  AnswerIntentLlmClassifier,
  AnswerIntentLlmSuggestion,
  AnswerMediaType,
  AnswerScopeField,
  AnswerScopeHints,
  ClassifyAnswerIntentOptions,
} from './intent-types.ts'

/**
 * 规则分类（默认入口，同步、零依赖）。
 *
 * 规则覆盖：
 * - 「那上周呢 / 再往前」：有历史时间线索时相对上一窗递进，否则按绝对「上周」解析；
 * - 「这个群第二条」：识别当前会话引用 + 序号；
 * - 「他 / 对方」：有历史联系人则继承，否则要求澄清；
 * - 「刚才那个文件」：识别媒体类型与消息引用。
 *
 * @param question - 用户问题。
 * @param opts - 已知实体、历史、当前会话与上一轮上下文。
 * @returns 统一意图结果。
 */
export function classifyAnswerIntent(
  question: string,
  opts: ClassifyAnswerIntentOptions = {},
): AnswerIntentDecision {
  const q = normalizeQuestion(question)
  const now = opts.now ?? new Date()
  const history = (opts.history ?? []).filter(
    (m): m is AnswerHistoryMessage =>
      Boolean(m) && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string',
  )
  const knownEntities = unique(opts.knownEntities ?? [])
  const knownSessions = unique(opts.knownSessions ?? [])
  const knownContacts = unique([...(opts.knownContacts ?? []), ...knownEntities])
  const explicitEntity = findKnownEntity(q, knownEntities)
  const explicitContact = findKnownEntity(q, knownContacts)
  const explicitSession = findKnownEntity(q, knownSessions) ?? extractQuotedSession(q)
  const historyContact = !explicitContact ? extractContactFromHistory(history, knownEntities) : undefined
  const sessionContact = resolvePrivateSessionContact({
    ...(opts.currentSession ? { username: opts.currentSession } : {}),
    ...(opts.currentSessionName ? { displayName: opts.currentSessionName } : {}),
    ...(opts.currentSessionKind ? { kind: opts.currentSessionKind } : {}),
  })
  const contextContact = opts.context?.activeContact || opts.context?.lastEntity
  const inheritedContact = explicitContact || historyContact || contextContact || sessionContact
  const entities = unique([explicitEntity, explicitContact, inheritedContact].filter((x): x is string => Boolean(x)))
  const previousRange = asTimeRange(opts.context?.lastTimeRange)
  const timeRange = resolveAnswerTimeRange(q, { now, ...(previousRange ? { previous: previousRange } : {}) })
  const mediaTypes = inferMediaTypes(q)
  const deicticSession = DEICTIC_SESSION_RE.test(q)
  const session = explicitSession
    ?? opts.currentSession
    ?? (deicticSession ? opts.context?.activeSession : undefined)
    ?? opts.context?.activeSession
  const sessionRef: 'current' | undefined =
    deicticSession && !session ? 'current' : undefined
  const messageRef = detectMessageReference(q, mediaTypes, session)
  const dimensions = inferAggregationDimensions(q)
  const relationTargets = unique(
    (entities.length > 0 ? entities : q.match(/[\u4e00-\u9fa5]{2,4}/g) ?? []).slice(0, 4),
  )
  const hasReferenceContext = historyHasReferenceContext(history)
  const base = decideKind({
    q,
    ...(timeRange ? { timeRange } : {}),
    mediaTypes,
    ...(messageRef ? { messageRef } : {}),
    entities,
    knownEntities,
    hasHistory: history.length > 0,
    hasReferenceContext,
    ...(opts.context ? { context: opts.context } : {}),
    ...(sessionContact ? { sessionContact } : {}),
  })

  const legacyDecision = classifyLegacyIntent(q, knownEntities)
  const recency = legacyDecision.recency || RECENCY_RE.test(q)
  const scopeHints: AnswerScopeHints = {
    ...(session ? { session } : {}),
    ...(sessionRef ? { sessionRef } : {}),
    ...(inheritedContact ? { contact: inheritedContact } : {}),
    ...(timeRange?.from ? { from: timeRange.from } : {}),
    ...(timeRange?.to ? { to: timeRange.to } : {}),
    ...(mediaTypes[0] ? { media: mediaTypes[0] } : {}),
    ...(mediaTypes.length > 0 ? { mediaTypes } : {}),
    ...(messageRef?.ordinal ? { ordinal: messageRef.ordinal } : {}),
    ...(messageRef ? { messageRef } : {}),
    ...(timeRange ? { timeRange } : {}),
    ...(dimensions.length > 0 ? { aggregationDimensions: dimensions } : {}),
    ...(relationTargets.length > 0 ? { relationTargets } : {}),
    ...(entities.length > 0 ? { entities } : {}),
  }

  const overrides: AnswerScopeField[] = []
  if (explicitSession || deicticSession) overrides.push('session')
  if (explicitContact || PERSON_PRONOUN_RE.test(q)) overrides.push('contact')
  if (timeRange && timeRange.source === 'explicit') overrides.push('timeRange')
  if (messageRef) overrides.push('messageRef')
  if (mediaTypes.length > 0) overrides.push('mediaTypes')
  if (dimensions.length > 0) overrides.push('aggregation')
  if (relationTargets.length > 0) overrides.push('relationTargets')

  const toolHints = toolHintsFor(base.kind, {
    q,
    hasMessageRef: messageRef !== undefined,
    hasTime: timeRange !== undefined,
    hasMedia: mediaTypes.length > 0,
    hasContact: Boolean(inheritedContact),
    hasSession: Boolean(session || sessionRef),
    hasAggregate: dimensions.length > 0,
  })

  const decision: AnswerIntentDecision = {
    kind: base.kind,
    legacy: base.kind === 'open_qa' && recency
      ? 'recency_lookup'
      : toLegacyIntent(base.kind, { recency, comparison: COMPARE_RE.test(q) }),
    recency,
    confidence: clamp(base.confidence),
    reason: base.reason,
    toolHints,
    ...(base.needsClarification ? { needsClarification: true } : {}),
    ...(Object.keys(scopeHints).length > 0 ? { scopeHints } : {}),
    signals: unique(base.signals).slice(0, 8),
    ...(overrides.length > 0 ? { overrides: unique(overrides) as AnswerScopeField[] } : {}),
    classifier: 'rules',
    ...(base.candidateKind ? { candidateKind: base.candidateKind } : {}),
  }

  return opts.llmSuggestion
    ? applyAnswerIntentSuggestion(decision, opts.llmSuggestion, {
      ...(opts.llmOverrideThreshold !== undefined ? { overrideThreshold: opts.llmOverrideThreshold } : {}),
    })
    : decision
}

/**
 * 合并 LLM 建议。
 *
 * 保守策略：规则高置信时不允许模型改 kind，只允许补空字段；
 * 规则低置信或已判 clarify 时，才接受合法且自信的 kind 覆盖。
 * @param rule - 规则结果。
 * @param suggestion - 模型建议。
 * @param options.overrideThreshold - 允许覆盖的规则置信度上限，默认 0.72。
 * @returns 合并后的结果。
 */
export function applyAnswerIntentSuggestion(
  rule: AnswerIntentDecision,
  suggestion: AnswerIntentLlmSuggestion | null | undefined,
  options: { overrideThreshold?: number } = {},
): AnswerIntentDecision {
  if (!suggestion) return rule
  const threshold = options.overrideThreshold ?? 0.72
  const llmConfidence = clamp(suggestion.confidence ?? 0.6)
  const canOverrideKind =
    isAnswerIntentKind(suggestion.kind)
    && llmConfidence >= 0.6
    && (rule.kind === 'clarify' || rule.confidence < threshold)
  const kind = canOverrideKind ? suggestion.kind as AnswerIntentKind : rule.kind
  const kindChanged = kind !== rule.kind
  const scope = rule.scopeHints ?? {}
  const suggested = suggestion.scopeHints ?? {}
  const nextScope: AnswerScopeHints = {
    ...scope,
    ...(!scope.session && typeof suggested.session === 'string' && suggested.session.trim()
      ? { session: suggested.session.trim() }
      : {}),
    ...(!scope.contact && typeof suggested.contact === 'string' && suggested.contact.trim()
      ? { contact: suggested.contact.trim() }
      : {}),
    ...(!scope.from && typeof suggested.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(suggested.from)
      ? { from: suggested.from }
      : {}),
    ...(!scope.to && typeof suggested.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(suggested.to)
      ? { to: suggested.to }
      : {}),
    ...(!scope.media && typeof suggested.media === 'string'
      && ['image', 'video', 'file', 'voice', 'link', 'sticker', 'other'].includes(suggested.media)
      ? { media: suggested.media as AnswerMediaType }
      : {}),
    ...(!scope.ordinal && Number.isFinite(suggested.ordinal) && Number(suggested.ordinal) > 0
      ? { ordinal: Math.floor(Number(suggested.ordinal)) }
      : {}),
  }
  const toolHints = unique([
    ...(Array.isArray(suggestion.toolHints) && suggestion.toolHints.length > 0
      ? suggestion.toolHints
      : rule.toolHints),
    ...(canOverrideKind ? toolHintsFor(kind, {
      q: '',
      hasMessageRef: Boolean(nextScope.messageRef),
      hasTime: Boolean(nextScope.from || nextScope.to),
      hasMedia: Boolean(nextScope.media || nextScope.mediaTypes?.length),
      hasContact: Boolean(nextScope.contact),
      hasSession: Boolean(nextScope.session),
      hasAggregate: Boolean(nextScope.aggregationDimensions?.length),
    }) : []),
  ])
  const needsClarification = suggestion.needsClarification === true
    ? true
    : rule.needsClarification
  return {
    ...rule,
    kind,
    legacy: kind === rule.kind ? rule.legacy : toLegacyIntent(kind, { recency: rule.legacy === 'recency_lookup' }),
    confidence: canOverrideKind ? llmConfidence : rule.confidence,
    reason: canOverrideKind
      ? `${rule.reason}；模型修正为 ${kind}：${String(suggestion.reason ?? '').trim()}`
      : `${rule.reason}${String(suggestion.reason ?? '').trim() ? `；模型补充：${String(suggestion.reason).trim()}` : ''}`,
    toolHints: kindChanged ? toolHints : rule.toolHints.length > 0 ? rule.toolHints : toolHints,
    ...(needsClarification ? { needsClarification: true } : {}),
    ...(Object.keys(nextScope).length > 0 ? { scopeHints: nextScope } : {}),
    classifier: kindChanged ? 'hybrid' : rule.classifier ?? 'rules',
  }
}

/**
 * 规则 + 注入式 LLM 的异步入口。
 *
 * 没有传 `llm` 时与 `classifyAnswerIntent` 完全一致；模型失败也直接回退规则，
 * 不让分类器成为问答链路的单点故障。
 * @param question - 用户问题。
 * @param opts - 分类选项。
 * @param llm - 可选的轻量分类器。
 * @returns 合并后的分类结果。
 */
export async function classifyAnswerIntentWithLlm(
  question: string,
  opts: ClassifyAnswerIntentOptions = {},
  llm?: AnswerIntentLlmClassifier,
): Promise<AnswerIntentDecision> {
  const rule = classifyAnswerIntent(question, opts)
  if (!llm) return rule
  const threshold = opts.llmOverrideThreshold ?? 0.72
  if (rule.confidence >= threshold && rule.kind !== 'clarify') return rule
  try {
    const suggestion = await llm({ question, rule, now: opts.now ?? new Date() })
    return applyAnswerIntentSuggestion(rule, suggestion, { overrideThreshold: threshold })
  } catch {
    return {
      ...rule,
      signals: unique([...(rule.signals ?? []), 'classifier:llm_failed']),
    }
  }
}
