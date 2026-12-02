import type {
  TriggerKind,
  TriggerProbeState,
  TriggerRecord,
  TriggerSpec,
} from '@coworker/contracts'
import { DEFAULT_TRIGGER_CONFIG } from '@coworker/contracts'

/**
 * A candidate hit reported by a trigger source. Sources only observe their
 * condition; the engine owns policy, persistence, and delivery.
 */
export interface TriggerMatchCandidate {
  recordId: string
  reason: 'matched' | 'expired' | 'disarmed' | 'error'
  matchedAt: Date
  /** Compact context used by the wake-up text and the log. */
  context?: Record<string, unknown>
  /** Optional probe baseline the source wants persisted with this hit. */
  probePatch?: Partial<TriggerProbeState>
  /** How many seconds the hit was already overdue when it was restored from disk. */
  restoredLateSeconds?: number
}

/**
 * Pluggable trigger source SPI. Implementations sync their observed records
 * from the store, own any listeners/timers they need, and report hits to the
 * sink (`TriggerEngine`).
 */
export interface TriggerSource<K extends TriggerKind = TriggerKind> {
  readonly kind: K
  sync(records: readonly TriggerRecord[]): void
  start(): void
  stop(): void
  tick?(now: Date): void
}

/** Where a source reports candidates; satisfied by `TriggerEngine`. */
export interface TriggerCandidateSink {
  handleCandidate(candidate: TriggerMatchCandidate): unknown
  /**
   * Persists a probe baseline that did not produce a candidate (a first poll,
   * or a healthy poll whose value did not change). Optional so lightweight
   * sinks in tests only need `handleCandidate`.
   */
  recordProbeObservation?(recordId: string, patch: Partial<TriggerProbeState>): void
}

/** What the engine hands to the runtime after a trigger passes the policy gate. */
export interface TriggerDeliveryPayload {
  record: TriggerRecord
  reason: 'matched' | 'expired' | 'error' | 'test'
  matchedAt: Date
  context?: Record<string, unknown>
  restoredLateSeconds?: number
}

/** Guardrails loaded from `TRIGGER__*` environment variables. */
export interface TriggerRuntimeConfig {
  enableWebhook: boolean
  enableHttpPoll: boolean
  enableCommandProbe: boolean
  maxActivePerRuntime: number
  minPollIntervalSeconds: number
  probeTimeoutSeconds: number
  probeMaxConsecutiveErrors: number
  contextMaxChars: number
  webhookMaxBodyBytes: number
  httpPollMaxBodyBytes: number
}

function readBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  const text = raw.trim().toLowerCase()
  if (text === '') return fallback
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return fallback
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.trunc(value)
}

/** Reads `TRIGGER__*` overrides; every permission-style source defaults to enabled. */
export function loadTriggerRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TriggerRuntimeConfig {
  return {
    enableWebhook: readBoolean(
      env['TRIGGER__ENABLE_WEBHOOK'],
      DEFAULT_TRIGGER_CONFIG.enableWebhook,
    ),
    enableHttpPoll: readBoolean(
      env['TRIGGER__ENABLE_HTTP_POLL'],
      DEFAULT_TRIGGER_CONFIG.enableHttpPoll,
    ),
    enableCommandProbe: readBoolean(
      env['TRIGGER__ENABLE_COMMAND_PROBE'],
      DEFAULT_TRIGGER_CONFIG.enableCommandProbe,
    ),
    maxActivePerRuntime: readPositiveInt(
      env['TRIGGER__MAX_ACTIVE_PER_RUNTIME'],
      DEFAULT_TRIGGER_CONFIG.maxActivePerRuntime,
    ),
    minPollIntervalSeconds: readPositiveInt(
      env['TRIGGER__MIN_POLL_INTERVAL_SECONDS'],
      DEFAULT_TRIGGER_CONFIG.minPollIntervalSeconds,
    ),
    probeTimeoutSeconds: readPositiveInt(
      env['TRIGGER__PROBE_TIMEOUT_SECONDS'],
      DEFAULT_TRIGGER_CONFIG.probeTimeoutSeconds,
    ),
    probeMaxConsecutiveErrors: readPositiveInt(
      env['TRIGGER__PROBE_MAX_CONSECUTIVE_ERRORS'],
      DEFAULT_TRIGGER_CONFIG.probeMaxConsecutiveErrors,
    ),
    contextMaxChars: readPositiveInt(
      env['TRIGGER__CONTEXT_MAX_CHARS'],
      DEFAULT_TRIGGER_CONFIG.contextMaxChars,
    ),
    webhookMaxBodyBytes: readPositiveInt(
      env['TRIGGER__WEBHOOK_MAX_BODY_BYTES'],
      DEFAULT_TRIGGER_CONFIG.webhookMaxBodyBytes,
    ),
    httpPollMaxBodyBytes: readPositiveInt(
      env['TRIGGER__HTTP_POLL_MAX_BODY_BYTES'],
      DEFAULT_TRIGGER_CONFIG.httpPollMaxBodyBytes,
    ),
  }
}

/**
 * Legacy `alarms.json` projection of a time trigger. Kept as a separate type
 * from `TriggerRecord` so existing callers keep their familiar shape.
 */
export interface AlarmRecord {
  id: string
  trigger_at: string
  fire_at: string
  message: string
  repeat_seconds: number | null
  created_at: string
  fired: boolean
  /**
   * Seconds an alarm was already overdue when its file was loaded, because the
   * process that should have fired it was not running. Only the record
   * `claimDue` hands out for that first firing carries it; a later repeat of
   * the same alarm is on time again.
   */
  restored_late_seconds?: number
}

/** The subset of `TriggerRecord` a source of kind `K` observes. */
export type TriggerRecordOf<K extends TriggerKind> = TriggerRecord & {
  trigger: Extract<TriggerSpec, { kind: K }>
}
