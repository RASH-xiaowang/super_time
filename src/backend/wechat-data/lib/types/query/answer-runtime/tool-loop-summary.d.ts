/**
 * trace 摘要（原 `tool-loop.ts` 第 592–629 行）。
 *
 * 这四条都是**纯读**：只把 trace / result 收成可展示的字符串，不重试、不改参数。
 *
 * @module answer-runtime/tool-loop-summary
 */
import type { ToolCallTrace } from './types.ts';
import type { ToolResult } from '../tools/types.ts';
/** 过程展示与操作日志只使用已脱敏的失败摘要。 */
export declare function traceFailureMessage(trace: ToolCallTrace): string;
/** 运行轨迹只保留稳定错误分类，错误正文仍只进入本机操作日志。 */
export declare function traceFailureDetail(trace: ToolCallTrace): string;
/** 成功工具的可展示结果快照；沿用回放层的脱敏、条数与长度上限。 */
export declare function resultTraceFields(result: ToolResult): Pick<ToolCallTrace, 'resultSummary' | 'resultDetail' | 'resultTruncated'>;
/**
 * 自定义工具集不在 `allTools` 时，`repairToolArguments` 找不到 schema；
 * 此时直接用它自己的 schema 走同一套归一化，避免把「工具存在」误判成未知工具。
 */
