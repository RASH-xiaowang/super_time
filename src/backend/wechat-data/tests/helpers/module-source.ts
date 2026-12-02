/**
 * 读「一个模块的全部实现文件」——后端侧的同一份判据。
 *
 * ## 为什么后端要自己有一份
 *
 * 前端那份在 `src/client/ui-wechat/src/client/test-helpers/module-source.ts`，
 * 但 `layer-direction.spec.ts` 明令：**后端/宿主那一侧不许 import 前端源码**
 * （哪怕只是测试辅助）。所以这里是一份就地实现 —— 判据相同，边界干净。
 *
 * ## 用法
 *
 * 模块按 M21 拆成 `<前缀>.ts` + `<前缀>-<子名>.ts` 之后，接线守卫不该再只读入口
 * （入口常常只剩转发）。改成读整族：`readModuleSources(dir, 'media.ts')`。
 *
 * @module module-source
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 收集一个模块及其拆分子文件的源码（按文件名排序后以 `\n` 拼接，结果可复现）。
 * @param dir - 目录绝对路径。
 * @param base - 主文件名（如 `media.ts`）；拆分文件按 `media-*.ts` 匹配。
 * @returns 拼接后的源码。
 */
export function readModuleSources(dir: string, base: string): string {
  const dot = base.lastIndexOf('.')
  const stem = dot >= 0 ? base.slice(0, dot) : base
  const ext = dot >= 0 ? base.slice(dot) : '.ts'
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp('^' + escaped + '(-[a-z0-9-]+)?' + ext.replace('.', '\\.') + '$')
  return readdirSync(dir)
    .filter((f) => re.test(f))
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n')
}
