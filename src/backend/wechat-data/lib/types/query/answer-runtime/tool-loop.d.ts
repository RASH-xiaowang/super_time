import { summarizeToolArguments } from './trace.ts';
import type { ToolLoopInput, ToolLoopResult } from './types.ts';
/**
 * 跑工具循环。
 *
 * @param input - 见 {@link ToolLoopInput}。
 * @returns 最终消息、trace 与去重后的工具结果。
 */
export declare function runToolLoop(input: ToolLoopInput): Promise<ToolLoopResult>;
export { summarizeToolArguments };
