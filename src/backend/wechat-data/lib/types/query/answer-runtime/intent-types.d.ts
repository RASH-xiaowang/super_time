/**
 * Answer runtime v2 的意图形状（原 `intent.ts` 第 30–43、55–217 行的类型块）。
 *
 * 这些形状是 6 个拆分模块之间的唯一契约：只含类型、零运行时依赖 ⇒ 谁引它都不会成环。
 *
 * @module answer-runtime/intent-types
 */
import type { IntentKind } from '../retrieval/types.ts';
/** 统一回答意图。 */
export type AnswerIntentKind = 'lookup' | 'aggregate' | 'relation' | 'timeline' | 'content_media' | 'open_qa' | 'clarify';
/** 兼容更短的领域命名。 */
export type AnswerIntent = AnswerIntentKind;
/** 所有统一意图，供 LLM 输出校验与外部枚举。 */
export type AnswerMediaType = 'image' | 'video' | 'file' | 'voice' | 'link' | 'sticker' | 'other';
/** 聚合维度。 */
export type AnswerAggregationDimension = 'count' | 'sum' | 'average' | 'ranking' | 'distinct' | 'group_by_session' | 'group_by_contact' | 'group_by_time' | 'group_by_keyword' | 'compare';
/** 时间粒度。 */
export type AnswerTimeGranularity = 'day' | 'week' | 'month' | 'year' | 'range' | 'unknown';
/** 时间范围的来源。 */
export type AnswerTimeSource = 'explicit' | 'inherited' | 'progression' | 'llm';
/** 结构化时间范围。 */
export interface AnswerTimeRange {
    from: string;
    to: string;
    granularity: AnswerTimeGranularity;
    source: AnswerTimeSource;
    label: string;
}
/** 历史消息的最小形状（与 Ask 的 history 对齐）。 */
export interface AnswerHistoryMessage {
    role: 'user' | 'assistant';
    content: string;
}
/** 从上一轮 trace / thread state 继承的上下文。 */
export interface AnswerIntentContext {
    activeSession?: string;
    activeContact?: string;
    lastTimeRange?: AnswerTimeRange | {
        from: string;
        to: string;
    };
    lastEntity?: string;
    lastReferencedMessage?: string;
    lastIntent?: AnswerIntentKind;
}
/** 场景允许的扩展分类选项（精确入口所需字段仍可直接传）。 */
export interface ClassifyAnswerIntentOptions {
    knownEntities?: string[];
    now?: Date;
    history?: ReadonlyArray<AnswerHistoryMessage>;
    /** 当前会话 username；用于解析「这个群 / 当前会话」。 */
    currentSession?: string;
    /** 当前会话显示名；单聊里用于把「他/她/对方」解析成联系人本人。 */
    currentSessionName?: string;
    /** 当前会话类型；缺省时按 username 的 `@chatroom` 后缀判断。 */
    currentSessionKind?: 'private' | 'group';
    /** 已知会话名或 username，用于显式会话点名。 */
    knownSessions?: string[];
    /** 已知联系人名。 */
    knownContacts?: string[];
    /** 上一轮结构化上下文。 */
    context?: AnswerIntentContext;
    /** 预置的 LLM 建议；运行时异步拿到后可用 `applyAnswerIntentSuggestion` 合并。 */
    llmSuggestion?: AnswerIntentLlmSuggestion;
    /** 规则置信度低于该值时才采纳 LLM 的意图覆盖；默认 0.72。 */
    llmOverrideThreshold?: number;
}
/** 兼容别名。 */
export type AnswerIntentOptions = ClassifyAnswerIntentOptions;
/** 消息引用提示。 */
export interface AnswerMessageReference {
    kind: 'ordinal' | 'latest' | 'previous' | 'contextual' | 'media';
    ordinal?: number;
    fromEnd?: boolean;
    mediaTypes?: AnswerMediaType[];
    session?: string;
    explicit: boolean;
    reason: string;
}
/** 主运行时可直接消费的范围提示。 */
export interface AnswerScopeHints {
    session?: string;
    contact?: string;
    from?: string;
    to?: string;
    media?: AnswerMediaType;
    ordinal?: number;
    /** `session` 未解析但用户明确指当前会话时使用。 */
    sessionRef?: 'current';
    mediaTypes?: AnswerMediaType[];
    messageRef?: AnswerMessageReference;
    timeRange?: AnswerTimeRange;
    aggregationDimensions?: AnswerAggregationDimension[];
    relationTargets?: string[];
    entities?: string[];
}
/** 用户显式重述的范围字段。 */
export type AnswerScopeField = 'session' | 'contact' | 'timeRange' | 'messageRef' | 'mediaTypes' | 'aggregation' | 'relationTargets';
/** 统一分类结果。 */
export interface AnswerIntentDecision {
    /** 统一意图。 */
    kind: AnswerIntentKind;
    /** 可直接传给旧检索流水线的意图。 */
    legacy: IntentKind;
    /** 问题是否带「最近 / 最新 / 这几天」等时间排序语义。 */
    recency: boolean;
    /** 0~1；越高越不应让 LLM 覆盖。 */
    confidence: number;
    /** 可解释依据。 */
    reason: string;
    /** 建议调用的工具名（按优先级排序）。 */
    toolHints: string[];
    /** 主运行时是否应先澄清再检索。 */
    needsClarification?: boolean;
    /** 主运行时可直接消费的范围字段。 */
    scopeHints?: AnswerScopeHints;
    /** 人类可读的线索（最多若干条）。 */
    signals?: string[];
    /** 用户本轮显式重述的字段；未列出的字段可继承线程状态。 */
    overrides?: AnswerScopeField[];
    /** 分类器来源。 */
    classifier?: 'rules' | 'llm' | 'hybrid';
    /** 若 kind=clarify，保留补全上下文后本来要走的意图。 */
    candidateKind?: AnswerIntentKind;
}
/** LLM 分类建议；所有字段都可选，非法值会被丢弃。 */
export interface AnswerIntentLlmSuggestion {
    kind?: AnswerIntentKind | string;
    confidence?: number;
    reason?: string;
    toolHints?: string[];
    needsClarification?: boolean;
    scopeHints?: {
        session?: string;
        contact?: string;
        from?: string;
        to?: string;
        media?: string;
        ordinal?: number;
    };
}
/** 注入式轻量 LLM 分类器（signal 用于独立 deadline）。 */
export type AnswerIntentLlmClassifier = (input: {
    question: string;
    rule: AnswerIntentDecision;
    now: Date;
    signal?: AbortSignal;
}) => Promise<AnswerIntentLlmSuggestion | null> | AnswerIntentLlmSuggestion | null;
