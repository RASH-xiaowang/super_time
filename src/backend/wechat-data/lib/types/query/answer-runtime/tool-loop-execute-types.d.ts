/**
 * `executeTool` 的入参与结果（原 `tool-loop.ts` 第 84–102 行）。
 *
 * 单独一份的原因：主循环与执行块都要这几个类型，放在任一实现文件里都会让另一个
 * 反向 import。
 *
 * @module answer-runtime/tool-loop-execute-types
 */
import type { ToolCallTrace, ToolLoopInput } from './types.ts';
import type { ToolResult } from '../tools/types.ts';
export interface ExecuteInput {
    name: string;
    args: Record<string, unknown>;
    callId: string;
    traceIndex: number;
    round: number;
    loop: ToolLoopInput;
    deadlineMs: number;
}
export interface ExecuteOutcome {
    result: ToolResult;
    trace: ToolCallTrace;
    /** 本次调用实际允许的最大尝试次数（预检失败时为 1）。 */
    maxAttempts: number;
    /** 实际执行/缓存命中的规范化参数键；参数无效或未执行时为空。 */
    cacheKey?: string;
}
