import type { ActiveWindow, TriggerPolicy, TriggerRecord, TriggerSpec } from '@coworker/contracts'
import { DEFAULT_TRIGGER_CONFIG } from '@coworker/contracts'

/**
 * Default `max_fires` for a trigger kind: one-shot sources fire once, recurring
 * watchers keep running until they are cancelled or hit the policy limit.
 */
export function defaultMaxFires(spec: TriggerSpec): number | null {
  switch (spec.kind) {
    case 'time':
      return spec.repeat_seconds && spec.repeat_seconds > 0 ? null : 1
    case 'message':
    case 'no_reply':
    case 'idle':
    case 'lifecycle':
      return 1
    case 'cron':
    case 'file':
    case 'webhook':
    case 'http_poll':
    case 'command_probe':
      return null
  }
}

/** Fills source defaults and neutral values into a caller-supplied policy. */
export function normalizePolicy(
  spec: TriggerSpec,
  partial: Partial<TriggerPolicy> = {},
): TriggerPolicy {
  return {
    max_fires: partial.max_fires !== undefined ? partial.max_fires : defaultMaxFires(spec),
    expires_at: partial.expires_at !== undefined ? partial.expires_at : null,
    on_expire: partial.on_expire ?? 'silent',
    cooldown_seconds: partial.cooldown_seconds !== undefined ? partial.cooldown_seconds : null,
    debounce_ms: partial.debounce_ms !== undefined ? partial.debounce_ms : null,
    active_window: partial.active_window !== undefined ? partial.active_window : null,
  }
}

interface ZonedClock {
  /** 0=Sunday .. 6=Saturday. */
  day: number
  /** Minutes since local midnight. */
  minutes: number
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function parseClockTime(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

/** Local clock of `now` in `timezone`, falling back to the host timezone. */
function zonedClock(now: Date, timezone?: string): ZonedClock {
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now)
      let day: number | null = null
      let hour: number | null = null
      let minute: number | null = null
      for (const part of parts) {
        if (part.type === 'weekday') day = WEEKDAY_INDEX[part.value] ?? null
        if (part.type === 'hour') hour = Number(part.value)
        if (part.type === 'minute') minute = Number(part.value)
      }
      if (day !== null && hour !== null && minute !== null && Number.isFinite(hour)) {
        return { day, minutes: hour * 60 + minute }
      }
    } catch {
      // Invalid or unsupported IANA name: the host timezone applies.
    }
  }
  return { day: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() }
}

function dayMatches(days: number[] | undefined, day: number): boolean {
  if (!days || days.length === 0) return true
  return days.includes(day)
}

/**
 * Whether `now` falls inside the window. Supports overnight windows such as
 * `22:00`-`06:00`; when `days` is set, an overnight window belongs to the day
 * it started on (so `days: [1]` with `22:00`-`06:00` covers Monday night into
 * Tuesday morning).
 */
export function isWithinActiveWindow(now: Date, window: ActiveWindow): boolean {
  const start = parseClockTime(window.start)
  const end = parseClockTime(window.end)
  if (start === null || end === null) return false
  const clock = zonedClock(now, window.timezone)

  // A zero-length window means the whole day.
  if (start === end) return dayMatches(window.days, clock.day)

  if (start < end) {
    if (!dayMatches(window.days, clock.day)) return false
    return clock.minutes >= start && clock.minutes < end
  }

  // Overnight window: before `end` it still belongs to the previous day.
  if (clock.minutes < end) {
    const startedOn = (clock.day + 6) % 7
    return dayMatches(window.days, startedOn)
  }
  if (clock.minutes >= start) {
    return dayMatches(window.days, clock.day)
  }
  return false
}

/**
 * Keeps the legacy alarm fields (`trigger_at`, `fire_at`, `repeat_seconds`,
 * `fired`) synchronized with the authoritative trigger state. Time triggers
 * always project a timestamp, even before the store assigned `next_fire_at`.
 */
export function projectLegacyAlarmFields(record: TriggerRecord): TriggerRecord {
  const nextFireAt =
    record.state.next_fire_at ??
    (record.trigger.kind === 'time' ? (record.trigger.at ?? null) : null)
  return {
    ...record,
    trigger_at: nextFireAt,
    fire_at: nextFireAt,
    repeat_seconds: record.trigger.kind === 'time' ? (record.trigger.repeat_seconds ?? null) : null,
    fired: record.state.status === 'fired',
  }
}

/** Truncates untrusted trigger context before it is embedded in a wake-up text. */
export function truncateTriggerContext(
  text: string,
  maxChars: number = DEFAULT_TRIGGER_CONFIG.contextMaxChars,
): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

/**
 * Compact, data-only description of a trigger condition for list views and
 * confirmations. It never includes secrets (webhook records only carry the
 * preview).
 */
export function describeTriggerSpec(spec: TriggerSpec): string {
  const parts: string[] = []
  switch (spec.kind) {
    case 'time':
      parts.push(`at=${spec.at}`)
      if (spec.repeat_seconds) parts.push(`repeat=${spec.repeat_seconds}s`)
      break
    case 'cron':
      parts.push(`cron=${spec.expression}`)
      if (spec.timezone) parts.push(`tz=${spec.timezone}`)
      break
    case 'message':
      if (spec.participant_id) parts.push(`participant=${spec.participant_id}`)
      if (spec.conversation_id) parts.push(`conversation=${spec.conversation_id}`)
      if (spec.source) parts.push(`source=${spec.source}`)
      if (spec.pattern) parts.push(`pattern=${spec.pattern}`)
      if (spec.match_mode) parts.push(`match=${spec.match_mode}`)
      break
    case 'no_reply':
      parts.push(`participant=${spec.participant_id}`, `deadline=${spec.deadline_at}`)
      if (spec.conversation_id) parts.push(`conversation=${spec.conversation_id}`)
      break
    case 'idle':
      parts.push(`idle=${spec.idle_seconds}s`, `scope=${spec.scope}`)
      if (spec.participant_id) parts.push(`participant=${spec.participant_id}`)
      break
    case 'lifecycle':
      parts.push(`event=${spec.event}`)
      if (spec.target_id) parts.push(`target=${spec.target_id}`)
      if (spec.target_statuses?.length) parts.push(`statuses=${spec.target_statuses.join(',')}`)
      break
    case 'file':
      parts.push(`paths=${spec.paths.join(',')}`)
      if (spec.events?.length) parts.push(`events=${spec.events.join(',')}`)
      if (spec.content_pattern) parts.push(`pattern=${spec.content_pattern}`)
      break
    case 'webhook':
      parts.push(`token=${spec.token_preview}`)
      if (spec.label) parts.push(`label=${spec.label}`)
      break
    case 'http_poll':
      parts.push(`url=${spec.url}`, `interval=${spec.interval_seconds}s`, `mode=${spec.mode}`)
      if (spec.method) parts.push(`method=${spec.method}`)
      break
    case 'command_probe':
      parts.push(
        `language=${spec.language}`,
        `interval=${spec.interval_seconds}s`,
        `mode=${spec.mode}`,
      )
      break
  }
  return parts.join(' ')
}
