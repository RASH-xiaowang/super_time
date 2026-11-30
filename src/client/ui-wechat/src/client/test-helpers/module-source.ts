/**
 * 读「一个模块的全部实现文件」。
 *
 * ## 为什么需要它
 *
 * 本仓的接线守卫习惯用「读源码文本 + 正则断言」来钉形状（见 docs/CONTRIBUTING §5）。
 * 这种做法隐含一个假设：**一个模块就是一个文件**。而 M21 又要求单文件 ≤1000 行，
 * 于是模块迟早会被拆开 —— 拆分那一刻，所有直接读 `graph-model.ts` 的守卫会一起变红，
 * 而它们红的原因是「文件里那段代码搬走了」，不是「行为坏了」。2026-11-29 的拆分
 * 一次性撞红了 8 条，就是这个原因。
 *
 * 正确做法不是把每条守卫都改一遍，而是**让它们读「这个模块的全部文件」**：
 * 按 `<前缀>(-<子名>)?.ts` 收集，按名字排序后拼接。这样再拆一次也不用动守卫。
 *
 * ⚠️ 只在**拼接顺序会影响结论**时才需要关心顺序：本仓的用法都是「某形状必须出现
 * N 次」「某形状必须不出现」，与顺序无关，所以按文件名排序即可（结果可复现）。
 *
 * @param dir - 目录（绝对路径）。
 * @param base - 模块主文件名，如 `graph-model.ts`。
 * @returns 全部实现文件的源码，以 `\n` 拼接。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 收集一个模块及其拆分子文件的源码。
 * @param dir - 目录绝对路径。
 * @param base - 主文件名（如 `graph-model.ts`）；拆分文件按 `graph-model-*.ts` 匹配。
 * @returns 拼接后的源码。
 */
export function readModuleSources(dir: string, base: string): string {
  const dot = base.lastIndexOf('.')
  const stem = dot >= 0 ? base.slice(0, dot) : base
  const ext = dot >= 0 ? base.slice(dot) : '.ts'
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp('^' + escaped + '(-[a-z0-9-]+)?' + ext.replace('.', '\\.') + '$')
  const files = readdirSync(dir).filter((f) => re.test(f)).sort()
  return files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n')
}
