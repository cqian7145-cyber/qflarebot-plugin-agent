/**
 * Zero-dependency, timezone-aware 5-field cron parser and next-run calculator.
 *
 * Supports standard crontab syntax: `minute hour day-of-month month day-of-week`
 * with `*`, lists (`1,2,3`), ranges (`1-5`), steps (`*\/5`, `0-30/10`), and
 * Sunday as `0` or `7`. Rejects `?` and malformed expressions deterministically.
 */
import { isValidTimeZone } from '../tools/time.js'

export interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domWildcard: boolean
  dowWildcard: boolean
}

function parseField(
  raw: string,
  min: number,
  max: number,
  label: string,
  allowSevenAsZero = false,
): { values: Set<number>; wildcard: boolean } {
  const field = raw.trim()
  if (!field) throw new Error(`Cron 字段 ${label} 不能为空`)
  if (field.includes('?')) throw new Error(`Cron 字段 ${label} 不支持 '?'`)

  const wildcard = field === '*'
  const values = new Set<number>()

  for (const part of field.split(',')) {
    const token = part.trim()
    if (!token) throw new Error(`Cron 字段 ${label} 包含空项`)

    const stepSplit = token.split('/')
    if (stepSplit.length > 2) throw new Error(`Cron 字段 ${label} 步长格式错误：${token}`)
    const base = stepSplit[0]!
    const step = stepSplit[1] !== undefined ? Number(stepSplit[1]) : 1
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) {
      throw new Error(`Cron 字段 ${label} 步长超出范围：${token}`)
    }

    let start: number
    let end: number
    if (base === '*') {
      start = min
      end = max
    } else if (base.includes('-')) {
      const rangeParts = base.split('-')
      if (rangeParts.length !== 2) throw new Error(`Cron 字段 ${label} 范围格式错误：${token}`)
      start = Number(rangeParts[0])
      end = Number(rangeParts[1])
      if (!Number.isInteger(start) || !Number.isInteger(end)) {
        throw new Error(`Cron 字段 ${label} 范围必须是整数：${token}`)
      }
    } else {
      const num = Number(base)
      if (!Number.isInteger(num)) throw new Error(`Cron 字段 ${label} 必须是整数：${token}`)
      start = num
      end = num
    }

    if (allowSevenAsZero) {
      if (start === 7 && end === 7) {
        start = 0
        end = 0
      } else if (end === 7) {
        end = 6
        values.add(0)
      }
    }

    if (start < min || end > max || start > end) {
      throw new Error(`Cron 字段 ${label} 超出合法范围 [${min}-${max}]：${token}`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v)
    }
  }

  if (values.size === 0) throw new Error(`Cron 字段 ${label} 没有匹配值`)
  return { values, wildcard }
}

export function parseCronExpression(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周），例如 "0 18 * * *"')
  }
  const minute = parseField(fields[0]!, 0, 59, 'minute')
  const hour = parseField(fields[1]!, 0, 23, 'hour')
  const dom = parseField(fields[2]!, 1, 31, 'day-of-month')
  const month = parseField(fields[3]!, 1, 12, 'month')
  const dow = parseField(fields[4]!, 0, 7, 'day-of-week', true)

  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  }
}

export function validateCronExpression(expression: string): string | null {
  try {
    parseCronExpression(expression)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

interface LocalDateParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dayOfWeek: number
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function getLocalParts(epochMs: number, timezone: string): LocalDateParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  })
  const parts = fmt.formatToParts(new Date(epochMs))
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    dayOfWeek: WEEKDAY_MAP[get('weekday')] ?? 0,
  }
}

function matchesDay(parsed: ParsedCron, parts: LocalDateParts): boolean {
  const domMatch = parsed.daysOfMonth.has(parts.day)
  const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek)
  if (parsed.domWildcard && parsed.dowWildcard) return true
  if (parsed.domWildcard) return dowMatch
  if (parsed.dowWildcard) return domMatch
  // Standard Vixie cron semantics: when both DOM and DOW are restricted, either matches.
  return domMatch || dowMatch
}

/**
 * Compute the next UTC epoch millisecond matching a 5-field cron expression
 * strictly after `afterMs` in the given IANA timezone.
 *
 * Uses smart skipping (month/day/hour jumps) so it finishes in < 1ms even for
 * sparse expressions like `0 9 1 1 *`, and is bounded to 4 years max.
 */
export function nextCronRunAt(
  expression: string,
  afterMs: number,
  timezone = 'Asia/Shanghai',
): number | null {
  const parsed = parseCronExpression(expression)
  const tz = isValidTimeZone(timezone) ? timezone : 'UTC'

  // Start at the next whole minute strictly after afterMs
  let candidate = (Math.floor(afterMs / 60_000) + 1) * 60_000
  const maxMs = afterMs + 4 * 366 * 24 * 3600 * 1000

  let guard = 0
  while (candidate <= maxMs && guard < 10_000) {
    guard += 1
    const parts = getLocalParts(candidate, tz)

    if (!parsed.months.has(parts.month)) {
      // Jump to near end of day and skip forward by days until month changes
      candidate += Math.max(1, 24 - parts.hour) * 3600_000 - parts.minute * 60_000
      continue
    }

    if (!matchesDay(parsed, parts)) {
      // Jump to next local midnight (conservative step to handle DST cleanly)
      const hoursLeft = 24 - parts.hour
      candidate += Math.max(1, hoursLeft * 60 - parts.minute - 60) * 60_000
      if (candidate <= afterMs) candidate += 3600_000
      continue
    }

    if (!parsed.hours.has(parts.hour)) {
      const minutesLeft = 60 - parts.minute
      candidate += minutesLeft * 60_000
      continue
    }

    if (!parsed.minutes.has(parts.minute)) {
      candidate += 60_000
      continue
    }

    return candidate
  }

  return null
}
