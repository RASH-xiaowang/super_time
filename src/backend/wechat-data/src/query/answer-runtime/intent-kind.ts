/**
 * 意图种类判定（原 `intent.ts` 第 835–1073 行）。
 *
 * ⚠️ {@link decideKind} 接近 `function-size-ratchet` 的 250 行线：再往里加分支之前先拆。
 *
 * @module answer-runtime/intent-kind
 */
import { ENTITY_ATTR_RE, toolHintsFor } from './intent-tool-hints.ts'
import {
  AGG_COUNT_RE,
  AGG_RANK_RE,
  AGG_SUM_RE,
  AGG_AVG_RE,
  AGG_DISTINCT_RE,
  AGG_TIME_GROUP_RE,
  AGG_SESSION_GROUP_RE,
  AGG_CONTACT_GROUP_RE,
  COMPARE_RE,
  RELATION_RE,
  TIMELINE_RE,
  WHO_RE,
  LOOKUP_VERB_RE,
  OPEN_ANALYSIS_RE,
  CHITCHAT_RE,
  CAPABILITY_RE,
  DEICTIC_SESSION_RE,
  PERSON_PRONOUN_RE,
  GENERIC_REFERENCE_RE,
} from './intent-patterns.ts'
import { inferAggregationDimensions } from './intent-scope.ts'
import type {
  AnswerAggregationDimension,
  AnswerIntentContext,
  AnswerIntentKind,
  AnswerMediaType,
  AnswerMessageReference,
  AnswerTimeRange,
} from './intent-types.ts'

export function decideKind(input: {
  q: string
  timeRange?: AnswerTimeRange
  mediaTypes: readonly AnswerMediaType[]
  messageRef?: AnswerMessageReference
  entities: readonly string[]
  knownEntities: readonly string[]
  hasHistory: boolean
  hasReferenceContext: boolean
  context?: AnswerIntentContext
  sessionContact?: string
}): {
  kind: AnswerIntentKind
  confidence: number
  reason: string
  signals: string[]
  needsClarification?: boolean
  candidateKind?: AnswerIntentKind
} {
  const {
    q, timeRange, mediaTypes, messageRef, entities, knownEntities,
    hasHistory, hasReferenceContext, context, sessionContact,
  } = input
  const signals: string[] = []
  if (timeRange) signals.push(`time:${timeRange.label}`)
  if (mediaTypes.length > 0) signals.push(`media:${mediaTypes.join(',')}`)
  if (messageRef) signals.push(`message:${messageRef.reason}`)
  if (entities.length > 0) signals.push(`entity:${entities.join(',')}`)

  if (!q.trim()) {
    return { kind: 'clarify', confidence: 0.99, reason: '空问题，缺少可检索目标', signals, needsClarification: true }
  }

  if (CHITCHAT_RE.test(q) || CAPABILITY_RE.test(q)) {
    return { kind: 'open_qa', confidence: 0.96, reason: '寒暄或能力询问，无需检索微信数据', signals }
  }

  const hasMediaCue = mediaTypes.length > 0
  const hasTimelineCue = timeRange !== undefined || /时间线|经过|来龙去脉|回顾|复盘/.test(q)
  const hasAggregateCue = inferAggregationDimensions(q).length > 0 && /一共|总共|多少|几个|几次|几笔|最多|最少|排行|排名|平均|总额|总金额|统计|按天|按周|按月|按会话|按群/i.test(q)
  const hasCompareCue = COMPARE_RE.test(q)
  const hasRelationCue = RELATION_RE.test(q)
  const hasAttrCue = ENTITY_ATTR_RE.test(q)
  const hasWhoCue = WHO_RE.test(q)
  const hasLookupVerb = LOOKUP_VERB_RE.test(q)
  const hasOpenCue = OPEN_ANALYSIS_RE.test(q)
  const hasDeicticSession = DEICTIC_SESSION_RE.test(q)
  const hasPronoun = PERSON_PRONOUN_RE.test(q)
  const hasGenericRef = GENERIC_REFERENCE_RE.test(q)
  const hasTimelineVerb = TIMELINE_RE.test(q)
  const explicitEntity = entities[0]
  const contextContact = context?.activeContact || context?.lastEntity
  const inheritedContact = contextContact || sessionContact
  const entityContext = explicitEntity || inheritedContact
  const residue = q
    .replace(/最近|最新|上次|上一次|之前|刚才|刚刚|那个|这个|这些|那些|一下|帮我|请问|看看|查查|说说|聊聊/g, '')
    .replace(/[，,。.、？?！!：:；;\s]/g, '')

  if (hasDeicticSession) signals.push('session:current')
  if (hasPronoun) signals.push('contact:pronoun')
  if (hasPronoun && sessionContact && !contextContact) signals.push('contact:current-session')
  if (hasAggregateCue) signals.push('aggregate')
  if (hasRelationCue) signals.push('relation')
  if (hasTimelineCue) signals.push('timeline')

  if (hasMediaCue) {
    if (hasPronoun && !entityContext) {
      return {
        kind: 'clarify',
        candidateKind: 'content_media',
        confidence: 0.86,
        reason: `识别到${mediaTypes.join('/')}追问，但「他/她/对方」没有可继承联系人`,
        signals,
        needsClarification: true,
      }
    }
    const ambiguousMedia = messageRef?.kind === 'media' && !hasHistory && !hasReferenceContext
    if (ambiguousMedia) {
      return {
        kind: 'clarify',
        candidateKind: 'content_media',
        confidence: 0.84,
        reason: `识别到${mediaTypes.join('/')}追问，但历史里没有可定位的上一份资源`,
        signals,
        needsClarification: true,
      }
    }
    return {
      kind: 'content_media',
      confidence: messageRef ? 0.92 : 0.86,
      reason: `涉及${mediaTypes.join('/')}资源${messageRef ? '，且带消息指代' : ''}`,
      signals,
    }
  }

  if (
    messageRef?.kind === 'contextual'
    && !hasHistory
    && !hasReferenceContext
  ) {
    return {
      kind: 'clarify',
      candidateKind: 'lookup',
      confidence: 0.84,
      reason: '出现「这个/那个/它」等指代，但历史为空，无法确定指代对象',
      signals,
      needsClarification: true,
    }
  }

  if (messageRef && (messageRef.kind === 'ordinal' || messageRef.kind === 'latest' || messageRef.kind === 'previous' || messageRef.kind === 'contextual')) {
    return {
      kind: 'lookup',
      confidence: 0.9,
      reason: `消息引用明确：${messageRef.reason}`,
      signals,
    }
  }

  if (hasPronoun && !entityContext) {
    return {
      kind: 'clarify',
      candidateKind: hasTimelineVerb ? 'timeline' : 'lookup',
      confidence: 0.82,
      reason: '出现「他/她/对方」等代词，但历史与上下文中没有可继承的联系人',
      signals,
      needsClarification: true,
    }
  }

  if (hasPronoun && entityContext) {
    return {
      kind: hasTimelineVerb ? 'timeline' : 'lookup',
      confidence: 0.85,
      reason: `代词指向已继承联系人「${entityContext}」`,
      signals,
    }
  }

  if (hasAggregateCue) {
    return { kind: 'aggregate', confidence: 0.95, reason: '含数量/合计/排名/分组等聚合问法', signals }
  }

  if (hasRelationCue || (hasCompareCue && entities.length >= 2)) {
    return {
      kind: 'relation',
      confidence: hasCompareCue ? 0.93 : 0.9,
      reason: hasCompareCue ? '实体之间的对比问法' : '询问关系、互动或共同联系人',
      signals,
    }
  }

  // 「上周三我和李四聊了什么」首先问的是时间线；不能因为点名了李四就窄化成实体查找。
  if (hasTimelineCue && hasTimelineVerb && !hasAttrCue && !hasAggregateCue) {
    const deferred = inheritedContact ? `；联系人「${inheritedContact}」` : ''
    return {
      kind: 'timeline',
      confidence: timeRange ? 0.94 : 0.86,
      reason: `按时间/经过浏览${timeRange ? `（${timeRange.label}）` : ''}${deferred}`,
      signals,
    }
  }

  if (hasAttrCue || hasWhoCue) {
    return {
      kind: 'lookup',
      confidence: explicitEntity ? 0.95 : 0.82,
      reason: hasAttrCue ? '查找实体属性（电话/地址/账号等）' : '询问主体身份',
      signals,
    }
  }

  if (explicitEntity && (hasLookupVerb || q.length <= 28)) {
    return { kind: 'lookup', confidence: 0.88, reason: `点名实体「${explicitEntity}」并查找信息`, signals }
  }

  // 只有「怎么/什么」这类分析词、没有实际检索动作时，不能仅凭「看看」判 lookup。
  const hasConcreteLookup =
    hasLookupVerb
    && !/看看|看一下/.test(q)
    && !/怎么|什么情况|怎么回事|为什么|为何/.test(q)
  if (hasConcreteLookup && residue.length > 0) {
    return { kind: 'lookup', confidence: 0.78, reason: '含明确检索动词与检索目标', signals }
  }

  if (hasOpenCue) {
    return { kind: 'open_qa', confidence: 0.75, reason: '开放分析/解释问法', signals }
  }

  if (hasGenericRef) {
    if (!hasHistory && !hasReferenceContext) {
      return {
        kind: 'clarify',
        candidateKind: 'lookup',
        confidence: 0.84,
        reason: '出现「刚才/这个/那个」等指代，但历史为空，无法确定指代对象',
        signals,
        needsClarification: true,
      }
    }
    return {
      kind: 'lookup',
      confidence: 0.78,
      reason: '对话指代，沿用上一轮对象继续查',
      signals,
    }
  }

  if (hasTimelineVerb && (residue.length <= 4 || hasTimelineCue)) {
    return { kind: 'timeline', confidence: 0.8, reason: '泛问聊天内容/动态', signals }
  }

  if (hasTimelineCue) {
    const deferred = inheritedContact ? `；沿用联系人「${inheritedContact}」` : ''
    return {
      kind: 'timeline',
      confidence: timeRange ? 0.93 : 0.86,
      reason: `按时间/经过浏览${timeRange ? `（${timeRange.label}）` : ''}${deferred}`,
      signals,
    }
  }

  if (residue.length <= 2) {
    return {
      kind: 'clarify',
      confidence: 0.76,
      reason: '问题过于笼统，缺少会话、时间或检索对象',
      signals,
      needsClarification: true,
    }
  }

  return {
    kind: 'open_qa',
    confidence: knownEntities.length > 0 ? 0.56 : 0.52,
    reason: '未命中特定结构性意图，按开放问答处理',
    signals,
  }
}
