import type { TriggerKind, TriggerProbeState, TriggerRecord } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { isWithinActiveWindow, truncateTriggerContext } from './policy.js'
import type { TriggerStore } from './store.js'
import {
  loadTriggerRuntimeConfig,
  type TriggerDeliveryPayload,
  type TriggerMatchCandidate,
  type TriggerRuntimeConfig,
  type TriggerSource,
} from './types.js'

const log = getLogger('core.triggers.engine')

export interface TriggerEngineOptions {
  store: TriggerStore
  onDeliver: (payload: TriggerDeliveryPayload) => void
  /** Overrides for the environment-derived guardrails. */
  config?: Partial<TriggerRuntimeConfig>
}

/**
 * Unified trigger engine: owns the policy gate, state transitions, atomic
 * persistence, and the localized wake-up text. Sources only report candidates.
 */
export class TriggerEngine {
  readonly store: TriggerStore
  readonly config: TriggerRuntimeConfig
  readonly onDeliver: (payload: TriggerDeliveryPayload) => void

  private readonly sources = new Map<TriggerKind, TriggerSource>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private tickTimer: NodeJS.Timeout | null = null
  private started = false
  private deliveryTotal = 0

  constructor(options: TriggerEngineOptions) {
    this.store = options.store
    this.onDeliver = options.onDeliver
    this.config = { ...loadTriggerRuntimeConfig(), ...options.config }
    // Any store mutation (tool, admin API, engine itself) re-syncs sources.
    this.store.onChange(() => this.syncSources())
  }

  registerSource(source: TriggerSource): void {
    this.sources.set(source.kind, source)
    source.sync(this.store.listRecords({ status: 'all' }))
    if (this.started) source.start()
  }

  supportedKinds(): TriggerKind[] {
    return [...this.sources.keys()]
  }

  /** Starts the 1s evaluation loop and every registered source. */
  start(): void {
    if (this.started) return
    this.started = true
    this.syncSources()
    for (const source of this.sources.values()) source.start()
    this.tickTimer = setInterval(() => {
      try {
        this.evaluateTick(new Date())
      } catch (err) {
        log.warn('Trigger tick failed:', err)
      }
    }, 1000)
    this.tickTimer.unref?.()
  }

  /** Stops timers, pending debounces, and every registered source. */
  stop(): void {
    this.started = false
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    for (const source of this.sources.values()) source.stop()
  }

  private syncSources(): void {
    const records = this.store.listRecords({ status: 'all' })
    for (const source of this.sources.values()) source.sync(records)
  }

  /**
   * Deterministic evaluation pass: expiry sweep, deferred-window flush, then a
   * tick for every registered source. Returns how many deliveries happened.
   */
  evaluateTick(now: Date = new Date()): number {
    const before = this.deliveryTotal
    const nowMs = now.getTime()

    // 1) TTL sweep. `on_expire: 'fire'` turns the TTL into one timeout event.
    for (const record of this.store.listRecords({ status: 'active' })) {
      const expiresAt = record.policy.expires_at
      if (!expiresAt) continue
      const expiresMs = Date.parse(expiresAt)
      if (!Number.isFinite(expiresMs) || expiresMs > nowMs) continue
      this.expireRecord(record, now)
    }

    // 2) A deferred hit is delivered as soon as the active window reopens.
    for (const record of this.store.listRecords({ status: 'active' })) {
      const deferred = record.state.deferred_context
      if (!deferred) continue
      const window = record.policy.active_window
      if (window && !isWithinActiveWindow(now, window)) continue
      this.handleCandidateInternal(
        {
          recordId: record.id,
          reason: 'matched',
          matchedAt: now,
          context: deferred,
        },
        true,
      )
    }

    // 3) Sources report their own candidates.
    for (const source of this.sources.values()) source.tick?.(now)

    return this.deliveryTotal - before
  }

  /** Runs a candidate through the policy gate. */
  handleCandidate(candidate: TriggerMatchCandidate): TriggerRecord | null {
    return this.handleCandidateInternal(candidate, false)
  }

  /**
   * Persists a probe baseline without running the policy gate. Probe sources
   * use it for their first observation, which must not fire, and for every
   * healthy poll whose value did not change. Persisting it makes `diff` and
   * edge-triggered `match` modes survive a restart, and clearing
   * `consecutive_errors` acknowledges that the endpoint is healthy again.
   */
  recordProbeObservation(recordId: string, patch: Partial<TriggerProbeState>): void {
    this.store.applyStateMutation(recordId, (live) => {
      live.state.probe = {
        ...live.state.probe,
        ...patch,
        last_checked_at: patch.last_checked_at ?? new Date().toISOString(),
      }
      return true
    })
  }

  /** Delivers a manual test notification without touching counters or schedules. */
  triggerTest(id: string): boolean {
    const record = this.store.get(id)
    if (!record) return false
    this.deliver({ record, reason: 'test', matchedAt: new Date() })
    return true
  }

  /**
   * Renders the localized wake-up text. Simple time alarms keep the historical
   * `[alarm reminder] id: message` wording, including the overdue note.
   */
  formatTriggerDelivery(payload: TriggerDeliveryPayload): string {
    const { record } = payload
    const kind = record.trigger.kind

    if (payload.reason === 'test') {
      return tr('tool_result.trigger.test', {
        id: record.id,
        kind,
        message: record.message,
      })
    }
    if (payload.reason === 'error') {
      const error = String(
        payload.context?.['error'] ?? record.state.probe?.last_error ?? record.message,
      )
      return tr('tool_result.trigger.error', {
        id: record.id,
        kind,
        message: record.message,
        error: truncateTriggerContext(error, this.config.contextMaxChars),
      })
    }
    if (payload.reason === 'expired') {
      return tr('tool_result.trigger.expired', {
        id: record.id,
        kind,
        message: record.message,
      })
    }

    if (record.trigger.kind === 'time') {
      const message =
        payload.restoredLateSeconds !== undefined
          ? tr('tool_result.alarm.display', {
              message: record.message,
              note: tr('tool_result.alarm.overdue', { seconds: payload.restoredLateSeconds }),
            })
          : record.message
      return tr('tool_result.alarm.reminder', { id: record.id, message })
    }

    const base = tr('tool_result.trigger.reminder', {
      id: record.id,
      kind,
      message: record.message,
    })
    const context = this.renderContext(payload.context)
    return context ? `${base}${tr('tool_result.trigger.context', { context })}` : base
  }

  private renderContext(context: Record<string, unknown> | undefined): string | null {
    if (!context) return null
    const entries = Object.entries(context)
    if (entries.length === 0) return null
    let text: string
    try {
      text = JSON.stringify(context)
    } catch {
      text = String(context)
    }
    return this.frameUntrusted(truncateTriggerContext(text, this.config.contextMaxChars))
  }

  /**
   * Frames external payload data so it cannot masquerade as runtime
   * instructions. Webhook bodies, HTTP response excerpts, and command output
   * are attacker-controlled; the delimiters make their boundary explicit even
   * after the text was truncated.
   */
  private frameUntrusted(text: string): string {
    return `${tr('tool_result.trigger.untrusted_begin')}\n${text}\n${tr('tool_result.trigger.untrusted_end')}`
  }

  private deliver(payload: TriggerDeliveryPayload): void {
    this.deliveryTotal += 1
    this.onDeliver(payload)
  }

  private handleCandidateInternal(
    candidate: TriggerMatchCandidate,
    skipDebounce: boolean,
  ): TriggerRecord | null {
    let record = this.store.get(candidate.recordId)
    if (!record || record.state.status !== 'active') return null

    if (candidate.probePatch) {
      const patch = candidate.probePatch
      this.store.applyStateMutation(record.id, (live) => {
        live.state.probe = {
          ...live.state.probe,
          ...patch,
          last_checked_at: candidate.matchedAt.toISOString(),
        }
        return true
      })
      record = this.store.get(record.id)
      if (!record || record.state.status !== 'active') return null
    }

    if (candidate.reason === 'disarmed') {
      return this.store.applyStateMutation(record.id, (live) => {
        live.state.status = 'disarmed'
        live.state.deferred_context = null
        return true
      })
    }

    if (candidate.reason === 'error') {
      return this.recordProbeError(record, candidate)
    }

    if (candidate.reason === 'expired') {
      return this.expireRecord(record, candidate.matchedAt, candidate.context)
    }

    // TTL: a hit after the deadline expires the trigger instead of firing it.
    const expiresAt = record.policy.expires_at
    if (expiresAt && Date.parse(expiresAt) <= candidate.matchedAt.getTime()) {
      return this.expireRecord(record, candidate.matchedAt, candidate.context)
    }

    // Active window: drop the hit or keep the latest context for a re-entry flush.
    const window = record.policy.active_window
    if (window && !isWithinActiveWindow(candidate.matchedAt, window)) {
      if (window.outside_policy === 'drop') return null
      return this.store.applyStateMutation(record.id, (live) => {
        live.state.deferred_context = {
          ...(live.state.deferred_context ?? {}),
          ...(candidate.context ?? {}),
        }
        return true
      })
    }

    // Cooldown: suppress while the previous fire is still cooling down.
    const cooldownUntil = record.state.cooldown_until
    if (cooldownUntil && Date.parse(cooldownUntil) > candidate.matchedAt.getTime()) {
      return null
    }

    // Debounce bursty event sources; the timer replays the latest candidate.
    const debounceMs = record.policy.debounce_ms
    if (!skipDebounce && debounceMs !== null && debounceMs !== undefined && debounceMs > 0) {
      this.scheduleDebounce(candidate, debounceMs)
      return null
    }

    const matchedAtIso = candidate.matchedAt.toISOString()
    const matchedAtMs = candidate.matchedAt.getTime()
    const updated = this.store.applyStateMutation(record.id, (live) => {
      live.state.fire_count += 1
      live.state.last_fired_at = matchedAtIso
      const cooldown = live.policy.cooldown_seconds
      live.state.cooldown_until =
        cooldown !== null && cooldown !== undefined && cooldown > 0
          ? new Date(matchedAtMs + cooldown * 1000).toISOString()
          : null

      if (live.trigger.kind === 'time') {
        const repeat = live.trigger.repeat_seconds ?? null
        if (repeat !== null && repeat > 0) {
          const stepMs = repeat * 1000
          const baseMs = Date.parse(live.state.next_fire_at ?? live.trigger.at)
          let nextMs = (Number.isFinite(baseMs) ? baseMs : matchedAtMs) + stepMs
          while (nextMs <= matchedAtMs) nextMs += stepMs
          live.state.next_fire_at = new Date(nextMs).toISOString()
        } else {
          live.state.next_fire_at = null
        }
      }

      live.state.deferred_context = null
      const maxFires = live.policy.max_fires
      if (maxFires !== null && live.state.fire_count >= maxFires) {
        live.state.status = 'fired'
      }
      return true
    })
    if (!updated) return null

    log.info(`Alarm fired: [${updated.id}] ${updated.message}`)
    this.deliver({
      record: updated,
      reason: 'matched',
      matchedAt: candidate.matchedAt,
      ...(candidate.context ? { context: candidate.context } : {}),
      ...(candidate.restoredLateSeconds !== undefined
        ? { restoredLateSeconds: candidate.restoredLateSeconds }
        : {}),
    })
    return updated
  }

  private recordProbeError(
    record: TriggerRecord,
    candidate: TriggerMatchCandidate,
  ): TriggerRecord | null {
    const previous = record.state.probe?.consecutive_errors ?? 0
    const reported = candidate.probePatch?.consecutive_errors
    const errors =
      typeof reported === 'number' && Number.isFinite(reported) && reported >= 0
        ? reported
        : previous + 1
    const lastError = String(
      candidate.context?.['error'] ?? candidate.probePatch?.last_error ?? 'trigger error',
    )
    const reachedLimit = errors >= this.config.probeMaxConsecutiveErrors
    const updated = this.store.applyStateMutation(record.id, (live) => {
      live.state.probe = {
        ...live.state.probe,
        ...candidate.probePatch,
        last_checked_at: candidate.matchedAt.toISOString(),
        consecutive_errors: errors,
        last_error: lastError,
      }
      if (reachedLimit) live.state.status = 'error'
      return true
    })
    if (updated && reachedLimit) {
      log.warn(`Trigger probe failed ${errors} time(s): [${updated.id}] ${lastError}`)
      this.deliver({
        record: updated,
        reason: 'error',
        matchedAt: candidate.matchedAt,
        context: { ...(candidate.context ?? {}), error: lastError },
      })
    }
    return updated
  }

  private expireRecord(
    record: TriggerRecord,
    matchedAt: Date,
    context?: Record<string, unknown>,
  ): TriggerRecord | null {
    const onExpire = record.policy.on_expire ?? 'silent'
    const updated = this.store.applyStateMutation(record.id, (live) => {
      if (live.state.status !== 'active') return false
      live.state.status = 'expired'
      live.state.deferred_context = null
      return true
    })
    if (updated && onExpire === 'fire') {
      this.deliver({
        record: updated,
        reason: 'expired',
        matchedAt,
        context: {
          ...(context ?? {}),
          ...(record.policy.expires_at ? { expired_at: record.policy.expires_at } : {}),
        },
      })
    }
    return updated
  }

  private scheduleDebounce(candidate: TriggerMatchCandidate, delayMs: number): void {
    const pending = this.debounceTimers.get(candidate.recordId)
    if (pending) clearTimeout(pending)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(candidate.recordId)
      try {
        this.handleCandidateInternal({ ...candidate, matchedAt: new Date() }, true)
      } catch (err) {
        log.warn('Debounced trigger delivery failed:', err)
      }
    }, delayMs)
    timer.unref?.()
    this.debounceTimers.set(candidate.recordId, timer)
  }
}
