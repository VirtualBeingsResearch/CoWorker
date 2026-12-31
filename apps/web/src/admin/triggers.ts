/**
 * Pure helpers for the unified trigger surfaces: labels, readable condition
 * summaries, list filtering, and creation payload construction.
 *
 * Keeping them free of React and i18n imports makes them testable with plain
 * `node --test`. Every human-readable phrase is a Chinese source key; the React
 * panel passes each fragment through `t()` so the same model renders in both
 * console languages. Formatting never includes secrets: webhook tokens stay as
 * their stored preview and `http_poll` headers are only named, never echoed.
 */
import type {
  ActiveWindow,
  CommandProbeLanguage,
  CommandProbeMode,
  CreateAlarmRequest,
  FileTriggerEvent,
  HttpPollExtract,
  HttpPollMethod,
  HttpPollMode,
  LifecycleTriggerEvent,
  MatchMode,
  PatchAlarmRequest,
  TriggerKind,
  TriggerPolicyInput,
  TriggerRecord,
  TriggerSpecInput,
  TriggerStatus,
  TriggerStatusFilter,
} from '../api/types'

export const TRIGGER_KINDS: readonly TriggerKind[] = [
  'time',
  'cron',
  'message',
  'no_reply',
  'idle',
  'lifecycle',
  'file',
  'webhook',
  'http_poll',
  'command_probe',
]

export const TRIGGER_STATUS_FILTERS: readonly TriggerStatusFilter[] = ['active', 'paused', 'all']

/** The narrowest poll interval the runtime accepts (`TRIGGER__MIN_POLL_INTERVAL_SECONDS`). */
export const TRIGGER_MIN_POLL_INTERVAL_SECONDS = 30
export const TRIGGER_DEFAULT_POLL_INTERVAL_SECONDS = 300
export const TRIGGER_MAX_HTTP_HEADERS = 20
export const TRIGGER_MAX_HTTP_HEADER_BYTES = 8192
export const TRIGGER_MAX_REGEX_LENGTH = 256

export const TRIGGER_KIND_LABEL: Record<TriggerKind, string> = {
  time: 'triggers.scheduled_time',
  cron: 'triggers.calendar_schedule',
  message: 'common.message_received',
  no_reply: 'triggers.no_reply',
  idle: 'triggers.idle',
  lifecycle: 'triggers.lifecycle',
  file: 'triggers.file_change',
  webhook: 'Webhook',
  http_poll: 'triggers.http_poll',
  command_probe: 'triggers.command_probe',
}

export const TRIGGER_STATUS_LABEL: Record<TriggerStatus, string> = {
  active: 'triggers.listening',
  paused: 'common.paused',
  fired: 'triggers.fired',
  disarmed: 'triggers.disarmed',
  expired: 'triggers.expired',
  cancelled: 'common.cancelled',
  error: 'common.failed_2',
}

export const TRIGGER_STATUS_FILTER_LABEL: Record<TriggerStatusFilter, string> = {
  active: 'triggers.listening',
  paused: 'common.paused',
  all: 'common.all_statuses',
}

export const TRIGGER_MATCH_MODE_LABEL: Record<MatchMode, string> = {
  contains: 'triggers.contains_text',
  regex: 'triggers.regex_match',
}

export const TRIGGER_LIFECYCLE_EVENT_LABEL: Record<LifecycleTriggerEvent, string> = {
  startup: 'triggers.startup_complete',
  task_status: 'triggers.task_status_change',
  bubble_terminal: 'triggers.bubble_finished',
  code_job_done: 'triggers.code_job_finished',
}

export const TRIGGER_FILE_EVENT_LABEL: Record<FileTriggerEvent, string> = {
  create: 'common.new',
  modify: 'triggers.modified',
  delete: 'common.delete',
}

export const TRIGGER_HTTP_MODE_LABEL: Record<HttpPollMode, string> = {
  diff: 'triggers.result_changed',
  match: 'triggers.matches_expectation',
}

export const TRIGGER_COMMAND_MODE_LABEL: Record<CommandProbeMode, string> = {
  exit_code: 'triggers.exit_code_match',
  stdout_diff: 'triggers.stdout_changed',
  stdout_match: 'triggers.stdout_match',
}

export const TRIGGER_PROBE_LANGUAGE_LABEL: Record<CommandProbeLanguage, string> = {
  shell: 'Shell',
  python: 'Python',
  node: 'Node.js',
}

export const TRIGGER_OUTSIDE_POLICY_LABEL: Record<ActiveWindow['outside_policy'], string> = {
  defer: 'triggers.defer_into_the_window',
  drop: 'triggers.drop',
}

export const TRIGGER_WEEKDAY_LABEL: readonly string[] = [
  'triggers.sunday',
  'triggers.monday',
  'triggers.tuesday',
  'triggers.wednesday',
  'triggers.thursday',
  'triggers.friday',
  'triggers.saturday',
]

const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FORBIDDEN_HTTP_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
])

/** A translatable phrase fragment: Chinese source text plus interpolation values. */
export type TriggerPhrase = {
  text: string
  values?: Record<string, string | number>
}

/** One flat editing state for every kind, so switching kinds keeps the message and policy. */
export type TriggerDraft = {
  kind: TriggerKind
  message: string
  tags: string

  at: string
  repeat_seconds: string

  cron_expression: string
  cron_timezone: string

  participant_id: string
  conversation_id: string
  source: string
  pattern: string
  match_mode: MatchMode
  case_insensitive: boolean

  deadline_at: string

  idle_seconds: string
  idle_scope: 'global' | 'participant'

  lifecycle_event: LifecycleTriggerEvent
  target_id: string
  target_statuses: string

  file_paths: string
  file_events: FileTriggerEvent[]
  content_pattern: string

  webhook_label: string
  payload_pattern: string

  http_url: string
  http_method: HttpPollMethod
  http_headers: string
  http_body: string
  http_interval_seconds: string
  http_mode: HttpPollMode
  http_expect: string
  http_extract_status: boolean
  http_extract_json_path: string
  http_edge_triggered: boolean

  probe_language: CommandProbeLanguage
  probe_command: string
  probe_interval_seconds: string
  probe_mode: CommandProbeMode
  probe_expect_exit_code: string
  probe_expect_pattern: string
  probe_edge_triggered: boolean

  policy_enabled: boolean
  max_fires: string
  expires_at: string
  on_expire: 'silent' | 'fire'
  cooldown_seconds: string
  debounce_ms: string
  window_enabled: boolean
  window_start: string
  window_end: string
  window_timezone: string
  window_days: number[]
  window_outside_policy: ActiveWindow['outside_policy']
}

export type TriggerCreatePayloadResult =
  { ok: true; payload: CreateAlarmRequest } | { ok: false; error: TriggerPhrase }

export type HeaderParseResult = {
  headers: Record<string, string>
  errors: TriggerPhrase[]
}

export type TriggerRuntimeFacts = {
  fireCount: number
  maxFires: number | null
  nextFireAt: string | null
  lastFiredAt: string | null
  cooldownUntil: string | null
  lastError: string
  consecutiveErrors: number
  failing: boolean
}

export type TriggerActionState = {
  /** The archived subject keeps its actions visible but refuses them. */
  disabled: boolean
  pause: boolean
  resume: boolean
  test: boolean
  delete: boolean
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** `YYYY-MM-DDTHH:mm` in the browser's local timezone, as datetime-local expects. */
export function toLocalDateTimeInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** A stable local `YYYY-MM-DD HH:mm` rendering for condition summaries. */
export function formatTriggerDateTime(value?: string | null): string {
  const millis = Date.parse(value ?? '')
  if (!Number.isFinite(millis)) return ''
  const date = new Date(millis)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * Normalizes a datetime-local input or an ISO timestamp to an ISO string.
 * A value without a zone is interpreted in the browser's local timezone, which
 * is what the console's datetime-local fields show.
 */
export function parseTriggerTimestamp(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const millis = Date.parse(trimmed)
  if (!Number.isFinite(millis)) return null
  return new Date(millis).toISOString()
}

export function parsePositiveInteger(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

export function parseNonNegativeInteger(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Splits newline/comma lists, trims, drops blanks, and removes duplicates. */
export function parseDelimitedList(raw: string): string[] {
  const seen = new Set<string>()
  const items: string[] = []
  for (const piece of raw.split(/[\n,，;；]+/)) {
    const item = piece.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    items.push(item)
  }
  return items
}

export function parseTags(raw: string): string[] {
  return parseDelimitedList(raw)
}

export function parseHeaderLines(raw: string): HeaderParseResult {
  const headers: Record<string, string> = {}
  const errors: TriggerPhrase[] = []
  let totalBytes = 0
  let count = 0
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const separator = line.indexOf(':')
    if (separator <= 0) {
      errors.push({
        text: 'triggers.a_header_must_use_the_name_value_format_line',
        values: { line },
      })
      continue
    }
    const name = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    if (!HTTP_HEADER_NAME_PATTERN.test(name)) {
      errors.push({ text: 'triggers.invalid_header_name_name', values: { name } })
      continue
    }
    if (FORBIDDEN_HTTP_HEADERS.has(name.toLowerCase())) {
      errors.push({ text: 'triggers.the_header_name_cannot_be_set_by_a_trigger', values: { name } })
      continue
    }
    count += 1
    if (count > TRIGGER_MAX_HTTP_HEADERS) {
      errors.push({
        text: 'triggers.at_most_max_headers_are_allowed',
        values: { max: TRIGGER_MAX_HTTP_HEADERS },
      })
      break
    }
    totalBytes += byteLength(`${name}: ${value}\r\n`)
    if (totalBytes > TRIGGER_MAX_HTTP_HEADER_BYTES) {
      errors.push({
        text: 'triggers.the_headers_may_not_exceed_max_bytes_in_total',
        values: { max: TRIGGER_MAX_HTTP_HEADER_BYTES },
      })
      break
    }
    headers[name] = value
  }
  return { headers, errors }
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).byteLength
  return text.length
}

/** Header names whose stored value was masked by the server as `***`. */
export function redactedHeaderNames(headers?: Record<string, string>): string[] {
  if (!headers) return []
  return Object.entries(headers)
    .filter(([, value]) => value === '***')
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b))
}

function validateRegex(pattern: string): TriggerPhrase | null {
  if (pattern.length > TRIGGER_MAX_REGEX_LENGTH) {
    return {
      text: 'triggers.a_regular_expression_may_contain_at_most_max',
      values: { max: TRIGGER_MAX_REGEX_LENGTH },
    }
  }
  try {
    new RegExp(pattern)
  } catch (error) {
    return {
      text: 'triggers.invalid_regular_expression_error',
      values: { error: error instanceof Error ? error.message : String(error) },
    }
  }
  return null
}

function intervalPhrase(seconds: number): TriggerPhrase {
  if (seconds % 86400 === 0) {
    return { text: 'triggers.every_amount_days', values: { amount: seconds / 86400 } }
  }
  if (seconds % 3600 === 0) {
    return { text: 'triggers.every_amount_hours', values: { amount: seconds / 3600 } }
  }
  if (seconds % 60 === 0) {
    return { text: 'triggers.every_amount_minutes', values: { amount: seconds / 60 } }
  }
  return { text: 'triggers.every_seconds_seconds', values: { seconds } }
}

function repeatPhrase(seconds: number): TriggerPhrase {
  if (seconds % 86400 === 0) {
    return { text: 'triggers.repeats_every_amount_days', values: { amount: seconds / 86400 } }
  }
  if (seconds % 3600 === 0) {
    return { text: 'triggers.repeats_every_amount_hours', values: { amount: seconds / 3600 } }
  }
  if (seconds % 60 === 0) {
    return { text: 'triggers.repeats_every_amount_minutes', values: { amount: seconds / 60 } }
  }
  return { text: 'triggers.repeats_every_seconds_seconds', values: { seconds } }
}

function idlePhrase(seconds: number): TriggerPhrase {
  if (seconds % 86400 === 0) {
    return { text: 'triggers.idle_for_amount_days', values: { amount: seconds / 86400 } }
  }
  if (seconds % 3600 === 0) {
    return { text: 'triggers.idle_for_amount_hours', values: { amount: seconds / 3600 } }
  }
  if (seconds % 60 === 0) {
    return { text: 'triggers.idle_for_amount_minutes', values: { amount: seconds / 60 } }
  }
  return { text: 'triggers.idle_for_seconds_seconds', values: { seconds } }
}

export function triggerKindOf(record: TriggerRecord): TriggerKind {
  return record.trigger?.kind ?? 'time'
}

export function triggerStatusOf(record: TriggerRecord): TriggerStatus {
  if (record.state?.status) return record.state.status
  if (record.fired) return 'fired'
  return 'active'
}

export function triggerStatusTone(record: TriggerRecord): TriggerStatus {
  return triggerStatusOf(record)
}

/** `active` means still deployed: a trigger in `error` is shown with the live ones. */
export function triggerMatchesStatus(record: TriggerRecord, filter: TriggerStatusFilter): boolean {
  if (filter === 'all') return true
  const status = triggerStatusOf(record)
  if (filter === 'active') return status === 'active' || status === 'error'
  return status === 'paused'
}

export function triggerMatchesKind(record: TriggerRecord, kind: TriggerKind | 'all'): boolean {
  return kind === 'all' || triggerKindOf(record) === kind
}

export function filterTriggers(
  records: readonly TriggerRecord[],
  status: TriggerStatusFilter,
  kind: TriggerKind | 'all',
): TriggerRecord[] {
  return records.filter(
    (record) => triggerMatchesStatus(record, status) && triggerMatchesKind(record, kind),
  )
}

/** Soonest known evaluation first; event-only triggers follow, then creation order. */
export function sortTriggers(records: readonly TriggerRecord[]): TriggerRecord[] {
  return [...records].sort((a, b) => {
    const aNext = a.state?.next_fire_at ?? a.trigger_at ?? ''
    const bNext = b.state?.next_fire_at ?? b.trigger_at ?? ''
    if (Boolean(aNext) !== Boolean(bNext)) return aNext ? -1 : 1
    return aNext.localeCompare(bNext) || (a.created_at ?? '').localeCompare(b.created_at ?? '')
  })
}

export function triggerRuntimeFacts(record: TriggerRecord): TriggerRuntimeFacts {
  const state = record.state
  const consecutiveErrors = state?.probe?.consecutive_errors ?? 0
  const lastError = state?.probe?.last_error ?? ''
  const status = triggerStatusOf(record)
  return {
    fireCount: state?.fire_count ?? 0,
    maxFires: record.policy?.max_fires ?? null,
    nextFireAt: state?.next_fire_at ?? record.trigger_at ?? null,
    lastFiredAt: state?.last_fired_at ?? null,
    cooldownUntil: state?.cooldown_until ?? null,
    lastError,
    consecutiveErrors,
    failing: status === 'error' || (Boolean(lastError) && consecutiveErrors > 0),
  }
}

export function triggerRuntimeParts(record: TriggerRecord): TriggerPhrase[] {
  const facts = triggerRuntimeFacts(record)
  const parts: TriggerPhrase[] = []
  if (facts.maxFires === null) {
    parts.push({ text: 'triggers.fired_count_times', values: { count: facts.fireCount } })
  } else {
    parts.push({
      text: 'triggers.fired_count_times_limit_max',
      values: { count: facts.fireCount, max: facts.maxFires },
    })
  }
  const next = formatTriggerDateTime(facts.nextFireAt)
  if (next) parts.push({ text: 'triggers.next_fire_time', values: { time: next } })
  const last = formatTriggerDateTime(facts.lastFiredAt)
  if (last) parts.push({ text: 'triggers.last_fired_time', values: { time: last } })
  const cooldown = formatTriggerDateTime(facts.cooldownUntil)
  if (cooldown) parts.push({ text: 'triggers.cooling_down_until_time', values: { time: cooldown } })
  return parts
}

export function triggerPolicyParts(record: TriggerRecord): TriggerPhrase[] {
  const policy = record.policy
  if (!policy) return []
  const parts: TriggerPhrase[] = []
  if (policy.max_fires === null) {
    parts.push({ text: 'triggers.unlimited_fires' })
  } else {
    parts.push({ text: 'triggers.at_most_count_fires', values: { count: policy.max_fires } })
  }
  const expires = formatTriggerDateTime(policy.expires_at)
  if (expires) parts.push({ text: 'triggers.expires_at_time', values: { time: expires } })
  if (policy.on_expire === 'fire') parts.push({ text: 'triggers.fire_once_on_expiry' })
  if (policy.cooldown_seconds != null && policy.cooldown_seconds > 0) {
    parts.push({
      text: 'triggers.cooldown_seconds_seconds',
      values: { seconds: policy.cooldown_seconds },
    })
  }
  if (policy.debounce_ms != null && policy.debounce_ms > 0) {
    parts.push({
      text: 'triggers.debounce_milliseconds_ms',
      values: { milliseconds: policy.debounce_ms },
    })
  }
  const window = policy.active_window ?? null
  if (window) {
    parts.push({
      text: 'triggers.active_window_start_end',
      values: { start: window.start, end: window.end },
    })
    if (window.timezone)
      parts.push({
        text: 'triggers.window_timezone_timezone',
        values: { timezone: window.timezone },
      })
    if (window.days?.length) {
      parts.push({ text: 'triggers.active_weekdays' })
      for (const day of [...new Set(window.days)].sort((a, b) => a - b)) {
        parts.push({ text: TRIGGER_WEEKDAY_LABEL[day] ?? String(day) })
      }
    }
    parts.push({ text: TRIGGER_OUTSIDE_POLICY_LABEL[window.outside_policy] })
  }
  return parts
}

/**
 * Readable condition fragments for one record. The panel joins them with a
 * separator and passes each fragment through `t()`, so no Chinese sentence has
 * to be reassembled in the component.
 */
export function triggerConditionParts(record: TriggerRecord): TriggerPhrase[] {
  const trigger = record.trigger
  if (!trigger) {
    const parts: TriggerPhrase[] = []
    const at = formatTriggerDateTime(record.trigger_at ?? record.fire_at)
    parts.push(
      at
        ? { text: 'triggers.fires_at_time', values: { time: at } }
        : { text: 'common.unknown_time' },
    )
    if (record.repeat_seconds && record.repeat_seconds > 0) {
      parts.push(repeatPhrase(record.repeat_seconds))
    }
    return parts
  }

  switch (trigger.kind) {
    case 'time': {
      const at = formatTriggerDateTime(trigger.at)
      const parts: TriggerPhrase[] = [
        at
          ? { text: 'triggers.fires_at_time', values: { time: at } }
          : { text: 'common.unknown_time' },
      ]
      if (trigger.repeat_seconds && trigger.repeat_seconds > 0) {
        parts.push(repeatPhrase(trigger.repeat_seconds))
      }
      return parts
    }
    case 'cron': {
      const parts: TriggerPhrase[] = [
        { text: 'triggers.cron_expression_expression', values: { expression: trigger.expression } },
      ]
      if (trigger.timezone) {
        parts.push({ text: 'triggers.timezone_timezone', values: { timezone: trigger.timezone } })
      }
      return parts
    }
    case 'message': {
      const parts: TriggerPhrase[] = []
      if (trigger.participant_id) {
        parts.push({
          text: 'triggers.participant_participant',
          values: { participant: trigger.participant_id },
        })
      }
      if (trigger.conversation_id) {
        parts.push({
          text: 'triggers.conversation_conversation',
          values: { conversation: trigger.conversation_id },
        })
      }
      if (trigger.source)
        parts.push({ text: 'triggers.source_source', values: { source: trigger.source } })
      if (trigger.pattern) {
        parts.push({ text: 'triggers.matching_text_pattern', values: { pattern: trigger.pattern } })
        parts.push({ text: TRIGGER_MATCH_MODE_LABEL[trigger.match_mode ?? 'contains'] })
        if (trigger.case_insensitive !== false) parts.push({ text: 'triggers.ignore_case' })
      }
      return parts
    }
    case 'no_reply': {
      const parts: TriggerPhrase[] = [
        {
          text: 'triggers.waiting_for_participant_to_reply',
          values: { participant: trigger.participant_id },
        },
      ]
      if (trigger.conversation_id) {
        parts.push({
          text: 'triggers.conversation_conversation',
          values: { conversation: trigger.conversation_id },
        })
      }
      const deadline = formatTriggerDateTime(trigger.deadline_at)
      if (deadline) parts.push({ text: 'triggers.deadline_deadline', values: { deadline } })
      return parts
    }
    case 'idle': {
      const parts: TriggerPhrase[] = [idlePhrase(trigger.idle_seconds)]
      if (trigger.scope === 'participant') {
        parts.push({
          text: 'triggers.scope_participant_participant',
          values: { participant: trigger.participant_id || '—' },
        })
      } else {
        parts.push({ text: 'triggers.scope_global' })
      }
      return parts
    }
    case 'lifecycle': {
      const parts: TriggerPhrase[] = [
        { text: 'triggers.lifecycle_event' },
        { text: TRIGGER_LIFECYCLE_EVENT_LABEL[trigger.event] },
      ]
      if (trigger.target_id) {
        parts.push({ text: 'triggers.target_target', values: { target: trigger.target_id } })
      }
      if (trigger.target_statuses?.length) {
        parts.push({
          text: 'triggers.target_statuses_statuses',
          values: { statuses: trigger.target_statuses.join(', ') },
        })
      }
      return parts
    }
    case 'file': {
      const parts: TriggerPhrase[] = [
        { text: 'triggers.watched_paths_paths', values: { paths: trigger.paths.join('、') } },
      ]
      const events = trigger.events ?? ['create', 'modify']
      if (events.length) {
        parts.push({ text: 'triggers.change_types' })
        for (const event of events) {
          parts.push({ text: TRIGGER_FILE_EVENT_LABEL[event] })
        }
      }
      if (trigger.content_pattern) {
        parts.push({
          text: 'triggers.content_match_pattern',
          values: { pattern: trigger.content_pattern },
        })
        parts.push({ text: TRIGGER_MATCH_MODE_LABEL[trigger.match_mode ?? 'contains'] })
      }
      return parts
    }
    case 'webhook': {
      const parts: TriggerPhrase[] = [
        trigger.label
          ? { text: 'Webhook {{label}}', values: { label: trigger.label } }
          : { text: 'Webhook' },
        { text: 'triggers.token_preview_preview', values: { preview: trigger.token_preview } },
      ]
      if (trigger.payload_pattern) {
        parts.push({
          text: 'triggers.payload_match_pattern',
          values: { pattern: trigger.payload_pattern },
        })
      }
      return parts
    }
    case 'http_poll': {
      const method = trigger.method ?? 'GET'
      const parts: TriggerPhrase[] = [
        { text: '{{method}} {{url}}', values: { method, url: trigger.url } },
        intervalPhrase(trigger.interval_seconds),
        { text: TRIGGER_HTTP_MODE_LABEL[trigger.mode] },
      ]
      const headerCount = Object.keys(trigger.headers ?? {}).length
      if (headerCount > 0) {
        parts.push({ text: 'triggers.count_custom_headers', values: { count: headerCount } })
      }
      const redacted = redactedHeaderNames(trigger.headers)
      if (redacted.length > 0) {
        parts.push({
          text: 'triggers.sensitive_headers_redacted_names',
          values: { names: redacted.join(', ') },
        })
      }
      const bodyBytes = trigger.body ? byteLength(trigger.body) : 0
      if (bodyBytes > 0) {
        parts.push({ text: 'triggers.request_body_bytes_bytes', values: { bytes: bodyBytes } })
      }
      if (trigger.edge_triggered !== false) parts.push({ text: 'triggers.edge_triggered_only' })
      return parts
    }
    case 'command_probe': {
      const parts: TriggerPhrase[] = [
        {
          text: 'triggers.language_command',
          values: { language: TRIGGER_PROBE_LANGUAGE_LABEL[trigger.language] },
        },
        intervalPhrase(trigger.interval_seconds),
        { text: TRIGGER_COMMAND_MODE_LABEL[trigger.mode] },
      ]
      if (trigger.edge_triggered !== false) parts.push({ text: 'triggers.edge_triggered_only' })
      return parts
    }
  }
}

const POLICY_DEFAULTS: Pick<
  TriggerDraft,
  | 'policy_enabled'
  | 'max_fires'
  | 'expires_at'
  | 'on_expire'
  | 'cooldown_seconds'
  | 'debounce_ms'
  | 'window_enabled'
  | 'window_start'
  | 'window_end'
  | 'window_timezone'
  | 'window_days'
  | 'window_outside_policy'
> = {
  policy_enabled: false,
  max_fires: '',
  expires_at: '',
  on_expire: 'silent',
  cooldown_seconds: '',
  debounce_ms: '',
  window_enabled: false,
  window_start: '09:00',
  window_end: '21:00',
  window_timezone: '',
  window_days: [],
  window_outside_policy: 'drop',
}

/** A fresh draft for `kind`; the time fields start one hour ahead, on the hour. */
export function createTriggerDraft(
  kind: TriggerKind = 'time',
  now: Date = new Date(),
): TriggerDraft {
  const soon = new Date(now.getTime() + 60 * 60 * 1000)
  soon.setMinutes(0, 0, 0)
  return {
    kind,
    message: '',
    tags: '',
    at: toLocalDateTimeInput(soon),
    repeat_seconds: '',
    cron_expression: '0 9 * * *',
    cron_timezone: '',
    participant_id: '',
    conversation_id: '',
    source: '',
    pattern: '',
    match_mode: 'contains',
    case_insensitive: true,
    deadline_at: toLocalDateTimeInput(soon),
    idle_seconds: '900',
    idle_scope: 'global',
    lifecycle_event: 'startup',
    target_id: '',
    target_statuses: '',
    file_paths: '',
    file_events: ['create', 'modify'],
    content_pattern: '',
    webhook_label: '',
    payload_pattern: '',
    http_url: '',
    http_method: 'GET',
    http_headers: '',
    http_body: '',
    http_interval_seconds: String(TRIGGER_DEFAULT_POLL_INTERVAL_SECONDS),
    http_mode: 'diff',
    http_expect: '',
    http_extract_status: false,
    http_extract_json_path: '',
    http_edge_triggered: true,
    probe_language: 'shell',
    probe_command: '',
    probe_interval_seconds: String(TRIGGER_DEFAULT_POLL_INTERVAL_SECONDS),
    probe_mode: 'exit_code',
    probe_expect_exit_code: '0',
    probe_expect_pattern: '',
    probe_edge_triggered: true,
    ...POLICY_DEFAULTS,
    window_days: [...POLICY_DEFAULTS.window_days],
  }
}

/** Switches kind while keeping the common fields and the optional policy. */
export function withTriggerKind(
  draft: TriggerDraft,
  kind: TriggerKind,
  now: Date = new Date(),
): TriggerDraft {
  const next = createTriggerDraft(kind, now)
  return {
    ...next,
    message: draft.message,
    tags: draft.tags,
    policy_enabled: draft.policy_enabled,
    max_fires: draft.max_fires,
    expires_at: draft.expires_at,
    on_expire: draft.on_expire,
    cooldown_seconds: draft.cooldown_seconds,
    debounce_ms: draft.debounce_ms,
    window_enabled: draft.window_enabled,
    window_start: draft.window_start,
    window_end: draft.window_end,
    window_timezone: draft.window_timezone,
    window_days: [...draft.window_days],
    window_outside_policy: draft.window_outside_policy,
  }
}

function trimToUndefined(value: string): string | undefined {
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function buildPolicy(
  draft: TriggerDraft,
  now: Date,
): { ok: true; policy: TriggerPolicyInput | undefined } | { ok: false; error: TriggerPhrase } {
  if (!draft.policy_enabled) return { ok: true, policy: undefined }
  const policy: TriggerPolicyInput = {}

  const maxFires = draft.max_fires.trim()
  if (maxFires) {
    const normalized = maxFires.toLowerCase()
    if (normalized === 'unlimited' || normalized === 'none' || maxFires === '∞') {
      policy.max_fires = null
    } else {
      const value = parsePositiveInteger(maxFires)
      if (value === null) {
        return {
          ok: false,
          error: { text: 'triggers.maximum_fires_must_be_a_positive_whole_number' },
        }
      }
      policy.max_fires = value
    }
  }

  if (draft.expires_at.trim()) {
    const expiresAt = parseTriggerTimestamp(draft.expires_at)
    if (!expiresAt) {
      return { ok: false, error: { text: 'triggers.choose_a_valid_expiry_time' } }
    }
    if (Date.parse(expiresAt) <= now.getTime()) {
      return { ok: false, error: { text: 'triggers.the_expiry_time_must_be_in_the_future' } }
    }
    policy.expires_at = expiresAt
  }

  policy.on_expire = draft.on_expire

  if (draft.cooldown_seconds.trim()) {
    const value = parseNonNegativeInteger(draft.cooldown_seconds)
    if (value === null) {
      return {
        ok: false,
        error: { text: 'triggers.cooldown_seconds_must_be_a_non_negative_whole' },
      }
    }
    policy.cooldown_seconds = value
  }

  if (draft.debounce_ms.trim()) {
    const value = parseNonNegativeInteger(draft.debounce_ms)
    if (value === null) {
      return { ok: false, error: { text: 'triggers.debounce_milliseconds_must_be_a_non_negative' } }
    }
    policy.debounce_ms = value
  }

  if (draft.window_enabled) {
    if (
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.window_start) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.window_end)
    ) {
      return {
        ok: false,
        error: { text: 'triggers.the_active_window_needs_start_and_end_times_hh' },
      }
    }
    const days = [...new Set(draft.window_days)].sort((a, b) => a - b)
    policy.active_window = {
      start: draft.window_start,
      end: draft.window_end,
      outside_policy: draft.window_outside_policy,
      ...(draft.window_timezone.trim() ? { timezone: draft.window_timezone.trim() } : {}),
      ...(days.length > 0 && days.length < 7 ? { days } : {}),
    }
  }

  return { ok: true, policy }
}

/**
 * Builds the `POST /api/admin/alarms` body for any kind. Client-side checks
 * mirror the server's so the console can explain a refusal inline; the server
 * remains authoritative for workspace boundaries, regex safety, and limits.
 */
export function buildTriggerCreatePayload(
  draft: TriggerDraft,
  now: Date = new Date(),
): TriggerCreatePayloadResult {
  const message = draft.message.trim()
  if (!message) return { ok: false, error: { text: 'triggers.enter_a_trigger_message' } }

  let trigger: TriggerSpecInput
  switch (draft.kind) {
    case 'time': {
      const at = parseTriggerTimestamp(draft.at)
      if (!at) return { ok: false, error: { text: 'triggers.choose_a_trigger_time' } }
      if (Date.parse(at) <= now.getTime()) {
        return { ok: false, error: { text: 'triggers.the_trigger_time_must_be_in_the_future' } }
      }
      let repeatSeconds: number | undefined
      if (draft.repeat_seconds.trim()) {
        const repeat = parsePositiveInteger(draft.repeat_seconds)
        if (repeat === null) {
          return {
            ok: false,
            error: { text: 'triggers.the_repeat_interval_must_be_a_positive_whole' },
          }
        }
        repeatSeconds = repeat
      }
      trigger = { kind: 'time', at, ...(repeatSeconds ? { repeat_seconds: repeatSeconds } : {}) }
      break
    }
    case 'cron': {
      const expression = draft.cron_expression.trim()
      if (!expression) return { ok: false, error: { text: 'triggers.enter_a_cron_expression' } }
      trigger = {
        kind: 'cron',
        expression,
        ...(draft.cron_timezone.trim() ? { timezone: draft.cron_timezone.trim() } : {}),
      }
      break
    }
    case 'message': {
      const participant = trimToUndefined(draft.participant_id)
      const conversation = trimToUndefined(draft.conversation_id)
      const source = trimToUndefined(draft.source)
      const pattern = trimToUndefined(draft.pattern)
      if (!participant && !conversation && !source && !pattern) {
        return {
          ok: false,
          error: { text: 'triggers.fill_in_at_least_one_of_participant' },
        }
      }
      if (pattern && draft.match_mode === 'regex') {
        const invalid = validateRegex(pattern)
        if (invalid) return { ok: false, error: invalid }
      }
      trigger = {
        kind: 'message',
        ...(participant ? { participant_id: participant } : {}),
        ...(conversation ? { conversation_id: conversation } : {}),
        ...(source ? { source } : {}),
        ...(pattern ? { pattern } : {}),
        ...(pattern
          ? { match_mode: draft.match_mode, case_insensitive: draft.case_insensitive }
          : {}),
      }
      break
    }
    case 'no_reply': {
      const participant = draft.participant_id.trim()
      if (!participant) {
        return { ok: false, error: { text: 'triggers.a_no_reply_trigger_needs_a_participant_id' } }
      }
      const deadline = parseTriggerTimestamp(draft.deadline_at)
      if (!deadline) return { ok: false, error: { text: 'triggers.choose_a_no_reply_deadline' } }
      if (Date.parse(deadline) <= now.getTime()) {
        return { ok: false, error: { text: 'triggers.the_deadline_must_be_in_the_future' } }
      }
      trigger = {
        kind: 'no_reply',
        participant_id: participant,
        deadline_at: deadline,
        ...(draft.conversation_id.trim() ? { conversation_id: draft.conversation_id.trim() } : {}),
      }
      break
    }
    case 'idle': {
      const seconds = parsePositiveInteger(draft.idle_seconds)
      if (seconds === null) {
        return {
          ok: false,
          error: { text: 'triggers.idle_seconds_must_be_a_positive_whole_number' },
        }
      }
      if (draft.idle_scope === 'participant' && !draft.participant_id.trim()) {
        return {
          ok: false,
          error: { text: 'triggers.a_specific_participant_idle_trigger_needs_a' },
        }
      }
      trigger = {
        kind: 'idle',
        idle_seconds: seconds,
        scope: draft.idle_scope,
        ...(draft.idle_scope === 'participant'
          ? { participant_id: draft.participant_id.trim() }
          : {}),
      }
      break
    }
    case 'lifecycle': {
      const statuses = parseDelimitedList(draft.target_statuses)
      trigger = {
        kind: 'lifecycle',
        event: draft.lifecycle_event,
        ...(draft.target_id.trim() ? { target_id: draft.target_id.trim() } : {}),
        ...(statuses.length ? { target_statuses: statuses } : {}),
      }
      break
    }
    case 'file': {
      const paths = parseDelimitedList(draft.file_paths)
      if (!paths.length)
        return { ok: false, error: { text: 'triggers.enter_at_least_one_watched_path' } }
      if (!draft.file_events.length) {
        return { ok: false, error: { text: 'triggers.choose_at_least_one_file_change_type' } }
      }
      const contentPattern = trimToUndefined(draft.content_pattern)
      if (contentPattern && draft.match_mode === 'regex') {
        const invalid = validateRegex(contentPattern)
        if (invalid) return { ok: false, error: invalid }
      }
      trigger = {
        kind: 'file',
        paths,
        events: [...draft.file_events],
        ...(contentPattern
          ? { content_pattern: contentPattern, match_mode: draft.match_mode }
          : {}),
      }
      break
    }
    case 'webhook': {
      const label = trimToUndefined(draft.webhook_label)
      const payloadPattern = trimToUndefined(draft.payload_pattern)
      trigger = {
        kind: 'webhook',
        ...(label ? { label } : {}),
        ...(payloadPattern ? { payload_pattern: payloadPattern } : {}),
      }
      break
    }
    case 'http_poll': {
      const url = draft.http_url.trim()
      if (!url) return { ok: false, error: { text: 'triggers.enter_a_request_url' } }
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        return {
          ok: false,
          error: { text: 'triggers.the_request_url_must_be_an_http_or_https_address' },
        }
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
          ok: false,
          error: { text: 'triggers.the_request_url_must_be_an_http_or_https_address' },
        }
      }
      const headers = parseHeaderLines(draft.http_headers)
      if (headers.errors.length) return { ok: false, error: headers.errors[0] }
      const interval = parsePositiveInteger(draft.http_interval_seconds)
      if (interval === null) {
        return { ok: false, error: { text: 'triggers.the_poll_interval_must_be_a_positive_whole' } }
      }
      if (interval < TRIGGER_MIN_POLL_INTERVAL_SECONDS) {
        return {
          ok: false,
          error: {
            text: 'triggers.the_poll_interval_must_be_at_least_min_seconds',
            values: { min: TRIGGER_MIN_POLL_INTERVAL_SECONDS },
          },
        }
      }
      const expect = trimToUndefined(draft.http_expect)
      if (draft.http_mode === 'match' && !expect) {
        return { ok: false, error: { text: 'triggers.match_mode_needs_an_expected_value' } }
      }
      const extract: HttpPollExtract = {
        ...(draft.http_extract_status ? { status_code: true } : {}),
        ...(draft.http_extract_json_path.trim()
          ? { json_path: draft.http_extract_json_path.trim() }
          : {}),
      }
      const body = draft.http_method === 'POST' ? draft.http_body : ''
      trigger = {
        kind: 'http_poll',
        url,
        method: draft.http_method,
        interval_seconds: interval,
        mode: draft.http_mode,
        edge_triggered: draft.http_edge_triggered,
        ...(Object.keys(headers.headers).length ? { headers: headers.headers } : {}),
        ...(expect ? { expect } : {}),
        ...(Object.keys(extract).length ? { extract } : {}),
        ...(body.trim() ? { body } : {}),
      }
      break
    }
    case 'command_probe': {
      const command = draft.probe_command.trim()
      if (!command) return { ok: false, error: { text: 'triggers.enter_a_probe_command' } }
      const interval = parsePositiveInteger(draft.probe_interval_seconds)
      if (interval === null) {
        return { ok: false, error: { text: 'triggers.the_poll_interval_must_be_a_positive_whole' } }
      }
      if (interval < TRIGGER_MIN_POLL_INTERVAL_SECONDS) {
        return {
          ok: false,
          error: {
            text: 'triggers.the_poll_interval_must_be_at_least_min_seconds',
            values: { min: TRIGGER_MIN_POLL_INTERVAL_SECONDS },
          },
        }
      }
      let expectExitCode: number | undefined
      if (draft.probe_mode === 'exit_code') {
        const raw = draft.probe_expect_exit_code.trim()
        const value = raw ? parseNonNegativeInteger(raw) : 0
        if (value === null || value > 255) {
          return {
            ok: false,
            error: { text: 'triggers.the_expected_exit_code_must_be_an_integer_from' },
          }
        }
        expectExitCode = value
      }
      const expectPattern = trimToUndefined(draft.probe_expect_pattern)
      if (draft.probe_mode === 'stdout_match' && !expectPattern) {
        return { ok: false, error: { text: 'triggers.stdout_match_needs_expected_output' } }
      }
      trigger = {
        kind: 'command_probe',
        language: draft.probe_language,
        command,
        interval_seconds: interval,
        mode: draft.probe_mode,
        edge_triggered: draft.probe_edge_triggered,
        ...(expectExitCode !== undefined ? { expect_exit_code: expectExitCode } : {}),
        ...(expectPattern ? { expect_pattern: expectPattern } : {}),
      }
      break
    }
  }

  const policyResult = buildPolicy(draft, now)
  if (!policyResult.ok) return policyResult
  const tags = parseTags(draft.tags)

  const payload: CreateAlarmRequest = {
    message,
    trigger,
    ...(policyResult.policy ? { policy: policyResult.policy } : {}),
    ...(tags.length ? { tags } : {}),
  }
  return { ok: true, payload }
}

/** The `PATCH` body for pause/resume, kept here so the panel stays declarative. */
export function triggerStatusPatch(status: 'paused' | 'active'): PatchAlarmRequest {
  return { status }
}

/** Actions a caretaker may take on a record; an archived sprite disables all of them. */
export function triggerActionState(record: TriggerRecord, archived = false): TriggerActionState {
  const status = triggerStatusOf(record)
  return {
    disabled: archived,
    pause: status === 'active' || status === 'error',
    resume: status === 'paused' || status === 'error',
    test: true,
    delete: true,
  }
}

/** Narrow helper for tests and callers that keep a kind in a plain string. */
export function isTriggerKind(value: string): value is TriggerKind {
  return (TRIGGER_KINDS as readonly string[]).includes(value)
}
