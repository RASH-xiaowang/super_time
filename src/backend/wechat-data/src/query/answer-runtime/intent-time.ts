/**
 * 时间窗口解析（原 `intent.ts` 第 360–409、411–553、555–676 行）。
 *
 * 分三层：纯日期工具 → 递进窗口（`上周`→`上上周`）→ 对外的 {@link resolveAnswerTimeRange}。
 * 旧 `resolveRelativeDate` 继续负责日期 / 周几 / 月日，保证行为兼容。
 *
 * @module answer-runtime/intent-time
 */
import { normalizeQuestion, resolveRelativeDate } from '../retrieval/rewrite.ts'
import {
  resolveAnchoredRecentDateRange,
  resolveExplicitDateRange,
  resolveRecentDateRange,
  strictIsoDay,
} from './explicit-time-range.ts'
import { SORT_ONLY_RECENCY_RE } from './intent-patterns.ts'
import type { AnswerIntentContext, AnswerTimeGranularity, AnswerTimeRange, AnswerTimeSource } from './intent-types.ts'

function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0.5
  return Math.max(0, Math.min(0.99, Math.round(value * 100) / 100))
}

function ymd(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${String(date.getFullYear())}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

function parseYmd(value: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ''))
  if (!m) return undefined
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const date = new Date(year, month - 1, day)
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
  ) return undefined
  return date
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

function startOfWeekMonday(now: Date): Date {
  const offset = (now.getDay() + 6) % 7
  return addDays(new Date(now.getFullYear(), now.getMonth(), now.getDate()), -offset)
}

function daysInclusive(from: string, to: string): number {
  const a = parseYmd(from)
  const b = parseYmd(to)
  if (!a || !b) return 0
  return Math.round((b.getTime() - a.getTime()) / 86400000) + 1
}

function makeRange(
  from: string,
  to: string,
  granularity: AnswerTimeGranularity,
  source: AnswerTimeSource,
  label: string,
): AnswerTimeRange {
  return { from, to, granularity, source, label }
}

interface ProgressionSpec {
  kind: 'day' | 'week' | 'month' | 'year' | 'span'
  amount: number
  label: string
}

function detectProgression(q: string): ProgressionSpec | undefined {
  const hasLead = /^(?:那|那么|呃|嗯|再|还有|另外|继续)/.test(q) || /再往前|更早|之前/.test(q)
  if (!hasLead) return undefined
  // 「去年 9 月 3 号」是显式日期，不是相对上一轮整年前移。
  if (/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/.test(q)) return undefined
  if (/再往前\s*(?:三|3)\s*(?:周|星期|礼拜)/.test(q)) return { kind: 'week', amount: -3, label: '相对上一轮再前移三周' }
  if (/再往前\s*(?:两|2)\s*(?:周|星期|礼拜)/.test(q)) return { kind: 'week', amount: -2, label: '相对上一轮再前移两周' }
  if (/再往前\s*(?:一|1)?\s*(?:周|星期|礼拜)/.test(q)) return { kind: 'week', amount: -1, label: '相对上一轮再前移一周' }
  if (/再往前\s*(?:三|3)\s*天/.test(q)) return { kind: 'day', amount: -3, label: '相对上一轮再前移三天' }
  if (/再往前\s*(?:两|2)\s*天/.test(q)) return { kind: 'day', amount: -2, label: '相对上一轮再前移两天' }
  if (/再往前\s*(?:一|1)?\s*天/.test(q)) return { kind: 'day', amount: -1, label: '相对上一轮再前移一天' }
  if (/上上(?:个)?(?:周|星期|礼拜)/.test(q)) return { kind: 'week', amount: -2, label: '相对上一轮前移两周' }
  if (/(?:上|前)(?:个)?(?:周|星期|礼拜)/.test(q)) return { kind: 'week', amount: -1, label: '相对上一轮前移一周' }
  if (/上上(?:个)?月/.test(q)) return { kind: 'month', amount: -2, label: '相对上一轮前移两个月' }
  if (/(?:上|前)(?:个)?月/.test(q)) return { kind: 'month', amount: -1, label: '相对上一轮前移一个月' }
  if (/前年/.test(q)) return { kind: 'year', amount: -2, label: '相对上一轮前移两年' }
  if (/去年|上一年/.test(q)) return { kind: 'year', amount: -1, label: '相对上一轮前移一年' }
  if (/大前天/.test(q)) return { kind: 'day', amount: -3, label: '相对上一轮前移三天' }
  if (/前天/.test(q)) return { kind: 'day', amount: -2, label: '相对上一轮前移两天' }
  if (/昨天|昨日/.test(q)) return { kind: 'day', amount: -1, label: '相对上一轮前移一天' }
  const n = /(?:再往前|更早|之前)\s*(\d{1,3})\s*天/.exec(q)
  if (n) {
    const amount = Number(n[1])
    if (Number.isFinite(amount) && amount > 0) {
      return { kind: 'day', amount: -amount, label: `相对上一轮前移 ${String(amount)} 天` }
    }
  }
  if (/再往前|更早|之前/.test(q)) return { kind: 'span', amount: -1, label: '相对上一轮前移同样长度的时间窗' }
  return undefined
}

function shiftMonthRange(previous: AnswerTimeRange, delta: number): AnswerTimeRange | undefined {
  const from = parseYmd(previous.from)
  if (!from) return undefined
  const first = new Date(from.getFullYear(), from.getMonth() + delta, 1)
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0)
  return makeRange(ymd(first), ymd(last), 'month', 'progression', `相对上一轮前移${String(Math.abs(delta))}个月`)
}

function shiftYearRange(previous: AnswerTimeRange, delta: number): AnswerTimeRange | undefined {
  const from = parseYmd(previous.from)
  if (!from) return undefined
  const year = from.getFullYear() + delta
  return makeRange(
    `${String(year)}-01-01`,
    `${String(year)}-12-31`,
    'year',
    'progression',
    `相对上一轮前移${String(Math.abs(delta))}年`,
  )
}

function shiftProgression(previous: AnswerTimeRange, spec: ProgressionSpec): AnswerTimeRange | undefined {
  const previousFrom = parseYmd(previous.from)
  const previousTo = parseYmd(previous.to)
  if (!previousFrom || !previousTo) return undefined
  if (spec.kind === 'month') {
    const shifted = shiftMonthRange(previous, spec.amount)
    return shifted ? { ...shifted, label: spec.label } : undefined
  }
  if (spec.kind === 'year') {
    const shifted = shiftYearRange(previous, spec.amount)
    return shifted ? { ...shifted, label: spec.label } : undefined
  }
  let days = 0
  if (spec.kind === 'day') days = spec.amount
  else if (spec.kind === 'week') days = spec.amount * 7
  else days = -Math.max(1, daysInclusive(previous.from, previous.to))
  return makeRange(
    ymd(addDays(previousFrom, days)),
    ymd(addDays(previousTo, days)),
    previous.granularity === 'day' ? 'day' : 'range',
    'progression',
    spec.label,
  )
}

function weekdayIndex(value: string): number | undefined {
  const map: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }
  return map[value]
}

function resolveWeekdayWindow(q: string, now: Date): AnswerTimeRange | undefined {
  const m = /(上上|上|这|本|下)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/.exec(q)
  if (!m) return undefined
  const idx = weekdayIndex(m[2] ?? '')
  if (!idx) return undefined
  const prefix = m[1] ?? ''
  const weekDelta = prefix === '上上' ? -2 : prefix === '上' ? -1 : prefix === '下' ? 1 : 0
  const target = addDays(startOfWeekMonday(now), weekDelta * 7 + idx - 1)
  const day = ymd(target)
  return makeRange(day, day, 'day', 'explicit', `${prefix || '本'}周${m[2] ?? ''}`)
}

function resolveBareWeekWindow(q: string, now: Date): AnswerTimeRange | undefined {
  const m = /(上上|上|这|本|下)(?:个)?(?:周|星期|礼拜)(?![一二三四五六日天])/.exec(q)
  if (!m) return undefined
  const prefix = m[1] ?? ''
  const delta = prefix === '上上' ? -2 : prefix === '上' ? -1 : prefix === '下' ? 1 : 0
  const start = addDays(startOfWeekMonday(now), delta * 7)
  const end = delta === 0
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
    : addDays(start, 6)
  return makeRange(ymd(start), ymd(end), 'week', 'explicit', `${prefix}周`)
}

function resolveBareMonthWindow(q: string, now: Date): AnswerTimeRange | undefined {
  const m = /(上上|上|这|本|下)(?:个)?月(?!\s*\d)/.exec(q)
  if (!m) return undefined
  const prefix = m[1] ?? ''
  const delta = prefix === '上上' ? -2 : prefix === '上' ? -1 : prefix === '下' ? 1 : 0
  const first = new Date(now.getFullYear(), now.getMonth() + delta, 1)
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0)
  const end = delta === 0
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
    : last
  return makeRange(ymd(first), ymd(end), 'month', 'explicit', `${prefix}个月`)
}

function resolveBareYearWindow(q: string, now: Date): AnswerTimeRange | undefined {
  if (/前年/.test(q)) {
    const year = now.getFullYear() - 2
    return makeRange(`${String(year)}-01-01`, `${String(year)}-12-31`, 'year', 'explicit', '前年')
  }
  if (/去年|上一年/.test(q)) {
    const year = now.getFullYear() - 1
    return makeRange(`${String(year)}-01-01`, `${String(year)}-12-31`, 'year', 'explicit', '去年')
  }
  if (/明年/.test(q)) {
    const year = now.getFullYear() + 1
    return makeRange(`${String(year)}-01-01`, `${String(year)}-12-31`, 'year', 'explicit', '明年')
  }
  if (/今年|本年度/.test(q)) {
    return makeRange(`${String(now.getFullYear())}-01-01`, ymd(now), 'year', 'explicit', '今年')
  }
  return undefined
}

/**
 * 把问题里的时间表达解析成绝对范围。
 *
 * 旧 `resolveRelativeDate` 继续负责日期 / 周几 / 月日，保证行为兼容；
 * 这里补充裸「上周 / 上个月 / 最近 N 天」窗口，以及相对上一轮时间窗的递进。
 * @param text - 用户问题。
 * @param options.now - 当前时刻（可注入）。
 * @param options.previous - 上一轮时间范围；仅用于递进问法。
 * @returns 结构化时间范围；没有时间线索时返回 undefined。
 */
export function resolveAnswerTimeRange(
  text: string,
  options: { now?: Date; previous?: AnswerTimeRange } = {},
): AnswerTimeRange | undefined {
  const q = normalizeQuestion(text)
  if (!q) return undefined
  const now = options.now ?? new Date()

  const progression = options.previous ? detectProgression(q) : undefined
  if (progression && options.previous) {
    const shifted = shiftProgression(options.previous, progression)
    if (shifted) return shifted
  }

  const explicitRange = resolveExplicitDateRange(q)
  if (explicitRange) return explicitRange

  const anchoredRecent = resolveAnchoredRecentDateRange(q)
  if (anchoredRecent) return anchoredRecent

  const absoluteDay = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(q)
  if (absoluteDay) {
    const value = strictIsoDay(Number(absoluteDay[1]), Number(absoluteDay[2]), Number(absoluteDay[3]))
    if (value) {
      return makeRange(value, value, 'day', 'explicit', value)
    }
  }
  const absoluteCnd = /(\d{4})年(\d{1,2})月(\d{1,2})[日号]?/.exec(q)
  if (absoluteCnd) {
    const value = strictIsoDay(Number(absoluteCnd[1]), Number(absoluteCnd[2]), Number(absoluteCnd[3]))
    if (value) {
      return makeRange(value, value, 'day', 'explicit', value)
    }
  }
  const relativeYearDay = /(去年|今年|前年|明年)(\d{1,2})月(\d{1,2})[日号]/.exec(q)
  if (relativeYearDay) {
    const prefix = relativeYearDay[1] ?? ''
    const year = prefix === '去年'
      ? now.getFullYear() - 1
      : prefix === '前年'
        ? now.getFullYear() - 2
        : prefix === '明年'
          ? now.getFullYear() + 1
          : now.getFullYear()
    const date = new Date(year, Number(relativeYearDay[2]) - 1, Number(relativeYearDay[3]))
    if (!Number.isNaN(date.getTime())) {
      const value = ymd(date)
      return makeRange(value, value, 'day', 'explicit', `${prefix}${String(relativeYearDay[2])}月${String(relativeYearDay[3])}号`)
    }
  }
  const absoluteMonth = /(\d{4})年(\d{1,2})月/.exec(q)
  if (absoluteMonth) {
    const year = Number(absoluteMonth[1])
    const month = Number(absoluteMonth[2]) - 1
    const first = new Date(year, month, 1)
    const last = new Date(year, month + 1, 0)
    return makeRange(ymd(first), ymd(last), 'month', 'explicit', `${String(year)}年${String(month + 1)}月`)
  }
  const absoluteYear = /(\d{4})年/.exec(q)
  if (absoluteYear) {
    const year = Number(absoluteYear[1])
    return makeRange(`${String(year)}-01-01`, `${String(year)}-12-31`, 'year', 'explicit', `${String(year)}年`)
  }

  if (/大前天/.test(q)) {
    const day = ymd(addDays(now, -3))
    return makeRange(day, day, 'day', 'explicit', '大前天')
  }
  if (/前天/.test(q)) {
    const day = ymd(addDays(now, -2))
    return makeRange(day, day, 'day', 'explicit', '前天')
  }
  if (/昨天|昨日/.test(q)) {
    const day = ymd(addDays(now, -1))
    return makeRange(day, day, 'day', 'explicit', '昨天')
  }
  if (/今天|今日|当天|当日/.test(q)) {
    const day = ymd(now)
    return makeRange(day, day, 'day', 'explicit', '今天')
  }

  const weekday = resolveWeekdayWindow(q, now)
  if (weekday) return weekday
  const week = resolveBareWeekWindow(q, now)
  if (week) return week
  const month = resolveBareMonthWindow(q, now)
  if (month) return month
  const year = resolveBareYearWindow(q, now)
  if (year) return year
  const recent = resolveRecentDateRange(q, now)
  if (recent) return recent

  // 「最近一次 / 最新一条」是排序意图，不是时间窗；不能悄悄缩成最近 7 天。
  if (SORT_ONLY_RECENCY_RE.test(q)) return undefined

  const legacy = resolveRelativeDate(q, now)
  if (legacy.from || legacy.to) {
    const from = legacy.from || legacy.to
    const to = legacy.to || legacy.from
    const yearOnly = /^(?:\d{4}-01-01)$/.test(from) && /^(?:\d{4}-12-31)$/.test(to)
      && !/月份?/.test(q)
    if (!yearOnly) {
      return makeRange(from, to, from === to ? 'day' : 'range', 'explicit', from === to ? from : `${from} 至 ${to}`)
    }
  }
  if (/最近|近期|近来/.test(q)) {
    return makeRange(ymd(addDays(now, -6)), ymd(now), 'range', 'explicit', '最近 7 天')
  }
  return undefined
}

export function asTimeRange(
  value: AnswerIntentContext['lastTimeRange'],
): AnswerTimeRange | undefined {
  if (!value || (!value.from && !value.to)) return undefined
  if ('granularity' in value) return value
  return makeRange(
    value.from,
    value.to,
    value.from === value.to ? 'day' : 'range',
    'inherited',
    value.from === value.to ? value.from : `${value.from} 至 ${value.to}`,
  )
}
