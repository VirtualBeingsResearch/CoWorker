import type { TriggerRecord } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { TriggerValidationError } from './validation.js'

/**
 * Request headers an `http_poll` trigger may never set. They are either
 * hop-by-hop headers managed by the fetch implementation or headers whose
 * values would let a stored trigger change how the request is framed.
 */
export const FORBIDDEN_HTTP_POLL_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
])

/** Most custom headers one poll may send. */
export const MAX_HTTP_POLL_HEADERS = 20

/** Largest serialized (`name: value\r\n`) header block a poll may send. */
export const MAX_HTTP_POLL_HEADER_BYTES = 8192

/** RFC 9110 `token` characters, the only ones a header name may use. */
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** `${ENV_VAR}` placeholders resolved from the process environment. */
export const HTTP_HEADER_ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** Non-global companion used only to detect whether a template is present. */
const HTTP_HEADER_ENV_TEST_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/

/** Whether `name` looks like it carries a credential and must be redacted. */
export function isSensitiveHeaderName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  if (normalized === 'authorization' || normalized === 'cookie' || normalized === 'x-api-key') {
    return true
  }
  return (
    normalized.endsWith('-token') || normalized.endsWith('-secret') || normalized.endsWith('-key')
  )
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function containsLineBreak(text: string): boolean {
  return text.includes('\r') || text.includes('\n')
}

/**
 * Validates the shape, count, size, and CRLF safety of custom poll headers.
 * Throws a localized {@link TriggerValidationError} on the first problem.
 */
export function validateHttpPollHeaders(headers: Record<string, string> | undefined): void {
  if (headers === undefined) return
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new TriggerValidationError(tr('tool_result.trigger_validation.http_poll_headers_invalid'))
  }
  const entries = Object.entries(headers)
  if (entries.length > MAX_HTTP_POLL_HEADERS) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.http_poll_headers_too_many', {
        max: MAX_HTTP_POLL_HEADERS,
      }),
    )
  }
  let totalBytes = 0
  for (const [name, value] of entries) {
    if (typeof value !== 'string') {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.http_poll_header_value_invalid', { name }),
      )
    }
    if (name.trim() === '') {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.http_poll_header_name_empty'),
      )
    }
    if (containsLineBreak(name) || containsLineBreak(value)) {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.http_poll_header_crlf', { name }),
      )
    }
    if (!HTTP_HEADER_NAME_PATTERN.test(name)) {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.http_poll_header_name_invalid', { name }),
      )
    }
    if (FORBIDDEN_HTTP_POLL_HEADERS.has(name.toLowerCase())) {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.http_poll_header_forbidden', { name }),
      )
    }
    totalBytes += byteLength(name) + byteLength(': ') + byteLength(value) + 2
  }
  if (totalBytes > MAX_HTTP_POLL_HEADER_BYTES) {
    throw new TriggerValidationError(
      tr('tool_result.trigger_validation.http_poll_headers_too_large', {
        max: MAX_HTTP_POLL_HEADER_BYTES,
      }),
    )
  }
}

/**
 * Resolves `${ENV_VAR}` placeholders in header values. A referenced variable
 * that is not set is a hard error: sending the literal `${VAR}` text would
 * either leak the placeholder or silently authenticate with garbage.
 */
export function resolveHttpPollHeaders(
  headers: Record<string, string> | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  if (!headers) return {}
  validateHttpPollHeaders(headers)
  const resolved: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const replaced = value.replace(HTTP_HEADER_ENV_PATTERN, (_match, variable: string) => {
      const fromEnv = env[variable]
      if (fromEnv === undefined) {
        throw new TriggerValidationError(
          tr('tool_result.trigger_validation.http_poll_header_env_missing', {
            name: variable,
            header: name,
          }),
        )
      }
      return fromEnv
    })
    if (containsLineBreak(replaced)) {
      throw new TriggerValidationError(
        tr('tool_result.trigger_validation.http_poll_header_crlf', { name }),
      )
    }
    resolved[name] = replaced
  }
  return resolved
}

/**
 * Masks static secrets while keeping `${ENV_VAR}` templates readable. A
 * template holds no plaintext secret, so an operator or the model can still
 * see how a header is configured without learning its value.
 */
export function redactHttpPollHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return headers
  const redacted: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] =
      isSensitiveHeaderName(name) && !HTTP_HEADER_ENV_TEST_PATTERN.test(value) ? '***' : value
  }
  return redacted
}

/**
 * Returns a copy of `record` safe to hand to a tool result, an admin response,
 * or a diagnostic log: sensitive `http_poll` header values are masked.
 */
export function redactTriggerRecordForRead(record: TriggerRecord): TriggerRecord {
  // Legacy alarm projections (`AlarmRecord`) carry no `trigger`; they never
  // contain poll headers, so they pass through unchanged.
  const trigger = (record as { trigger?: TriggerRecord['trigger'] }).trigger
  if (!trigger || trigger.kind !== 'http_poll' || !trigger.headers) return { ...record }
  return {
    ...record,
    trigger: {
      ...trigger,
      headers: redactHttpPollHeaders(trigger.headers),
    },
  }
}
