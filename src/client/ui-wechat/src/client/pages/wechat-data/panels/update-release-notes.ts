/**
 * 软件更新说明的解析与排版。
 *
 * electron-updater 从 latest.yml 拿来的说明经常是 HTML（标题、列表、代码）。
 * 设置卡如果直接当文本渲染，标签会原样出现在界面上。这里只认标题、列表和段落，
 * 其余标签丢掉，再交给样式层排成可读的说明。
 */

export interface ReleaseNoteSection {
  title: string
  items: string[]
}

export interface ReleaseNotesView {
  sections: ReleaseNoteSection[]
  notes: string[]
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

/** 去掉标签，保留代码标签里的文字。 */
function plainText(value: string): string {
  return decodeEntities(value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n'))
    .replace(/\s+/g, ' ')
    .trim()
}

function listItems(html: string): string[] {
  const items: string[] = []
  const re = /<li[^>]*>([\s\S]*?)<\/li>/gi
  let match = re.exec(html)
  while (match !== null) {
    const text = plainText(match[1] ?? '')
    if (text !== '') items.push(text)
    match = re.exec(html)
  }
  return items
}

function parseHtml(raw: string): ReleaseNotesView {
  const sections: ReleaseNoteSection[] = []
  const notes: string[] = []
  let current: ReleaseNoteSection | null = null
  const re = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>|<ul[^>]*>([\s\S]*?)<\/ul>|<ol[^>]*>([\s\S]*?)<\/ol>|<p[^>]*>([\s\S]*?)<\/p>/gi
  let match = re.exec(raw)
  let matched = false
  while (match !== null) {
    matched = true
    if (match[1] !== undefined) {
      const title = plainText(match[1])
      current = { title, items: [] }
      if (title !== '') sections.push(current)
    } else if (match[2] !== undefined || match[3] !== undefined) {
      const items = listItems(match[2] ?? match[3] ?? '')
      if (current === null) {
        current = { title: '更新内容', items: [] }
        sections.push(current)
      }
      current.items.push(...items)
    } else if (match[4] !== undefined) {
      const text = plainText(match[4])
      if (text !== '') notes.push(text)
    }
    match = re.exec(raw)
  }
  if (!matched) {
    const text = plainText(raw)
    if (text !== '') notes.push(text)
  }
  return { sections: sections.filter((section) => section.title !== '' || section.items.length > 0), notes }
}

function parseMarkdown(raw: string): ReleaseNotesView {
  const sections: ReleaseNoteSection[] = []
  const notes: string[] = []
  let current: ReleaseNoteSection | null = null
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed)
    if (heading !== null) {
      current = { title: heading[2]?.trim() ?? '', items: [] }
      if (current.title !== '') sections.push(current)
      continue
    }
    const item = /^[-*]\s+(.+)$/.exec(trimmed)
    if (item !== null) {
      if (current === null) {
        current = { title: '更新内容', items: [] }
        sections.push(current)
      }
      current.items.push(item[1]?.trim() ?? '')
      continue
    }
    notes.push(trimmed)
  }
  return { sections, notes }
}

/** 把更新说明收成标题、条目和附注。HTML 与 Markdown 都认。 */
export function parseReleaseNotes(raw: string): ReleaseNotesView {
  const text = raw.trim()
  if (text === '') return { sections: [], notes: [] }
  if (/<\/?[a-z][^>]*>/i.test(text)) return parseHtml(text)
  return parseMarkdown(text)
}
