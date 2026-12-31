export type TimestampValue = Date | string | number | null | undefined

type LocalTimestampParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  millisecond: number
}

const NAIVE_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/
const ABSOLUTE_TIMESTAMP = /(?:Z|[+-]\d{2}:?\d{2})$/i
const FIXED_OFFSET = /^([+-])(\d{2}):(\d{2})$/
const timezoneFormatters = new Map<string, Intl.DateTimeFormat>()

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

function fixedOffsetMilliseconds(timezone: string): number | null {
  const match = FIXED_OFFSET.exec(timezone)
  if (!match) return null
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) return null
  const sign = match[1] === '+' ? 1 : -1
  return sign * (hours * 60 + minutes) * 60_000
}

function formatterFor(timezone: string): Intl.DateTimeFormat | null {
  const cached = timezoneFormatters.get(timezone)
  if (cached) return cached
  try {
    const formatter = new Intl.DateTimeFormat('en-CA-u-ca-iso8601-nu-latn', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatter.format(new Date(0))
    timezoneFormatters.set(timezone, formatter)
    return formatter
  } catch {
    return null
  }
}

/** Validate and normalize a server timezone string (returns empty string if invalid). */
export function normalizeServerTimezone(value: unknown): string {
  const timezone = typeof value === 'string' ? value.trim() : ''
  if (timezone && (fixedOffsetMilliseconds(timezone) != null || formatterFor(timezone))) {
    return timezone
  }
  return ''
}

function parseLocalTimestamp(value: string): LocalTimestampParts | null {
  const match = NAIVE_TIMESTAMP.exec(value)
  if (!match) return null
  const parts: LocalTimestampParts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] || 0),
    millisecond: Number((match[7] || '').slice(0, 3).padEnd(3, '0')),
  }
  const clock = new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      parts.millisecond,
    ),
  )
  if (
    clock.getUTCFullYear() !== parts.year ||
    clock.getUTCMonth() !== parts.month - 1 ||
    clock.getUTCDate() !== parts.day ||
    clock.getUTCHours() !== parts.hour ||
    clock.getUTCMinutes() !== parts.minute ||
    clock.getUTCSeconds() !== parts.second
  )
    return null
  return parts
}

function clockMilliseconds(parts: LocalTimestampParts): number {
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  )
}

function zonedParts(epochMilliseconds: number, timezone: string): LocalTimestampParts | null {
  const formatter = formatterFor(timezone)
  if (!formatter) return null
  const values: Record<string, number> = {}
  for (const part of formatter.formatToParts(new Date(epochMilliseconds))) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  if (
    !['year', 'month', 'day', 'hour', 'minute', 'second'].every((key) =>
      Number.isFinite(values[key]),
    )
  ) {
    return null
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second,
    millisecond: new Date(epochMilliseconds).getUTCMilliseconds(),
  }
}

function sameWallTime(left: LocalTimestampParts, right: LocalTimestampParts): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second &&
    left.millisecond === right.millisecond
  )
}

function dateInServerTimezone(parts: LocalTimestampParts, serverTimezone: string): Date | null {
  const wallClock = clockMilliseconds(parts)
  const fixedOffset = fixedOffsetMilliseconds(serverTimezone)
  if (fixedOffset != null) return new Date(wallClock - fixedOffset)
  if (!serverTimezone) return null

  let epoch = wallClock
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const observed = zonedParts(epoch, serverTimezone)
    if (!observed) return null
    const offset = clockMilliseconds(observed) - epoch
    const candidate = wallClock - offset
    if (candidate === epoch) break
    epoch = candidate
  }
  const resolved = zonedParts(epoch, serverTimezone)
  return resolved && sameWallTime(resolved, parts) ? new Date(epoch) : null
}

/** Parse an API timestamp; offset-free strings belong to the supplied server timezone. */
export function parseTimestamp(value: TimestampValue, serverTimezone = ''): Date | null {
  if (value == null || value === '') return null
  if (value instanceof Date) {
    const copy = new Date(value.getTime())
    return Number.isFinite(copy.getTime()) ? copy : null
  }
  if (typeof value === 'string' && !ABSOLUTE_TIMESTAMP.test(value)) {
    const parts = parseLocalTimestamp(value.trim())
    return parts ? dateInServerTimezone(parts, normalizeServerTimezone(serverTimezone)) : null
  }
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date : null
}

export function timestampMillis(value: TimestampValue, serverTimezone = ''): number | null {
  return parseTimestamp(value, serverTimezone)?.getTime() ?? null
}

export function formatDateTime(
  value: TimestampValue,
  locales?: Intl.LocalesArgument,
  options?: Intl.DateTimeFormatOptions,
  serverTimezone = '',
): string {
  const date = parseTimestamp(value, serverTimezone)
  if (!date) return typeof value === 'string' && value ? value : '—'
  return date.toLocaleString(locales, options)
}

export function formatDate(
  value: TimestampValue,
  locales?: Intl.LocalesArgument,
  options?: Intl.DateTimeFormatOptions,
  serverTimezone = '',
): string {
  const date = parseTimestamp(value, serverTimezone)
  if (!date) return typeof value === 'string' && value ? value : '—'
  return date.toLocaleDateString(locales, options)
}

export function formatTime(
  value: TimestampValue,
  locales?: Intl.LocalesArgument,
  options?: Intl.DateTimeFormatOptions,
  serverTimezone = '',
): string {
  const date = parseTimestamp(value, serverTimezone)
  if (!date) return typeof value === 'string' && value ? value : '—'
  return date.toLocaleTimeString(locales, options)
}

/** Return YYYY-MM-DD using the browser's current time zone. */
export function localDateKey(value: TimestampValue = new Date(), serverTimezone = ''): string {
  const date = parseTimestamp(value, serverTimezone)
  if (!date) return ''
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Convert an absolute timestamp to the value expected by datetime-local. */
export function toLocalDateTimeInput(
  value: TimestampValue,
  precision: 'minute' | 'millisecond' = 'millisecond',
  serverTimezone = '',
): string {
  const date = parseTimestamp(value, serverTimezone)
  if (!date) return ''
  const base = `${localDateKey(date, serverTimezone)}T${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (precision === 'minute') return base
  return `${base}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

/** Convert a datetime-local control value into an absolute RFC 3339 instant. */
export function localDateTimeInputToIso(value: string): string {
  const date = new Date(value.trim())
  return Number.isFinite(date.getTime()) ? date.toISOString() : ''
}

/** Normalize a copied log timestamp for a datetime-local filter control. */
export function pastedLogTimeToInput(
  value: string,
  boundary: 'start' | 'end',
  serverTimezone = '',
): string {
  const text = value.trim()
  if (!text) return ''
  const normalized = text
    .replace(/[年/]/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const dateOnly = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(normalized)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    const date = new Date(
      year,
      month - 1,
      day,
      boundary === 'end' ? 23 : 0,
      boundary === 'end' ? 59 : 0,
      boundary === 'end' ? 59 : 0,
      boundary === 'end' ? 999 : 0,
    )
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
      return ''
    return toLocalDateTimeInput(date, 'millisecond', serverTimezone)
  }

  // Raw persisted timestamps use an ISO ``T`` separator. Offset-free raw
  // values belong to the configured server timezone, while copied display
  // text below is interpreted in the browser's local timezone.
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const apiDate = parseTimestamp(text, serverTimezone)
    return apiDate ? toLocalDateTimeInput(apiDate, 'millisecond', serverTimezone) : ''
  }

  const yearFirst =
    /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,9}))?)?$/.exec(
      normalized,
    )
  if (yearFirst) {
    const [, y, m, d, hh, mm, ss = '0', fraction = ''] = yearFirst
    const date = new Date(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(hh),
      Number(mm),
      Number(ss),
      Number(fraction.slice(0, 3).padEnd(3, '0')),
    )
    if (
      date.getFullYear() !== Number(y) ||
      date.getMonth() !== Number(m) - 1 ||
      date.getDate() !== Number(d) ||
      date.getHours() !== Number(hh) ||
      date.getMinutes() !== Number(mm) ||
      date.getSeconds() !== Number(ss)
    )
      return ''
    return toLocalDateTimeInput(date, 'millisecond', serverTimezone)
  }

  const parsed = new Date(text)
  return Number.isFinite(parsed.getTime())
    ? toLocalDateTimeInput(parsed, 'millisecond', serverTimezone)
    : ''
}

/** Normalize an offset-bearing API timestamp for URLs and requests. */
export function toAbsoluteIso(value: TimestampValue, serverTimezone = ''): string {
  return parseTimestamp(value, serverTimezone)?.toISOString() ?? ''
}

export interface DateTimeHelpers {
  readonly serverTimezone: string
  readonly locale: string | undefined
  readonly parseTimestamp: (value: TimestampValue) => Date | null
  readonly timestampMillis: (value: TimestampValue) => number | null
  readonly formatDateTime: (
    value: TimestampValue,
    locales?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions,
  ) => string
  readonly formatDate: (
    value: TimestampValue,
    locales?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions,
  ) => string
  readonly formatTime: (
    value: TimestampValue,
    locales?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions,
  ) => string
  readonly localDateKey: (value?: TimestampValue) => string
  readonly toLocalDateTimeInput: (
    value: TimestampValue,
    precision?: 'minute' | 'millisecond',
  ) => string
  readonly localDateTimeInputToIso: (value: string) => string
  readonly pastedLogTimeToInput: (value: string, boundary: 'start' | 'end') => string
  readonly toAbsoluteIso: (value: TimestampValue) => string
}

/** Create scoped date/time helpers bound to a specific server timezone and locale. */
export function createDateTimeHelpers(serverTimezone = '', locale?: string): DateTimeHelpers {
  const tz = normalizeServerTimezone(serverTimezone)
  return {
    serverTimezone: tz,
    locale,
    parseTimestamp: (value) => parseTimestamp(value, tz),
    timestampMillis: (value) => timestampMillis(value, tz),
    formatDateTime: (value, locales, options) =>
      formatDateTime(value, locales ?? locale, options, tz),
    formatDate: (value, locales, options) => formatDate(value, locales ?? locale, options, tz),
    formatTime: (value, locales, options) => formatTime(value, locales ?? locale, options, tz),
    localDateKey: (value = new Date()) => localDateKey(value, tz),
    toLocalDateTimeInput: (value, precision = 'millisecond') =>
      toLocalDateTimeInput(value, precision, tz),
    localDateTimeInputToIso,
    pastedLogTimeToInput: (value, boundary) => pastedLogTimeToInput(value, boundary, tz),
    toAbsoluteIso: (value) => toAbsoluteIso(value, tz),
  }
}
