import type { ReplyToolContext, ReplyToolResult } from './types.ts'
import { replyToolError } from './types.ts'
import { readReplyPublicHttps, throwIfReplyAborted } from './public-http.ts'
import { replyDate } from './local.ts'

/** 某一天的法定节假日和农历。见 https://uapis.cn/docs/api-reference/get-misc-holiday-calendar */
const HOLIDAY_URL = 'https://uapis.cn/api/v1/misc/holiday-calendar'

interface HolidayEvent { date?: unknown; name?: unknown; type?: unknown }
interface HolidayDay {
  date?: unknown
  weekday_cn?: unknown
  is_workday?: unknown
  is_rest_day?: unknown
  legal_holiday_name?: unknown
  legal_holiday_type?: unknown
  solar_festival?: unknown
  lunar_festival?: unknown
  solar_term?: unknown
  lunar_month_name?: unknown
  lunar_day_name?: unknown
  ganzhi_year?: unknown
}
interface HolidayPayload { days?: HolidayDay[]; nearby?: { previous?: Array<{ events?: HolidayEvent[] }>; next?: Array<{ events?: HolidayEvent[] }> } }

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function names(groups: Array<{ events?: HolidayEvent[] }> | undefined): string[] {
  const found: string[] = []
  for (const group of groups ?? []) {
    for (const event of group.events ?? []) {
      const name = text(event.name)
      if (name !== '' && !found.includes(name)) found.push(name)
      if (found.length >= 3) return found
    }
  }
  return found
}

/** 查某一天放不放假、农历和前后节日。只把日期交给接口。 */
export async function replyHoliday(args: Record<string, unknown>, ctx: ReplyToolContext): Promise<ReplyToolResult> {
  if (ctx.config.weatherProvider !== 'uapis') return replyToolError('uapi_not_configured')
  if (!/放假|农历|调休|节气|节假日|万年历/.test(ctx.publicText)) return replyToolError('holiday_not_in_target')
  const region = args['region'] === 'HK' ? 'HK' : 'CN'
  if (region === 'HK' && !ctx.publicText.includes('香港')) return replyToolError('region_not_in_target')
  const timezone = 'Asia/Shanghai'
  const now = (ctx.now ?? (() => new Date()))()
  const today = replyDate(now, timezone)
  const day = String(args['date'] ?? 'today')
  const date = day === 'tomorrow' ? replyDate(now, timezone, 1) : day === 'today' ? today : day
  if (/(明天|tomorrow)/i.test(ctx.publicText) && date !== replyDate(now, timezone, 1)) return replyToolError('holiday_date_target_mismatch')
  const delta = (Date.parse(date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(delta) || delta < -366 || delta > 366) return replyToolError('holiday_date_out_of_range')
  const url = new URL(HOLIDAY_URL)
  url.searchParams.set('date', date)
  url.searchParams.set('region', region)
  url.searchParams.set('include_nearby', 'true')
  url.searchParams.set('nearby_limit', '3')
  url.searchParams.set('timezone', timezone)
  const read = ctx.read ?? readReplyPublicHttps
  let data: HolidayPayload
  try {
    data = JSON.parse((await read(url.toString(), { signal: ctx.signal })).text) as HolidayPayload
  } catch (error) {
    if (error instanceof Error && error.message === 'public_http_400') return replyToolError('holiday_unavailable')
    throw error
  }
  throwIfReplyAborted(ctx.signal)
  const slot = (data.days ?? []).find((item) => text(item.date) === date)
  if (slot === undefined) return replyToolError('holiday_unavailable')
  const lunar = [text(slot.lunar_month_name), text(slot.lunar_day_name)].filter((part) => part !== '').join('')
  const fetchedAt = now.toISOString()
  return {
    ok: true,
    data: {
      date,
      region,
      timezone,
      weekday: text(slot.weekday_cn),
      rest: slot.is_rest_day === true,
      workday: slot.is_workday === true,
      legalHoliday: text(slot.legal_holiday_name),
      legalType: text(slot.legal_holiday_type),
      lunar,
      solarFestival: text(slot.solar_festival),
      lunarFestival: text(slot.lunar_festival),
      solarTerm: text(slot.solar_term),
      yearName: text(slot.ganzhi_year),
      previousHolidays: names(data.nearby?.previous),
      nextHolidays: names(data.nearby?.next),
      note: '法定休假和调休以返回的 rest/workday 为准。农历来自同一天的万年历，没有就不要编。',
    },
    sources: [{ title: 'UAPI 节假日与万年历', url: url.toString(), fetchedAt, date, timezone }],
  }
}
