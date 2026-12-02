import type { CronTriggerSpec, TriggerSpec } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { Cron } from 'croner'

/** Longest regular expression a trigger pattern may use. */
export const MAX_TRIGGER_REGEX_LENGTH = 256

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

/**
 * Validates a trigger condition at creation time. Time triggers keep their
 * historical validation in the tools/admin API; the M1 event and calendar
 * kinds are checked here so every entry point fails the same localized way.
 */
export function validateTriggerSpecForCreate(
  spec: TriggerSpec,
  now: Date = new Date(),
): TriggerSpecValidationResult {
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

    default:
      return { nextFireAt: null }
  }
}
