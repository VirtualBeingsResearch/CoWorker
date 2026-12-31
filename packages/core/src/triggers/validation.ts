import { realpathSync } from 'node:fs'
import path from 'node:path'
import type {
  CommandProbeTriggerSpec,
  CronTriggerSpec,
  FileTriggerEvent,
  FileTriggerSpec,
  HttpPollTriggerSpec,
  LifecycleTriggerSpec,
  TriggerKind,
  TriggerSpec,
  WebhookTriggerSpec,
} from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { Cron } from 'croner'
import { validateHttpPollHeaders } from './httpHeaders.js'
import type { TriggerRuntimeConfig } from './types.js'

/** Longest regular expression a trigger pattern may use. */
export const MAX_TRIGGER_REGEX_LENGTH = 256

/** Upper bound on the workspace paths one `file` trigger may watch. */
export const MAX_FILE_TRIGGER_PATHS = 20

/** Lifecycle events a `lifecycle` trigger may observe. */
export const LIFECYCLE_TRIGGER_EVENTS = [
  'startup',
  'task_status',
  'bubble_terminal',
  'code_job_done',
] as const

/** File transitions a `file` trigger observes when it does not name any. */
export const DEFAULT_FILE_TRIGGER_EVENTS: readonly FileTriggerEvent[] = ['create', 'modify']

const FILE_TRIGGER_EVENTS: ReadonlySet<string> = new Set(['create', 'modify', 'delete'])

/** Runtime locations a trigger must be able to resolve against. */
export interface TriggerSpecValidationOptions {
  /** Workspace the runtime may watch. Boundary checks run only when set. */
  workspaceRoot?: string
  /**
   * Treat `workspaceRoot` as the base for relative paths without enforcing it
   * as a watch boundary. Sprites use this for an advisory working directory.
   */
  allowOutsideWorkspace?: boolean
  /**
   * Paths this runtime must not observe, such as the main line's state files
   * and the directories of other sprites.
   */
  blockedPaths?: readonly string[]
  /** Runtime data directory, used to recognize self-triggering state files. */
  dataDir?: string
  /** Runtime log directories, which change constantly and are never watched. */
  logsDirs?: readonly string[]
  /**
   * Guardrails applied at creation time. The tool and admin API pass their
   * engine's config, so interval floors, body caps, and feature toggles match
   * the runtime that will execute the trigger.
   */
  triggerConfig?: Partial<TriggerRuntimeConfig>
  /** Convenience alias for {@link TriggerRuntimeConfig.minPollIntervalSeconds}. */
  minPollIntervalSeconds?: number
  /** Convenience alias for {@link TriggerRuntimeConfig.httpPollMaxBodyBytes}. */
  httpPollMaxBodyBytes?: number
}

/** Raised when a trigger condition is structurally valid but unsafe or unusable. */
export class TriggerValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TriggerValidationError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function trimOrUndefined(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * The first cron occurrence strictly after `after`. Croner already returns a
 * strictly later instant, but the +1s retry keeps a same-second occurrence
 * from ever being reported twice if that guarantee changes.
 */
export function nextCronRunAfter(cron: Cron, after: Date): Date | null {
  const next = cron.nextRun(after)
  if (next && next.getTime() > after.getTime()) return next
  const fallback = cron.nextRun(new Date(after.getTime() + 1000))
  return fallback && fallback.getTime() > after.getTime() ? fallback : null
}

function assertValidTimezone(timezone: string): void {
  try {
    // `Intl` is the platform's IANA database; croner accepts the same names.
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date())
  } catch (err) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.cron_timezone_invalid', {
        timezone,
        error: errorMessage(err),
      }),
    )
  }
}

/**
 * Validates a cron expression and its optional IANA timezone, and returns the
 * next occurrence strictly after `now` (normalized to ISO).
 */
export function validateCronTrigger(
  spec: CronTriggerSpec,
  now: Date = new Date(),
): { nextFireAt: string } {
  const expression = spec.expression.trim()
  if (expression === '') {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.cron_invalid', {
        expression: spec.expression,
        error: 'the expression is empty',
      }),
    )
  }
  const timezone = trimOrUndefined(spec.timezone)
  if (timezone) assertValidTimezone(timezone)

  let cron: Cron
  try {
    cron = new Cron(expression, {
      ...(timezone ? { timezone } : {}),
      paused: true,
    })
  } catch (err) {
    const message = errorMessage(err)
    if (timezone && /timezone|time zone/i.test(message)) {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.cron_timezone_invalid', {
          timezone,
          error: message,
        }),
      )
    }
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.cron_invalid', { expression, error: message }),
    )
  }

  const next = nextCronRunAfter(cron, now)
  if (!next) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.cron_no_next_run', { expression }),
    )
  }
  return { nextFireAt: next.toISOString() }
}

interface RegexFrame {
  /** A quantifier appeared directly in this group. */
  hasQuantifier: boolean
  /** Two alternatives of this group share a prefix (or one is empty). */
  hasOverlappingAlternation: boolean
  /** Start offset of the alternative currently being read. */
  branchStart: number
  /** Raw top-level alternatives of this group. */
  branches: string[]
  /** The atom just read was a backreference. */
  lastAtomWasBackreference: boolean
}

function newFrame(start: number): RegexFrame {
  return {
    hasQuantifier: false,
    hasOverlappingAlternation: false,
    branchStart: start,
    branches: [],
    lastAtomWasBackreference: false,
  }
}

function isQuantifierStart(char: string | undefined): boolean {
  return char === '*' || char === '+' || char === '?' || char === '{'
}

interface RegexQuantifier {
  /** Offset just past the quantifier (including a lazy suffix). */
  end: number
  /** `*`, `+`, or `{m,}` can repeat without a bound. */
  unbounded: boolean
}

/** Reads a quantifier at `index`; returns it, or `null` when this is not one. */
function readQuantifier(pattern: string, index: number): RegexQuantifier | null {
  const char = pattern[index]
  if (char === '*' || char === '+') {
    let end = index + 1
    // A lazy suffix is part of the same quantifier.
    if (pattern[end] === '?') end += 1
    return { end, unbounded: true }
  }
  if (char === '?') {
    let end = index + 1
    if (pattern[end] === '?') end += 1
    return { end, unbounded: false }
  }
  if (char !== '{') return null
  const close = pattern.indexOf('}', index + 1)
  if (close < 0) return null
  const body = pattern.slice(index + 1, close)
  if (!/^\d+(?:,\d*)?$/.test(body)) return null
  let end = close + 1
  if (pattern[end] === '?') end += 1
  return { end, unbounded: body.includes(',') && /,\s*$/.test(body) }
}

function alternativesOverlap(branches: readonly string[]): boolean {
  const normalized = branches.map((branch) => branch.replace(/^\^|\$$/g, ''))
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const left = normalized[i] ?? ''
      const right = normalized[j] ?? ''
      // An empty alternative under a quantifier can repeat without consuming.
      if (left === '' || right === '') return true
      if (left.startsWith(right) || right.startsWith(left)) return true
    }
  }
  return false
}

/**
 * Conservative static ReDoS check. It rejects the constructs that make
 * backtracking engines explode: nested quantifiers, quantified backreferences,
 * adjacent quantifiers, and quantified groups with overlapping alternatives.
 */
function isUnsafeRegex(pattern: string): boolean {
  const stack: RegexFrame[] = [newFrame(0)]
  let inCharacterClass = false
  let i = 0

  const current = (): RegexFrame => stack[stack.length - 1] ?? newFrame(0)

  while (i < pattern.length) {
    const char = pattern[i] ?? ''

    if (inCharacterClass) {
      if (char === '\\') {
        i += 2
        continue
      }
      if (char === ']') inCharacterClass = false
      i += 1
      continue
    }

    if (char === '\\') {
      const escaped = pattern[i + 1]
      if (escaped !== undefined && /[1-9]/.test(escaped)) {
        current().lastAtomWasBackreference = true
        i += 2
        continue
      }
      if (escaped === 'k' && pattern[i + 2] === '<') {
        const close = pattern.indexOf('>', i + 3)
        if (close >= 0) {
          current().lastAtomWasBackreference = true
          i = close + 1
          continue
        }
      }
      current().lastAtomWasBackreference = false
      i += 2
      continue
    }

    if (char === '[') {
      inCharacterClass = true
      current().lastAtomWasBackreference = false
      i += 1
      continue
    }

    if (char === '(') {
      let start = i + 1
      // Skip the group prefix so `(?:`, `(?=`, and named groups do not look
      // like a leading quantifier.
      if (pattern[start] === '?') {
        const marker = pattern[start + 1]
        if (marker === ':' || marker === '=' || marker === '!') {
          start += 2
        } else if (marker === '<' && (pattern[start + 2] === '=' || pattern[start + 2] === '!')) {
          start += 3
        } else if (marker === '<') {
          const close = pattern.indexOf('>', start + 2)
          start = close >= 0 ? close + 1 : start + 2
        } else {
          // Inline-flag group such as `(?i:...)`: skip through the colon.
          const colon = pattern.indexOf(':', start + 1)
          start = colon >= 0 ? colon + 1 : start + 1
        }
      }
      stack.push(newFrame(start))
      i = start
      continue
    }

    if (char === ')') {
      if (stack.length === 1) {
        // An unmatched `)` is left to `new RegExp` to reject clearly.
        i += 1
        continue
      }
      const frame = stack.pop() as RegexFrame
      frame.branches.push(pattern.slice(frame.branchStart, i))
      frame.hasOverlappingAlternation = alternativesOverlap(frame.branches)

      const quantifier = readQuantifier(pattern, i + 1)
      const quantified = quantifier !== null
      if (quantified && quantifier.unbounded) {
        if (
          frame.hasQuantifier ||
          frame.hasOverlappingAlternation ||
          frame.branches.some((branch) => branch === '')
        ) {
          return true
        }
      }

      const parent = current()
      // Propagate the group's contents too: `((a+))+` must still see that the
      // outer group encloses a quantified atom.
      parent.hasQuantifier = parent.hasQuantifier || frame.hasQuantifier || quantified
      parent.hasOverlappingAlternation =
        parent.hasOverlappingAlternation || frame.hasOverlappingAlternation
      parent.lastAtomWasBackreference = false
      i = quantifier?.end ?? i + 1
      continue
    }

    if (char === '|') {
      const frame = current()
      frame.branches.push(pattern.slice(frame.branchStart, i))
      frame.branchStart = i + 1
      frame.lastAtomWasBackreference = false
      i += 1
      continue
    }

    if (isQuantifierStart(char)) {
      const quantifier = readQuantifier(pattern, i)
      if (quantifier === null) {
        // A literal `{` or `?` that is not a quantifier.
        current().lastAtomWasBackreference = false
        i += 1
        continue
      }
      if (current().lastAtomWasBackreference) return true
      // Adjacent quantifiers (`a++`, `a*{2}`, ...) are invalid or explosive.
      if (isQuantifierStart(pattern[quantifier.end])) return true
      current().hasQuantifier = true
      current().lastAtomWasBackreference = false
      i = quantifier.end
      continue
    }

    current().lastAtomWasBackreference = false
    i += 1
  }

  return false
}

/**
 * Validates and compiles a user-supplied regular expression. Patterns longer
 * than {@link MAX_TRIGGER_REGEX_LENGTH} and common catastrophic-backtracking
 * constructs are rejected before the RegExp reaches a message or file event.
 */
export function validateSafeRegex(pattern: string, caseInsensitive = true): RegExp {
  if (pattern.length > MAX_TRIGGER_REGEX_LENGTH) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.regex_too_long', {
        length: pattern.length,
        max: MAX_TRIGGER_REGEX_LENGTH,
      }),
    )
  }
  if (isUnsafeRegex(pattern)) {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.regex_unsafe'))
  }
  try {
    return new RegExp(pattern, caseInsensitive ? 'i' : '')
  } catch (err) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.regex_invalid', { error: errorMessage(err) }),
    )
  }
}

export interface TriggerSpecValidationResult {
  /**
   * The first persisted evaluation point of the trigger, when it has one.
   * `cron` gets its first future occurrence, `no_reply` its normalized
   * deadline; event-driven kinds return `null`.
   */
  nextFireAt: string | null
}

function normalizeForComparison(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Whether `target` is `root` itself or lives below it. */
function isWithinPath(root: string, target: string): boolean {
  const relative = path.relative(normalizeForComparison(root), normalizeForComparison(target))
  if (relative === '') return true
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * Canonical path of `target`, or of its nearest existing ancestor with the
 * still-missing suffix reattached. Resolving through the ancestor is what makes
 * a not-yet-existing watched file safe from a symlinked parent directory.
 */
function canonicalPath(target: string): string {
  let current = path.resolve(target)
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return missing.length > 0 ? path.join(real, ...missing) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

/** Path components used by the denylist checks. */
function segmentsOf(target: string): string[] {
  const resolved = path.resolve(target)
  return resolved.split(/[\\/]+/).filter(Boolean)
}

function hasSegmentPair(segments: readonly string[], first: string, second: string): boolean {
  for (let i = 0; i + 1 < segments.length; i += 1) {
    if (segments[i] === first && segments[i + 1] === second) return true
  }
  return false
}

/**
 * Self-trigger / high-churn denylist shared by creation-time validation and
 * the live watcher. `alarms.json`, the short-term snapshot, direct chat, and
 * interaction logs are written by the runtime itself; watching them would make
 * the agent feed on its own state.
 */
export function isDeniedWorkspaceWatchPath(
  resolvedPath: string,
  options: TriggerSpecValidationOptions = {},
): boolean {
  const canonical = canonicalPath(resolvedPath)
  const segments = segmentsOf(canonical)
  const lowerSegments =
    process.platform === 'win32' ? segments.map((segment) => segment.toLowerCase()) : segments
  const baseName = lowerSegments[lowerSegments.length - 1] ?? ''

  if (lowerSegments.includes('node_modules')) return true
  if (hasSegmentPair(lowerSegments, '.git', 'objects')) return true
  if (hasSegmentPair(lowerSegments, 'data', 'logs')) return true
  if (/^interactions.*\.jsonl$/.test(baseName)) return true
  if (baseName === 'short_term_snapshot.json' || baseName === 'direct_chat.jsonl') return true
  // Alarm stores live in `data/memory/alarms.json` and
  // `data/sprites/<id>/alarms.json`; any alarm file below the data tree is
  // Coworker's own state, never workspace content.
  if (baseName === 'alarms.json' && lowerSegments.includes('data')) return true

  const dataDir = options.dataDir?.trim()
  if (dataDir) {
    const dataRoot = path.resolve(dataDir)
    if (isWithinPath(dataRoot, canonical) && baseName === 'alarms.json') return true
    if (isWithinPath(path.join(dataRoot, 'logs'), canonical)) return true
  }
  for (const logsDir of options.logsDirs ?? []) {
    const trimmed = logsDir?.trim()
    if (trimmed && isWithinPath(canonicalPath(trimmed), canonical)) return true
  }
  for (const blocked of options.blockedPaths ?? []) {
    const trimmed = blocked?.trim()
    if (!trimmed) continue
    // Canonicalizing catches a symlinked shortcut into an additionally denied
    // location.
    if (isWithinPath(path.resolve(trimmed), canonical)) return true
    if (isWithinPath(canonicalPath(trimmed), canonical)) return true
  }
  return false
}

/**
 * Resolves one `file` trigger path against the workspace root, applies the
 * workspace boundary unless it is advisory, and applies the self-trigger
 * denylist. Returns the absolute path the watcher should use.
 */
export function resolveWorkspaceWatchPath(
  rawPath: string,
  options: TriggerSpecValidationOptions,
): string {
  const root = options.workspaceRoot?.trim()
  if (!root) {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.workspace_root_required'))
  }
  const requested = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!requested) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.file_path_empty', { path: String(rawPath ?? '') }),
    )
  }
  const workspaceRoot = path.resolve(root)
  const resolved = path.resolve(workspaceRoot, requested)
  if (
    !options.allowOutsideWorkspace &&
    (!isWithinPath(workspaceRoot, resolved) ||
      !isWithinPath(canonicalPath(workspaceRoot), canonicalPath(resolved)))
  ) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.file_path_outside_workspace', { path: requested }),
    )
  }
  if (isDeniedWorkspaceWatchPath(resolved, options)) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.file_path_denied', { path: requested }),
    )
  }
  return resolved
}

/** Compatibility alias for callers that read the helper as a validator. */
export function validateWorkspaceWatchPath(
  rawPath: string,
  options: TriggerSpecValidationOptions,
): string {
  return resolveWorkspaceWatchPath(rawPath, options)
}

/** Validates the structural and, when possible, workspace parts of a file trigger. */
export function validateFileTrigger(
  spec: FileTriggerSpec,
  options: TriggerSpecValidationOptions = {},
): string[] {
  if (!Array.isArray(spec.paths) || spec.paths.length === 0) {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.file_paths_required'))
  }
  if (spec.paths.length > MAX_FILE_TRIGGER_PATHS) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.file_paths_too_many', { max: MAX_FILE_TRIGGER_PATHS }),
    )
  }
  for (const event of spec.events ?? []) {
    if (!FILE_TRIGGER_EVENTS.has(event)) {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.file_event_invalid', { event: String(event) }),
      )
    }
  }
  const pattern = spec.content_pattern?.trim()
  if (pattern && spec.match_mode === 'regex') {
    validateSafeRegex(pattern)
  }
  if (!options.workspaceRoot?.trim()) {
    // Without a root there is nothing to resolve against; the structural
    // checks above already reject empty path lists and unsafe regexes.
    for (const rawPath of spec.paths) {
      if (typeof rawPath !== 'string' || rawPath.trim() === '') {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.file_path_empty', { path: String(rawPath ?? '') }),
        )
      }
    }
    return []
  }
  return spec.paths.map((rawPath) => resolveWorkspaceWatchPath(rawPath, options))
}

/** Validates the lifecycle event, target id, and target statuses. */
export function validateLifecycleTrigger(spec: LifecycleTriggerSpec): void {
  if (!(LIFECYCLE_TRIGGER_EVENTS as readonly string[]).includes(spec.event)) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.lifecycle_event_invalid', {
        event: String(spec.event),
        events: LIFECYCLE_TRIGGER_EVENTS.join(', '),
      }),
    )
  }
  if (spec.target_id !== undefined && spec.target_id !== null && spec.target_id.trim() === '') {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.lifecycle_target_id_empty'))
  }
  for (const status of spec.target_statuses ?? []) {
    if (typeof status !== 'string' || status.trim() === '') {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.lifecycle_target_statuses_empty'),
      )
    }
  }
}

/**
 * Checks enum values on a raw trigger object before schema parsing, so an
 * invalid lifecycle event or file transition reports a localized message
 * instead of a generic schema issue.
 */
export function validateRawTriggerEnums(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const record = raw as Record<string, unknown>
  if (record['kind'] === 'lifecycle') {
    const event = record['event']
    if (
      typeof event !== 'string' ||
      !(LIFECYCLE_TRIGGER_EVENTS as readonly string[]).includes(event)
    ) {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.lifecycle_event_invalid', {
          event: String(event),
          events: LIFECYCLE_TRIGGER_EVENTS.join(', '),
        }),
      )
    }
  }
  if (record['kind'] === 'file' && Array.isArray(record['events'])) {
    for (const event of record['events']) {
      if (typeof event !== 'string' || !FILE_TRIGGER_EVENTS.has(event)) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.file_event_invalid', { event: String(event) }),
        )
      }
    }
  }
}

/**
 * Rejects a kind whose source was turned off in configuration. A disabled
 * source is not registered in the engine, so creation must say why instead of
 * reporting a generic "unsupported kind".
 */
export function assertTriggerKindEnabled(
  kind: TriggerKind,
  config?: Partial<TriggerRuntimeConfig>,
): void {
  if (!config) return
  const disabled =
    (kind === 'webhook' && config.enableWebhook === false) ||
    (kind === 'http_poll' && config.enableHttpPoll === false) ||
    (kind === 'command_probe' && config.enableCommandProbe === false)
  if (disabled) {
    throw new TriggerValidationError(tr('tool_result.alarm.kind_disabled', { kind }))
  }
}

/** Validates the non-secret webhook identity fields on a persisted trigger. */
export function validateWebhookTrigger(spec: WebhookTriggerSpec): void {
  if (!trimOrUndefined(spec.token_hash)) {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.webhook_token_missing'))
  }
  if (!trimOrUndefined(spec.token_preview)) {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.webhook_preview_missing'))
  }
}

/** Validates an HTTP poll URL, headers, body framing, and poll interval. */
export function validateHttpPollTrigger(
  spec: HttpPollTriggerSpec,
  options: TriggerSpecValidationOptions = {},
): void {
  let parsed: URL
  try {
    parsed = new URL(spec.url)
  } catch {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.http_poll_url_invalid', { url: spec.url }),
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.http_poll_url_invalid', { url: spec.url }),
    )
  }

  validateHttpPollHeaders(spec.headers)

  if (spec.body !== undefined) {
    if (spec.method !== 'POST') {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.http_poll_body_not_allowed'),
      )
    }
    const maxBody = options.triggerConfig?.httpPollMaxBodyBytes ?? options.httpPollMaxBodyBytes
    if (typeof maxBody === 'number' && Number.isFinite(maxBody) && maxBody > 0) {
      const bytes = Buffer.byteLength(spec.body, 'utf8')
      if (bytes > maxBody) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.http_poll_body_too_large', { max: maxBody }),
        )
      }
    }
  }

  const minInterval =
    options.triggerConfig?.minPollIntervalSeconds ?? options.minPollIntervalSeconds
  if (
    typeof minInterval === 'number' &&
    Number.isFinite(minInterval) &&
    minInterval > 0 &&
    spec.interval_seconds < minInterval
  ) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.http_poll_interval_too_short', {
        seconds: spec.interval_seconds,
        min: minInterval,
      }),
    )
  }

  if (spec.mode === 'match' && trimOrUndefined(spec.expect) === undefined) {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.http_poll_expect_required'))
  }
}

/** Validates a command probe's interval and mode-specific expectation. */
export function validateCommandProbeTrigger(
  spec: CommandProbeTriggerSpec,
  options: TriggerSpecValidationOptions = {},
): void {
  const minInterval =
    options.triggerConfig?.minPollIntervalSeconds ?? options.minPollIntervalSeconds
  if (
    typeof minInterval === 'number' &&
    Number.isFinite(minInterval) &&
    minInterval > 0 &&
    spec.interval_seconds < minInterval
  ) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.command_probe_interval_too_short', {
        seconds: spec.interval_seconds,
        min: minInterval,
      }),
    )
  }
  if (spec.mode === 'stdout_match' && trimOrUndefined(spec.expect_pattern) === undefined) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.command_probe_expect_pattern_required'),
    )
  }
}

type ValidationNowOrOptions = Date | TriggerSpecValidationOptions

function splitValidationArguments(
  nowOrOptions: ValidationNowOrOptions,
  maybeOptions: TriggerSpecValidationOptions,
): { now: Date; options: TriggerSpecValidationOptions } {
  if (nowOrOptions instanceof Date) return { now: nowOrOptions, options: maybeOptions }
  return { now: new Date(), options: nowOrOptions }
}

/**
 * Validates a trigger condition at creation time. Time triggers keep their
 * historical validation in the tools/admin API; the M1/M2 event and calendar
 * kinds are checked here so every entry point fails the same localized way.
 *
 * `nowOrOptions` accepts either the evaluation instant (the historical second
 * argument) or the workspace-boundary options directly.
 */
export function validateTriggerSpecForCreate(
  spec: TriggerSpec,
  nowOrOptions: ValidationNowOrOptions = new Date(),
  maybeOptions: TriggerSpecValidationOptions = {},
): TriggerSpecValidationResult {
  const { now, options } = splitValidationArguments(nowOrOptions, maybeOptions)
  assertTriggerKindEnabled(spec.kind, options.triggerConfig)
  switch (spec.kind) {
    case 'cron':
      return validateCronTrigger(spec, now)

    case 'message': {
      const participantId = trimOrUndefined(spec.participant_id)
      const conversationId = trimOrUndefined(spec.conversation_id)
      const source = trimOrUndefined(spec.source)
      const pattern = trimOrUndefined(spec.pattern)
      if (!participantId && !conversationId && !source && !pattern) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.message_filter_required'),
        )
      }
      if (pattern && spec.match_mode === 'regex') {
        validateSafeRegex(pattern, spec.case_insensitive !== false)
      }
      return { nextFireAt: null }
    }

    case 'no_reply': {
      if (!trimOrUndefined(spec.participant_id)) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.no_reply_participant_required'),
        )
      }
      const deadlineMs = Date.parse(spec.deadline_at)
      if (!Number.isFinite(deadlineMs)) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.no_reply_deadline_invalid', {
            deadline: spec.deadline_at,
          }),
        )
      }
      if (deadlineMs <= now.getTime()) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.no_reply_deadline_past', {
            deadline: spec.deadline_at,
          }),
        )
      }
      return { nextFireAt: new Date(deadlineMs).toISOString() }
    }

    case 'idle': {
      if (!Number.isInteger(spec.idle_seconds) || spec.idle_seconds <= 0) {
        throw new TriggerValidationError(tr('tool_result.trigger_validation.idle_seconds_invalid'))
      }
      if (spec.scope === 'participant' && !trimOrUndefined(spec.participant_id)) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.idle_participant_required'),
        )
      }
      return { nextFireAt: null }
    }

    case 'lifecycle':
      validateLifecycleTrigger(spec)
      return { nextFireAt: null }

    case 'file':
      validateFileTrigger(spec, options)
      return { nextFireAt: null }

    case 'webhook':
      validateWebhookTrigger(spec)
      return { nextFireAt: null }

    case 'http_poll':
      validateHttpPollTrigger(spec, options)
      return { nextFireAt: null }

    case 'command_probe':
      validateCommandProbeTrigger(spec, options)
      return { nextFireAt: null }

    default:
      return { nextFireAt: null }
  }
}
