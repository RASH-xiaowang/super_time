import type { ReplyToolContext, ReplyToolResult } from './types.ts'
import { replyToolError } from './types.ts'
import { readReplyPublicHttps, throwIfReplyAborted } from './public-http.ts'

/** 当前热榜。只传平台代号，不传关键词，也不查历史。见 https://uapis.cn/docs/api-reference/get-misc-hotboard */
const HOTBOARD_URL = 'https://uapis.cn/api/v1/misc/hotboard'
const HOTBOARD_LIMIT = 8

export const HOTBOARD_TYPES = [
  'weibo', 'zhihu', 'douyin', 'bilibili', 'baidu', 'toutiao', 'kuaishou', 'tieba',
  'thepaper', 'sspai', 'ithome', 'juejin', '36kr', 'netease-music', 'weread', 'earthquake', 'weatheralarm',
] as const

interface HotItem { index?: unknown; title?: unknown; hot_value?: unknown; url?: unknown }
interface HotPayload { code?: unknown; type?: unknown; update_time?: unknown; list?: HotItem[] }

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/** 查实时热榜。请求里只有平台代号；消息里没提热搜或热榜就不查。 */
export async function replyHotboard(args: Record<string, unknown>, ctx: ReplyToolContext): Promise<ReplyToolResult> {
  if (ctx.config.weatherProvider !== 'uapis') return replyToolError('uapi_not_configured')
  if (!/热搜|热榜/.test(ctx.publicText)) return replyToolError('hotboard_not_in_target')
  const type = String(args['type'] ?? '')
  const url = new URL(HOTBOARD_URL)
  url.searchParams.set('type', type)
  const read = ctx.read ?? readReplyPublicHttps
  let data: HotPayload
  try {
    data = JSON.parse((await read(url.toString(), { signal: ctx.signal })).text) as HotPayload
  } catch (error) {
    if (error instanceof Error && (error.message === 'public_http_400' || error.message === 'public_http_404')) return replyToolError('hotboard_unavailable')
    throw error
  }
  throwIfReplyAborted(ctx.signal)
  if (typeof data.code === 'string' && data.code !== '') return replyToolError('hotboard_unavailable')
  const items = (Array.isArray(data.list) ? data.list : []).slice(0, HOTBOARD_LIMIT).flatMap((item) => {
    const title = text(item.title, 80)
    const link = text(item.url, 300)
    if (title === '' || !/^https:\/\//.test(link)) return []
    return [{ index: typeof item.index === 'number' ? item.index : null, title, hotValue: text(item.hot_value, 24), url: link }]
  })
  if (items.length === 0) return replyToolError('hotboard_empty')
  const fetchedAt = (ctx.now ?? (() => new Date()))().toISOString()
  return {
    ok: true,
    data: {
      type,
      updateTime: text(data.update_time, 40),
      items,
      note: '这是当前热榜的前几条，不是完整榜单，也不能当成历史热搜。',
    },
    sources: [{ title: 'UAPI 热榜', url: url.toString(), fetchedAt }],
  }
}
