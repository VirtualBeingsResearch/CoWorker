import { createHash } from 'node:crypto'
import type { HttpPollTriggerSpec, TriggerProbeState, TriggerRecord } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { resolveHttpPollHeaders } from './httpHeaders.js'
import { truncateTriggerContext } from './policy.js'
import type { TriggerStore } from './store.js'
import type {
  TriggerCandidateSink,
  TriggerRecordOf,
  TriggerRuntimeConfig,
  TriggerSource,
} from './types.js'
import { loadTriggerRuntimeConfig } from './types.js'
import { TriggerValidationError } from './validation.js'

const log = getLogger('core.triggers.httpPoll')

type HttpPollRecord = TriggerRecordOf<'http_poll'>

/** Hard cap on how much of one response body is read into memory. */
export const HTTP_POLL_MAX_RESPONSE_BYTES = 256 * 1024

export type HttpPollFetch = (url: string, init?: RequestInit) => Promise<Response>

export interface HttpPollTriggerSourceOptions {
  store: TriggerStore
  sink: TriggerCandidateSink
  /** Guardrails; the engine's config is normally passed here. */
  config?: Partial<TriggerRuntimeConfig>
  /** Fetch implementation injection for deterministic tests. */
  fetchImpl?: HttpPollFetch
  /** Environment used for `${ENV_VAR}` header resolution. */
  env?: Readonly<Record<string, string | undefined>>
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isMessageObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Splits `items.0.status` (and `items[0].status`) into path segments. */
function splitJsonPath(jsonPath: string): string[] {
  return jsonPath
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '')
}

/**
 * Resolves a dot path on parsed JSON. Array indices are numeric segments.
 * Returns `undefined` when the path does not exist, which the caller reports
 * as a probe error instead of guessing a value.
 */
export function resolveJsonDotPath(value: unknown, jsonPath: string): unknown {
  const segments = splitJsonPath(jsonPath)
  if (segments.length === 0) return undefined
  let current: unknown = value
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined
      const index = Number(segment)
      if (index < 0 || index >= current.length) return undefined
      current = current[index]
      continue
    }
    if (!isMessageObject(current)) return undefined
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

/** Renders a JSON value as the text a `diff`/`match` mode compares. */
export function stringifyExtractedJson(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (value === null) return 'null'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Reads a response body while enforcing {@link HTTP_POLL_MAX_RESPONSE_BYTES}. */
async function readBodyLimited(response: Response): Promise<string> {
  const body = response.body
  if (!body) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > HTTP_POLL_MAX_RESPONSE_BYTES) {
        throw new Error(
          tr('tool_result.trigger_probe.http_response_too_large', {
            max: HTTP_POLL_MAX_RESPONSE_BYTES,
          }),
        )
      }
      chunks.push(value)
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The stream may already be closed or errored.
    }
  }
  if (chunks.length === 0) return ''
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

/**
 * Polls `http_poll` triggers on their `interval_seconds` schedule.
 *
 * The source owns request execution, header resolution, extraction, and the
 * persisted probe baseline. It never bypasses the engine: a hit is reported as
 * a candidate, and a failure is reported as an `error` candidate so the engine
 * counts consecutive failures and trips the circuit breaker.
 */
export class HttpPollTriggerSource implements TriggerSource<'http_poll'> {
  readonly kind = 'http_poll' as const

  private readonly store: TriggerStore
  private readonly sink: TriggerCandidateSink
  readonly config: TriggerRuntimeConfig
  private readonly fetchImpl: HttpPollFetch
  private readonly env: Readonly<Record<string, string | undefined>>
  private readonly inFlight = new Set<string>()
  private records: HttpPollRecord[] = []
  private started = false
  private adjusting = false

  constructor(options: HttpPollTriggerSourceOptions) {
    this.store = options.store
    this.sink = options.sink
    this.config = { ...loadTriggerRuntimeConfig(), ...options.config }
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.env = options.env ?? process.env
  }

  get isEnabled(): boolean {
    return this.config.enableHttpPoll
  }

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is HttpPollRecord => record.trigger.kind === 'http_poll',
    )
    if (!this.started || !this.config.enableHttpPoll) return
    this.ensureSchedule()
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.sync(this.records)
  }

  stop(): void {
    this.started = false
  }

  tick(now: Date): void {
    if (!this.started || !this.config.enableHttpPoll) return
    const nowMs = now.getTime()
    for (const record of [...this.records]) {
      if (record.state.status !== 'active') continue
      if (this.inFlight.has(record.id)) continue
      const scheduled = record.state.next_fire_at
      const dueMs = scheduled ? Date.parse(scheduled) : Number.NaN
      if (Number.isFinite(dueMs) && dueMs > nowMs) continue
      this.scheduleNext(record.id, nowMs)
      this.beginPoll(record.id, now)
    }
  }

  /**
   * Runs one poll immediately, regardless of its schedule. Exposed so tests
   * and diagnostics can drive a deterministic pass without waiting a timer.
   */
  async pollNow(recordId: string, now: Date = new Date()): Promise<boolean> {
    if (!this.config.enableHttpPoll || this.inFlight.has(recordId)) return false
    const record = this.store.get(recordId)
    if (!record || record.trigger.kind !== 'http_poll' || record.state.status !== 'active') {
      return false
    }
    this.inFlight.add(recordId)
    try {
      await this.executePoll(record as HttpPollRecord, now)
    } finally {
      this.inFlight.delete(recordId)
    }
    return true
  }

  private ensureSchedule(): void {
    if (this.adjusting) return
    this.adjusting = true
    try {
      const now = new Date()
      for (const record of [...this.records]) {
        if (record.state.status !== 'active') continue
        if (record.state.next_fire_at) continue
        this.store.applyStateMutation(record.id, (live) => {
          if (live.trigger.kind !== 'http_poll' || live.state.status !== 'active') return false
          if (live.state.next_fire_at) return false
          live.state.next_fire_at = now.toISOString()
          return true
        })
      }
    } finally {
      this.adjusting = false
    }
  }

  private scheduleNext(recordId: string, nowMs: number): void {
    const record = this.store.get(recordId)
    if (!record || record.trigger.kind !== 'http_poll') return
    const intervalMs = Math.max(1, Math.trunc(record.trigger.interval_seconds)) * 1000
    this.store.applyStateMutation(recordId, (live) => {
      if (live.trigger.kind !== 'http_poll' || live.state.status !== 'active') return false
      live.state.next_fire_at = new Date(nowMs + intervalMs).toISOString()
      return true
    })
  }

  private beginPoll(recordId: string, now: Date): boolean {
    const record = this.store.get(recordId)
    if (!record || record.trigger.kind !== 'http_poll' || record.state.status !== 'active') {
      return false
    }
    this.inFlight.add(recordId)
    void this.executePoll(record as HttpPollRecord, now)
      .catch((err) => {
        log.warn(`http_poll execution failed for ${recordId}:`, err)
      })
      .finally(() => {
        this.inFlight.delete(recordId)
      })
    return true
  }

  private async executePoll(record: HttpPollRecord, now: Date): Promise<void> {
    let response: Response
    let extracted: string
    try {
      const trigger = record.trigger
      const method = trigger.method ?? 'GET'
      const headers = resolveHttpPollHeaders(trigger.headers, this.env)
      const init: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(Math.max(1, this.config.probeTimeoutSeconds) * 1000),
      }
      if (method === 'POST' && trigger.body !== undefined) init.body = trigger.body
      response = await this.fetchImpl(trigger.url, init)
      extracted = await this.extractValue(response, trigger)
    } catch (err) {
      this.reportError(record, this.errorMessage(err), now)
      return
    }

    if ((record.trigger.mode ?? 'diff') === 'match') {
      this.applyMatch(record, response, extracted, now)
    } else {
      this.applyDiff(record, response, extracted, now)
    }
  }

  private async extractValue(response: Response, trigger: HttpPollTriggerSpec): Promise<string> {
    if (trigger.extract?.status_code) return String(response.status)
    if (!response.ok) {
      throw new Error(
        tr('tool_result.trigger_probe.http_status_error', { status: response.status }),
      )
    }
    const text = await readBodyLimited(response)
    const jsonPath = trigger.extract?.json_path?.trim()
    if (!jsonPath) return text

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      throw new Error(
        tr('tool_result.trigger_probe.http_json_invalid', {
          error: err instanceof Error ? err.message : String(err),
        }),
        { cause: err },
      )
    }
    const value = resolveJsonDotPath(parsed, jsonPath)
    if (value === undefined) {
      throw new Error(tr('tool_result.trigger_probe.http_json_path_missing', { path: jsonPath }))
    }
    return stringifyExtractedJson(value)
  }

  private applyDiff(
    record: HttpPollRecord,
    response: Response,
    extracted: string,
    now: Date,
  ): void {
    const hash = hashText(extracted)
    const excerpt = truncateTriggerContext(extracted, this.config.contextMaxChars)
    const probe = record.state.probe
    const checkedAt = now.toISOString()

    if (probe?.last_hash === undefined) {
      // First successful poll: persist the baseline without firing so a
      // restart (or a fresh trigger) does not wake the agent for existing data.
      this.observe(record.id, {
        last_hash: hash,
        last_excerpt: excerpt,
        last_checked_at: checkedAt,
        consecutive_errors: 0,
      })
      return
    }

    if (hash !== probe.last_hash) {
      this.sink.handleCandidate({
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context: {
          url: record.trigger.url,
          method: record.trigger.method ?? 'GET',
          status: response.status,
          previous_excerpt: probe.last_excerpt ?? '',
          current_excerpt: excerpt,
        },
        probePatch: {
          last_hash: hash,
          last_excerpt: excerpt,
          last_checked_at: checkedAt,
          consecutive_errors: 0,
        },
      })
      return
    }

    this.observe(record.id, { last_checked_at: checkedAt, consecutive_errors: 0 })
  }

  private applyMatch(
    record: HttpPollRecord,
    response: Response,
    extracted: string,
    now: Date,
  ): void {
    const expect = record.trigger.expect ?? ''
    const matched = record.trigger.extract?.status_code
      ? extracted === expect
      : extracted.includes(expect)
    const edgeTriggered = record.trigger.edge_triggered ?? true
    const wasMatched = record.state.probe?.last_matched === true
    const shouldFire = matched && (!edgeTriggered || !wasMatched)
    const excerpt = truncateTriggerContext(extracted, this.config.contextMaxChars)
    const checkedAt = now.toISOString()
    const patch: Partial<TriggerProbeState> = {
      last_matched: matched,
      last_excerpt: excerpt,
      last_checked_at: checkedAt,
      consecutive_errors: 0,
    }

    if (shouldFire) {
      this.sink.handleCandidate({
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context: {
          url: record.trigger.url,
          method: record.trigger.method ?? 'GET',
          status: response.status,
          expect,
          excerpt,
        },
        probePatch: patch,
      })
      return
    }
    this.observe(record.id, patch)
  }

  private reportError(record: HttpPollRecord, message: string, now: Date): void {
    log.warn(`http_poll trigger ${record.id} failed: ${message}`)
    this.sink.handleCandidate({
      recordId: record.id,
      reason: 'error',
      matchedAt: now,
      context: { error: message },
      probePatch: { last_checked_at: now.toISOString(), last_error: message },
    })
  }

  private observe(recordId: string, patch: Partial<TriggerProbeState>): void {
    if (this.sink.recordProbeObservation) {
      this.sink.recordProbeObservation(recordId, patch)
      return
    }
    this.store.applyStateMutation(recordId, (live) => {
      live.state.probe = {
        ...live.state.probe,
        ...patch,
        last_checked_at: patch.last_checked_at ?? new Date().toISOString(),
      }
      return true
    })
  }

  private errorMessage(err: unknown): string {
    if (err instanceof TriggerValidationError) return err.message
    if (err instanceof Error) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        return tr('tool_result.trigger_probe.http_timeout', {
          seconds: this.config.probeTimeoutSeconds,
        })
      }
      return err.message
    }
    return String(err)
  }
}

/** True when the store record is an active http_poll trigger. */
export function isHttpPollRecord(record: TriggerRecord): record is HttpPollRecord {
  return record.trigger.kind === 'http_poll'
}
