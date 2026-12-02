import type { AnswerIntentDecision, AnswerIntentLlmClassifier, AnswerIntentLlmSuggestion, ClassifyAnswerIntentOptions } from './intent-types.ts';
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
export declare function classifyAnswerIntent(question: string, opts?: ClassifyAnswerIntentOptions): AnswerIntentDecision;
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
export declare function applyAnswerIntentSuggestion(rule: AnswerIntentDecision, suggestion: AnswerIntentLlmSuggestion | null | undefined, options?: {
    overrideThreshold?: number;
}): AnswerIntentDecision;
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
export declare function classifyAnswerIntentWithLlm(question: string, opts?: ClassifyAnswerIntentOptions, llm?: AnswerIntentLlmClassifier): Promise<AnswerIntentDecision>;
