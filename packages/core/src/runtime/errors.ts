import { getOverflowPatterns } from '@earendil-works/pi-ai'

export const CYCLE_ERROR_CATEGORIES = [
  'transient',
  'auth',
  'quota',
  'config',
  'context_overflow',
  'invalid_request',
  'unknown',
] as const

export type CycleErrorCategory = (typeof CYCLE_ERROR_CATEGORIES)[number]

export interface LLMRequestErrorOptions {
  category: CycleErrorCategory
  statusCode?: number
  retryAfterMs?: number
  provider?: string
  model?: string
  rawMessage?: string
  cause?: unknown
}

/**
 * Structured error thrown by LLM providers so `Brain` and `AgentRuntime` can
 * distinguish transient outages, auth/quota/config problems, context overflows,
 * and malformed requests without guessing from unstructured strings.
 */
export class LLMRequestError extends Error {
  readonly category: CycleErrorCategory
  readonly statusCode: number | null
  readonly retryAfterMs: number | null
  readonly provider: string | null
  readonly model: string | null
  readonly rawMessage: string

  constructor(message: string, options: LLMRequestErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'LLMRequestError'
    this.category = options.category
    this.statusCode =
      typeof options.statusCode === 'number' && Number.isFinite(options.statusCode)
        ? Math.trunc(options.statusCode)
        : null
    this.retryAfterMs =
      typeof options.retryAfterMs === 'number' &&
      Number.isFinite(options.retryAfterMs) &&
      options.retryAfterMs >= 0
        ? Math.trunc(options.retryAfterMs)
        : null
    this.provider = options.provider?.trim() || null
    this.model = options.model?.trim() || null
    this.rawMessage = options.rawMessage ?? message
  }
}

export interface ClassifiedCycleError {
  category: CycleErrorCategory
  statusCode: number | null
  retryAfterMs: number | null
  provider: string | null
  model: string | null
  message: string
  /** Redacted, single-line summary safe for logs, /status, and admin UI. */
  summary: string
}

const CONTEXT_OVERFLOW_EXTRA_PATTERNS: readonly RegExp[] = [
  /context[_\s-]?length[_\s-]?exceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /prompt too long/i,
  /request[_\s-]?too[_\s-]?large/i,
  /input token count exceeds/i,
  /exceeds the context window/i,
  /reduce the length of the messages/i,
  /token limit exceeded/i,
  /too many tokens/i,
]

const QUOTA_ERROR_PATTERN = new RegExp(
  [
    'insufficient_quota',
    'quota[\\s_-]?exceeded',
    'out of budget',
    'billing',
    'credit balance',
    'insufficient[\\s_-]?balance',
    'insufficient[\\s_-]?credits?',
    'payment required',
    'GoUsageLimitError',
    'FreeUsageLimitError',
    'Monthly usage limit reached',
    'available balance',
    'subscription_sharing_usage_limit_exceeded',
    'subscription_sharing_workplace_individual_usage_limit_exceeded',
    '"code"\\s*:\\s*"?1308(?![0-9])',
  ].join('|'),
  'i',
)

const AUTH_ERROR_PATTERN = new RegExp(
  [
    'invalid[\\s_-]?api[\\s_-]?key',
    'incorrect api key',
    'api[\\s_-]?key[\\s_-]?(?:not valid|invalid|expired|missing|revoked)',
    'authentication[\\s_-]?(?:error|failed)',
    'unauthorized',
    'permission[\\s_-]?(?:error|denied)',
    'invalid x-api-key',
    'oauth refresh failed',
    'oauth auth derivation failed',
    'invalid bearer token',
    'access denied',
    'forbidden',
  ].join('|'),
  'i',
)

const CONFIG_ERROR_PATTERN = new RegExp(
  [
    'model[\\s_-]?not[\\s_-]?found',
    'no active model',
    'not registered',
    'missing base url',
    'unknown model',
    'unsupported model',
    'model [`\'"]?[^`\'"]+[`\'"]? does not exist',
    'the model .* does not exist',
  ].join('|'),
  'i',
)

const TRANSIENT_ERROR_PATTERN = new RegExp(
  [
    'overloaded',
    'server[\\s_-]?busy',
    'servers are currently busy',
    'currently experiencing high demand',
    'model is at capacity',
    'admission ceiling',
    'rate[\\s_-]?limit',
    'too many requests',
    'rate increased too quickly',
    'service[\\s_-]?(?:is[\\s_-]?)?(?:temporarily[\\s_-]?)?unavailable',
    'provider[\\s_-]?(?:is[\\s_-]?)?temporarily[\\s_-]?unavailable',
    'server[\\s_-]?error',
    'internal[\\s_-]?error',
    'bad gateway',
    'gateway timeout',
    'provider[\\s_-]?returned[\\s_-]?(?:an[\\s_-]?)?error',
    '"type"\\s*:\\s*"api_error"',
    'unable to forward upstream',
    'upstream[\\s_-]?request[\\s_-]?failed',
    'upstream_stream_read_error',
    'stream was interrupted',
    'stream ended',
    'ended without',
    'http/?2 stream failed',
    'network[\\s_-]?error',
    'connection[\\s_-]?error',
    'connection[\\s_-]?refused',
    'connection[\\s_-]?lost',
    'connection[\\s_-]?closed',
    'connection reset',
    'other side closed',
    'fetch failed',
    'socket hang up',
    'socket connection was closed',
    'reset before headers',
    'upstream[\\s_-]?connect',
    'getaddrinfo',
    'timed? out',
    'timeout',
    'websocket[\\s_-]?(?:closed|error)',
    '(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)(?![a-z0-9_])',
    '(?<![a-z0-9])(?:408|429|500|502|503|504|520|521|522|523|524|525|529)(?![a-z0-9])',
  ].join('|'),
  'i',
)

const INVALID_REQUEST_PATTERN = new RegExp(
  [
    'invalid[\\s_-]?request[\\s_-]?error',
    'bad request',
    'unprocessable entity',
    'invalid role',
    'tool_use_id',
    'tool_call_id',
    'must be followed by tool_result',
    'invalid messages?',
    'malformed',
  ].join('|'),
  'i',
)

const TRANSIENT_HTTP_STATUSES = new Set([
  408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 529,
])

const TRANSIENT_NODE_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
])

const MAX_PARSED_RETRY_AFTER_MS = 10 * 60_000

/**
 * Parses `Retry-After` or `retry-after-ms` from a header map or `Headers`.
 * Returns `null` when absent or invalid.
 */
export function parseRetryAfterMs(
  headers: Record<string, string> | Headers | undefined | null,
  nowMs = Date.now(),
): number | null {
  if (!headers) return null
  const get = (name: string): string | null => {
    if (headers instanceof Headers) return headers.get(name)
    const lower = name.toLowerCase()
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return v
    }
    return null
  }
  const msRaw = get('retry-after-ms')?.trim()
  if (msRaw) {
    const ms = Number(msRaw)
    if (Number.isFinite(ms) && ms >= 0) {
      return Math.min(Math.trunc(ms), MAX_PARSED_RETRY_AFTER_MS)
    }
  }
  const raw = get('retry-after')?.trim()
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.trunc(seconds * 1000), MAX_PARSED_RETRY_AFTER_MS)
  }
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, Math.trunc(dateMs - nowMs)), MAX_PARSED_RETRY_AFTER_MS)
  }
  return null
}

/**
 * Produces a single-line, redacted summary of an error safe for logs, `/status`,
 * and admin UI surfaces. Strips Bearer tokens, API-key-like prefixes, and
 * credential query parameters.
 */
export function sanitizeErrorSummary(input: unknown, maxLen = 200): string {
  const raw =
    input instanceof Error
      ? input.message
        ? input.name === 'Error' || input.name === 'LLMRequestError'
          ? input.message
          : `${input.name}: ${input.message}`
        : input.name
      : String(input ?? '')
  const redacted = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pk|rk|xoxb|xoxp|ghp|gho|AIza)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(
      /([?&](?:api_?key|key|token|access_token|secret|password)=)[^&\s"'<>]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\s+/g, ' ')
    .trim()
  if (redacted.length <= maxLen) return redacted
  return `${redacted.slice(0, Math.max(0, maxLen - 1))}…`
}

function matchesOverflowMessage(message: string): boolean {
  if (!message) return false
  for (const pattern of getOverflowPatterns()) {
    if (pattern.test(message)) return true
  }
  for (const pattern of CONTEXT_OVERFLOW_EXTRA_PATTERNS) {
    if (pattern.test(message)) return true
  }
  return false
}

export function classifyProviderResponseError(params: {
  message?: string
  statusCode?: number | null
  isOverflow?: boolean
  isRetryable?: boolean
  nodeCode?: string | null
}): CycleErrorCategory {
  const message = params.message ?? ''
  const status = typeof params.statusCode === 'number' ? params.statusCode : null

  if (params.isOverflow || status === 413 || matchesOverflowMessage(message)) {
    return 'context_overflow'
  }
  // Check quota BEFORE transient/429 because several providers send quota/plan
  // exhaustion with HTTP 429.
  if (status === 402 || QUOTA_ERROR_PATTERN.test(message)) {
    return 'quota'
  }
  if (status === 401 || status === 403 || AUTH_ERROR_PATTERN.test(message)) {
    return 'auth'
  }
  if (status === 404 || CONFIG_ERROR_PATTERN.test(message)) {
    return 'config'
  }
  if (
    params.isRetryable ||
    (status !== null && TRANSIENT_HTTP_STATUSES.has(status)) ||
    (params.nodeCode && TRANSIENT_NODE_CODES.has(params.nodeCode)) ||
    TRANSIENT_ERROR_PATTERN.test(message)
  ) {
    return 'transient'
  }
  if (status === 400 || status === 422 || INVALID_REQUEST_PATTERN.test(message)) {
    return 'invalid_request'
  }
  return 'unknown'
}

function extractStatusCode(err: unknown, message: string): number | null {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>
    for (const key of ['statusCode', 'status']) {
      const val = rec[key]
      if (typeof val === 'number' && Number.isInteger(val) && val >= 100 && val <= 599) {
        return val
      }
    }
    if (rec['cause']) {
      const fromCause = extractStatusCode(rec['cause'], '')
      if (fromCause !== null) return fromCause
    }
  }
  const m =
    /\bHTTP\s+(\d{3})\b/i.exec(message) ??
    /\bstatus(?:\s+code)?\s*[:=]\s*(\d{3})\b/i.exec(message) ??
    /^(\d{3})\s+/.exec(message.trim())
  if (m?.[1]) {
    const n = Number(m[1])
    if (n >= 100 && n <= 599) return n
  }
  return null
}

function extractNodeCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null
  const rec = err as Record<string, unknown>
  if (typeof rec['code'] === 'string' && rec['code'].trim()) {
    return rec['code'].trim()
  }
  if (rec['cause']) return extractNodeCode(rec['cause'])
  return null
}

function collectErrorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err ?? '')
  const parts = [err.message]
  const cause = (err as { cause?: unknown }).cause
  if (cause instanceof Error && cause.message && !err.message.includes(cause.message)) {
    parts.push(cause.message)
  } else if (typeof cause === 'string' && cause && !err.message.includes(cause)) {
    parts.push(cause)
  }
  return parts.filter(Boolean).join(': ')
}

/**
 * Classifies any error raised during an `AgentRuntime` cycle or `Brain` call.
 */
export function classifyCycleError(err: unknown): ClassifiedCycleError {
  if (err instanceof LLMRequestError) {
    return {
      category: err.category,
      statusCode: err.statusCode,
      retryAfterMs: err.retryAfterMs,
      provider: err.provider,
      model: err.model,
      message: err.message,
      summary: sanitizeErrorSummary(err),
    }
  }

  const message = collectErrorText(err)
  const summary = sanitizeErrorSummary(err)
  const statusCode = extractStatusCode(err, message)
  const nodeCode = extractNodeCode(err)

  if (err instanceof Error) {
    if (
      err.name === 'NoActiveModelError' ||
      err.name === 'ProviderNotFoundError' ||
      err.name === 'ModelNotSupportedError'
    ) {
      return {
        category: 'config',
        statusCode,
        retryAfterMs: null,
        provider: null,
        model: null,
        message,
        summary,
      }
    }
    if (err.name === 'ModelsError') {
      const code = (err as { code?: unknown }).code
      if (code === 'auth' || code === 'oauth') {
        return {
          category: 'auth',
          statusCode,
          retryAfterMs: null,
          provider: null,
          model: null,
          message,
          summary,
        }
      }
      if (code === 'model_validation' || code === 'model_source') {
        return {
          category: 'config',
          statusCode,
          retryAfterMs: null,
          provider: null,
          model: null,
          message,
          summary,
        }
      }
      if (code === 'stream') {
        return {
          category: 'transient',
          statusCode,
          retryAfterMs: null,
          provider: null,
          model: null,
          message,
          summary,
        }
      }
    }
    if (err.name === 'TimeoutError') {
      return {
        category: 'transient',
        statusCode,
        retryAfterMs: null,
        provider: null,
        model: null,
        message,
        summary,
      }
    }
  }

  const category = classifyProviderResponseError({
    message,
    statusCode,
    nodeCode,
  })
  return {
    category,
    statusCode,
    retryAfterMs: null,
    provider: null,
    model: null,
    message,
    summary,
  }
}

/**
 * Whether `Brain` should fail-fast on the current candidate (skipping extra
 * retries on the same provider/model) and immediately move to the next
 * fallback candidate.
 */
export function shouldFailFastCandidate(category: CycleErrorCategory): boolean {
  return (
    category === 'auth' ||
    category === 'quota' ||
    category === 'config' ||
    category === 'context_overflow' ||
    category === 'invalid_request'
  )
}
