/**
 * trace 摘要（原 `tool-loop.ts` 第 592–629 行）。
 *
 * 这四条都是**纯读**：只把 trace / result 收成可展示的字符串，不重试、不改参数。
 *
 * @module answer-runtime/tool-loop-summary
 */
import type { ToolCallTrace } from './types.ts'
import type { ToolResult } from '../tools/types.ts'
import { serializeResult } from './tool-replay.ts'

/** 过程展示与操作日志只使用已脱敏的失败摘要。 */
export function traceFailureMessage(trace: ToolCallTrace): string {
  return trace.errorMessage ?? trace.note ?? '失败'
}

/** 运行轨迹只保留稳定错误分类，错误正文仍只进入本机操作日志。 */
export function traceFailureDetail(trace: ToolCallTrace): string {
  if (trace.deadlineExceeded === true) return '工具调用超时'
  return trace.errorClass === undefined
    ? '工具调用失败'
    : `工具调用失败（${trace.errorClass}）`
}

/** 成功工具的可展示结果快照；沿用回放层的脱敏、条数与长度上限。 */
export function resultTraceFields(result: ToolResult): Pick<
  ToolCallTrace,
  'resultSummary' | 'resultDetail' | 'resultTruncated'
> {
  if (!result.ok) return {}
  const hits = Array.isArray(result.hits) ? result.hits.length : 0
  const facts = Array.isArray(result.facts) ? result.facts.length : 0
  const detail = serializeResult(result)
  const summary = [
    hits > 0 ? `${String(hits)} 条命中` : '未命中原文',
    facts > 0 ? `${String(facts)} 条事实` : '',
    result.note?.trim() ?? '',
  ].filter(Boolean).join(' · ')
  return {
    resultSummary: summary,
    resultDetail: detail,
    ...(hits > 12 || facts > 4 || detail.endsWith('…') ? { resultTruncated: true } : {}),
  }
}

/**
 * 自定义工具集不在 `allTools` 时，`repairToolArguments` 找不到 schema；
 * 此时直接用它自己的 schema 走同一套归一化，避免把「工具存在」误判成未知工具。
 */
