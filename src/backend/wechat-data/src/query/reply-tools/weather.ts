import type { ReplyToolContext, ReplyToolResult } from './types.ts'
import { replyToolError } from './types.ts'
import { readReplyPublicHttps, throwIfReplyAborted } from './public-http.ts'
import { replyDate } from './local.ts'

/** 免费天气接口，城市名直接查，不需要 Key。见 https://uapis.cn/docs/api-reference/get-misc-weather */
const WEATHER_URL = 'https://uapis.cn/api/v1/misc/weather'

interface ForecastDay {
  date?: string
  temp_max?: unknown
  temp_min?: unknown
  weather_day?: unknown
  weather_night?: unknown
  precip?: unknown
}
interface ForecastHour { time?: unknown; pop?: unknown }
interface WeatherPayload {
  code?: unknown
  province?: unknown
  city?: unknown
  district?: unknown
  weather?: unknown
  weather_icon?: unknown
  temperature?: unknown
  humidity?: unknown
  wind_direction?: unknown
  wind_power?: unknown
  precipitation?: unknown
  report_time?: unknown
  forecast?: ForecastDay[]
  hourly_forecast?: ForecastHour[]
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 查目标消息里点名的城市。只把城市名交给 UAPI，日期在本机算。
 * 已保存的 Open-Meteo 选项在读配置时改写成 `uapis`，这里只认新值。
 */
export async function replyWeather(args: Record<string, unknown>, ctx: ReplyToolContext): Promise<ReplyToolResult> {
  if (ctx.config.weatherProvider !== 'uapis') return replyToolError('weather_provider_not_configured')
  const city = String(args['city'] ?? '').trim()
  const normalized = (s: string): string => s.toLowerCase().replace(/[市县区\s]/g, '')
  if (!/^[\p{L} .'-]{2,40}$/u.test(city) || !normalized(ctx.publicText).includes(normalized(city))) return replyToolError('city_not_in_target')
  const region = typeof args['region'] === 'string' ? args['region'].trim() : ''
  if (region && (!/^[\p{L} .'-]{2,40}$/u.test(region) || !normalized(ctx.publicText).includes(normalized(region)))) return replyToolError('region_not_in_target')
  const timezone = 'Asia/Shanghai'
  const now = (ctx.now ?? (() => new Date()))()
  const today = replyDate(now, timezone)
  const day = String(args['date'] ?? 'today')
  const date = day === 'tomorrow' ? replyDate(now, timezone, 1) : day === 'today' ? today : day
  if (/(明天|tomorrow)/i.test(ctx.publicText) && date !== replyDate(now, timezone, 1)) return replyToolError('weather_date_target_mismatch')
  const delta = (Date.parse(date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(delta) || delta < 0 || delta > 6) return replyToolError('weather_date_out_of_range')
  const url = new URL(WEATHER_URL)
  url.searchParams.set('city', city)
  url.searchParams.set('forecast', 'true')
  url.searchParams.set('hourly', 'true')
  url.searchParams.set('extended', 'true')
  url.searchParams.set('lang', 'zh')
  const read = ctx.read ?? readReplyPublicHttps
  let data: WeatherPayload
  try {
    data = JSON.parse((await read(url.toString(), { signal: ctx.signal })).text) as WeatherPayload
  } catch (error) {
    if (error instanceof Error && error.message === 'public_http_404') return replyToolError('weather_city_not_found')
    throw error
  }
  throwIfReplyAborted(ctx.signal)
  const place = text(data.city)
  if (data.code === 'NOT_FOUND' || place === '') return replyToolError('weather_city_not_found')
  const slot = (Array.isArray(data.forecast) ? data.forecast : []).find((item) => item.date === date)
  const currentTemp = num(data.temperature)
  if (args['mode'] === 'current' && (date !== today || currentTemp === null)) return replyToolError('weather_current_unavailable')
  if (args['mode'] !== 'current' && slot === undefined) return replyToolError('weather_forecast_unavailable')
  const weather = text(slot?.weather_day) || (date === today ? text(data.weather) : '')
  const temperatureMaxC = num(slot?.temp_max)
  const temperatureMinC = num(slot?.temp_min)
  if (args['mode'] !== 'current' && weather === '' && temperatureMaxC === null && temperatureMinC === null) return replyToolError('weather_forecast_incomplete')
  const pops = (Array.isArray(data.hourly_forecast) ? data.hourly_forecast : [])
    .filter((hour) => text(hour.time).slice(0, 10) === date)
    .map((hour) => num(hour.pop))
    .filter((value): value is number => value !== null && value >= 0 && value <= 100)
  const fetchedAt = now.toISOString()
  return {
    ok: true,
    data: {
      location: { city: place, region: text(data.province), district: text(data.district) },
      kind: args['mode'] === 'current' ? 'current' : 'forecast',
      date,
      timezone,
      weather,
      weatherNight: text(slot?.weather_night),
      rainProbabilityPercent: pops.length > 0 ? Math.max(...pops) : null,
      precipitationMm: num(slot?.precip) ?? (date === today ? num(data.precipitation) : null),
      temperatureMinC,
      temperatureMaxC,
      temperatureC: date === today ? currentTemp : null,
      weatherCode: text(data.weather_icon) || null,
      humidity: num(data.humidity),
      wind: [text(data.wind_direction), text(data.wind_power)].filter((part) => part !== '').join(' '),
      fetchedAt,
      providerIssuedAt: text(data.report_time) || null,
      note: 'UAPI 天气实况与最多 7 天预报。降雨概率是该日逐小时预报里的最高值；没有这个字段时为 null，不能当成一定不下雨。',
    },
    sources: [{ title: 'UAPI 天气', url: url.toString(), fetchedAt, date, timezone }],
  }
}
