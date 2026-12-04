/**
 * 自建工具的试运行。
 *
 * 只按当前表单打一次，不写入注册表。公开查询走公网 HTTPS；
 * 预设封装调用被选中的内置工具；固定回答直接把文本返回来。
 */
import { allTools } from './tools/registry.ts'
import type { ToolResult } from './tools/types.ts'
import { validateHttpLookup, executeHttpLookup } from './http-lookup-tools.ts'
import type { HttpLookupTool } from './http-lookup-tools.ts'

type PreviewRead = (
  url: string,
  options: { signal: AbortSignal; headers?: Record<string, string> },
) => Promise<{ text: string; contentType: string }>
import { toolCallResultText } from './reply-tools/observe.ts'
import type { LocalToolPreviewInput, LocalToolPreviewResult } from '../types-local-tools.ts'

const PREVIEW_MS = 8000

export async function previewLocalTool(
  decryptedDir: string,
  input: LocalToolPreviewInput | undefined,
  read?: PreviewRead,
): Promise<LocalToolPreviewResult> {
  const kind = input?.kind
  if (kind === 'answer') return previewAnswer(input?.answer)
  if (kind === 'http') return previewHttp(input, read)
  if (kind === 'alias') return previewAlias(decryptedDir, input)
  return { ok: false, error: '请先选择执行方式' }
}

function previewAnswer(answer: string | undefined): LocalToolPreviewResult {
  const text = (answer ?? '').trim()
  if (text === '') return { ok: false, error: '先写一段固定回答' }
  return { ok: true, text: text.slice(0, 2000) }
}

async function previewHttp(
  input: LocalToolPreviewInput | undefined,
  read?: PreviewRead,
): Promise<LocalToolPreviewResult> {
  const checked = validateHttpLookup({
    title: '试运行',
    description: '试运行',
    kind: 'http',
    httpUrl: input?.httpUrl,
    httpParams: input?.httpParams,
    httpResultPath: input?.httpResultPath,
    httpResultLabels: input?.httpResultLabels,
  })
  if (!checked.ok) return { ok: false, error: checked.error }
  const tool: HttpLookupTool = {
    name: 'preview',
    title: '试运行',
    description: '试运行',
    url: checked.url,
    spec: checked.spec,
  }
  try {
    const signal = AbortSignal.timeout(PREVIEW_MS)
    const args = input?.args ?? {}
    const result = read === undefined
      ? await executeHttpLookup(tool, args, signal)
      : await executeHttpLookup(tool, args, signal, read)
    if (!result.ok) return { ok: false, error: httpErrorText(result.code) }
    const text = toolCallResultText(result.data)
    return { ok: true, text: text === '' ? '查询成功，但没有可展示的结果' : text }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return { ok: false, error: message === '' ? '查询失败' : message }
  }
}

function httpErrorText(code: string | undefined): string {
  if (code === 'invalid_tool_arguments') return '参数没填全，或取值不在可选项里'
  return code === undefined || code === '' ? '查询失败' : code
}

async function previewAlias(
  decryptedDir: string,
  input: LocalToolPreviewInput | undefined,
): Promise<LocalToolPreviewResult> {
  const targetName = (input?.target ?? '').trim()
  const tool = allTools.find((item) => item.name === targetName)
  if (tool === undefined) return { ok: false, error: targetName === '' ? '先选择要封装的内置工具' : `被封装的内置工具不存在：${targetName}` }
  const merged: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input?.fixed ?? {})) {
    if (value.trim() !== '') merged[key] = value.trim()
  }
  for (const [key, value] of Object.entries(input?.args ?? {})) {
    if (value.trim() !== '') merged[key] = value.trim()
  }
  if (Object.keys(merged).length === 0) return { ok: false, error: '先填固定值，或在试运行里填这次要查的参数' }
  try {
    const result = await tool.run(merged, {
      decryptedDir,
      wechatDataEnabled: true,
      signal: AbortSignal.timeout(PREVIEW_MS),
    })
    return result.ok ? { ok: true, text: summarizeToolResult(result) } : { ok: false, error: result.error ?? '调用失败' }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return { ok: false, error: message === '' ? '调用失败' : message }
  }
}

function summarizeToolResult(result: ToolResult): string {
  const lines: string[] = []
  if (result.note !== undefined && result.note !== '') lines.push(result.note)
  for (const fact of (result.facts ?? []).slice(0, 4)) lines.push(fact.title + '：' + fact.body)
  for (const hit of result.hits.slice(0, 5)) {
    const head = [hit.name, hit.time].filter((part) => part !== '').join(' · ')
    const snippet = hit.snippet.trim().slice(0, 160)
    lines.push(snippet === '' ? head : head + '\n' + snippet)
  }
  if (result.hits.length > 5) lines.push('还有 ' + String(result.hits.length - 5) + ' 条')
  const text = lines.join('\n').trim()
  return (text === '' ? '调用成功，没有返回内容' : text).slice(0, 1200)
}
