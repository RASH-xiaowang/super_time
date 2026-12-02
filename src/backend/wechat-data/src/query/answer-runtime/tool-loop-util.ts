/**
 * `isRecord` —— 主循环与 trace 摘要共用的最小类型闸门（原 `tool-loop.ts` 第 482–484 行）。
 *
 * 单独成文件的理由：两处都要它，而放任一实现文件都会让另一个反向 import。
 *
 * @module answer-runtime/tool-loop-util
 */

/** 普通对象判定（排除 null 与数组）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
