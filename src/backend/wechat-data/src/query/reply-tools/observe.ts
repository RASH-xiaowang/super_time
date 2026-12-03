/**
 * 把一次工具调用整理成能写进回复留痕的短文本。
 *
 * 参数和结果都截断：留痕是给本机详情看的，不把整段网页或完整 JSON 塞进任务库。
 */
const TOOL_LOG_MAX = 800

/** 模型传入的参数。空对象不记。 */
export function toolCallArgumentsText(raw: string): string {
  const text = raw.trim()
  if (text === '' || text === '{}') return ''
  try {
    const value = JSON.parse(text) as unknown
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const lines = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined && item !== null && item !== '')
        .map(([key, item]) => key + ': ' + (typeof item === 'string' ? item : JSON.stringify(item)))
      return lines.join('\n').slice(0, TOOL_LOG_MAX)
    }
  } catch {
    // 不是 JSON 时保留原文，至少能看到模型传了什么。
  }
  return text.slice(0, TOOL_LOG_MAX)
}

/** 工具返回里对人有用的字段。公开查询优先展示 value / label / info。 */
export function toolCallResultText(data: unknown): string {
  if (data === undefined || data === null) return ''
  if (typeof data === 'string') return data.slice(0, TOOL_LOG_MAX)
  if (typeof data !== 'object' || Array.isArray(data)) return JSON.stringify(data).slice(0, TOOL_LOG_MAX)
  const row = data as Record<string, unknown>
  const lines: string[] = []
  for (const key of ['value', 'label', 'info', 'result', 'text']) {
    const item = row[key]
    if (item === undefined || item === null || item === '') continue
    lines.push(key + ': ' + (typeof item === 'string' ? item : JSON.stringify(item)))
  }
  if (lines.length > 0) return lines.join('\n').slice(0, TOOL_LOG_MAX)
  return JSON.stringify(row).slice(0, TOOL_LOG_MAX)
}
