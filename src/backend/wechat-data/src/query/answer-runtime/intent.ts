/**
 * Answer runtime v2 的统一意图识别。
 *
 * 这一层不替代 `query/retrieval/intent.ts`：旧分类器继续服务检索流水线，
 * 这里把它映射成更适合「工具调用 + 多轮上下文」的统一意图，并补上旧分类器
 * 没有表达的范围线索：会话、联系人、时间、消息序号、媒体类型、聚合维度。
 *
 * 设计约束：
 * 1. 规则分类是默认路径，零网络、可离线、可单测；
 * 2. LLM 只是注入式补充，未注入时不依赖模型；
 * 3. LLM 不得覆盖规则已经高置信识别的明确问法，只能补字段或修正低置信结果；
 * 4. 每个结论都带 reason / confidence / toolHints，可直接写入 AnswerTrace。
 *
 * ## 2026-11-29：拆成 6 份（M21 单文件 ≤1000 行）
 *
 * 依赖单向：`classify → kind → scope → time → patterns → types`。
 * 本文件只剩逐条转发（**不用 `export *`**，免得把子模块为互相引用而多导出的内部名泄漏出去）。
 * 既有 import 点一行都不用改。
 *
 * @module query/answer-runtime/intent
 */

export type {
  AnswerAggregationDimension,
  AnswerHistoryMessage,
  AnswerIntent,
  AnswerIntentContext,
  AnswerIntentDecision,
  AnswerIntentKind,
  AnswerIntentLlmClassifier,
  AnswerIntentLlmSuggestion,
  AnswerIntentOptions,
  AnswerMediaType,
  AnswerMessageReference,
  AnswerScopeField,
  AnswerScopeHints,
  AnswerTimeGranularity,
  AnswerTimeRange,
  AnswerTimeSource,
  ClassifyAnswerIntentOptions,
} from './intent-types.ts'
export { ANSWER_INTENT_KINDS } from './intent-constants.ts'
export { isAnswerIntentKind, mapLegacyIntent, toLegacyIntent } from './intent-legacy.ts'
export { resolvePrivateSessionContact } from './intent-util.ts'
export { resolveAnswerTimeRange } from './intent-time.ts'
export { inferMediaTypesFromText } from './intent-scope.ts'
export { applyAnswerIntentSuggestion, classifyAnswerIntent } from './intent-classify.ts'
export { classifyAnswerIntentWithLlm } from './intent-classify.ts'
