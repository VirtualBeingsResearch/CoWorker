import type { TriggerRecord } from '@coworker/contracts'
import { Cron } from 'croner'
import { getLogger } from '../logger.js'
import type { TriggerStore } from './store.js'
import type {
  TriggerCandidateSink,
  TriggerMatchCandidate,
  TriggerRecordOf,
  TriggerSource,
} from './types.js'
import { nextCronRunAfter } from './validation.js'

const log = getLogger('core.triggers.cron')

type CronRecord = TriggerRecordOf<'cron'>

interface CompiledCron {
  key: string
  cron: Cron
}

/**
 * Evaluates calendar (`cron`) triggers with `croner`.
 *
 * It only reports due occurrences. On every sync it also repairs schedules
 * that were missed while the process was down: instead of replaying historical
 * ticks, the next occurrence strictly after `now` is persisted. The engine
 * still owns policy, status, and delivery.
 */
export class CronTriggerSource implements TriggerSource<'cron'> {
  readonly kind = 'cron' as const

  private records: CronRecord[] = []
  private readonly compiled = new Map<string, CompiledCron>()
  /** Expressions with no future occurrence; retried only when the spec changes. */
  private readonly exhausted = new Set<string>()
  /** Prevents a store write during sync from recursively adjusting again. */
  private adjusting = false

  constructor(
    private readonly store: TriggerStore,
    private readonly sink: TriggerCandidateSink,
  ) {}

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is CronRecord =>
        record.trigger.kind === 'cron' && record.state.status === 'active',
    )
    this.refreshCompiled()
    if (this.adjusting) return
    this.adjusting = true
    try {
      const now = new Date()
      for (const record of [...this.records]) {
        if (this.exhausted.has(record.id)) continue
        const scheduled = record.state.next_fire_at
        const dueMs = scheduled ? Date.parse(scheduled) : Number.NaN
        if (Number.isFinite(dueMs) && dueMs > now.getTime()) continue
        const cron = this.cronFor(record)
        if (!cron) continue
        const next = nextCronRunAfter(cron, now)
        if (!next) {
          this.exhausted.add(record.id)
          continue
        }
        const nextIso = next.toISOString()
        this.store.applyStateMutation(record.id, (live) => {
          if (live.trigger.kind !== 'cron' || live.state.status !== 'active') return false
          if (live.state.next_fire_at === nextIso) return false
          live.state.next_fire_at = nextIso
          return true
        })
      }
    } finally {
      this.adjusting = false
    }
  }

  start(): void {
    // Cron occurrences are evaluated from `tick`.
  }

  stop(): void {
    // Nothing to release; the engine no longer calls `tick`.
  }

  tick(now: Date): void {
    const nowMs = now.getTime()
    const due: CronRecord[] = []
    for (const record of [...this.records]) {
      if (this.exhausted.has(record.id)) continue
      const dueMs = Date.parse(record.state.next_fire_at ?? '')
      if (Number.isFinite(dueMs) && dueMs <= nowMs) due.push(record)
    }

    for (const record of due) {
      const cron = this.cronFor(record)
      if (!cron) continue
      // Advance before reporting so a re-entrant sync can never see the same
      // occurrence as due, and so the same minute cannot fire twice.
      const next = nextCronRunAfter(cron, now)
      this.store.applyStateMutation(record.id, (live) => {
        if (live.trigger.kind !== 'cron' || live.state.status !== 'active') return false
        const nextIso = next ? next.toISOString() : null
        if (live.state.next_fire_at === nextIso) return false
        live.state.next_fire_at = nextIso
        return true
      })
      if (!next) this.exhausted.add(record.id)

      const candidate: TriggerMatchCandidate = {
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context: {
          expression: record.trigger.expression,
          timezone: record.trigger.timezone,
        },
      }
      this.sink.handleCandidate(candidate)
    }
  }

  private refreshCompiled(): void {
    const seen = new Set<string>()
    for (const record of this.records) {
      seen.add(record.id)
      const key = `${record.trigger.expression}\u0000${record.trigger.timezone ?? ''}`
      if (this.compiled.get(record.id)?.key === key) continue
      try {
        this.compiled.set(record.id, {
          key,
          cron: new Cron(record.trigger.expression, {
            ...(record.trigger.timezone ? { timezone: record.trigger.timezone } : {}),
            paused: true,
          }),
        })
        this.exhausted.delete(record.id)
      } catch (err) {
        this.compiled.delete(record.id)
        log.warn(`Invalid persisted cron trigger ${record.id}:`, err)
      }
    }
    for (const id of [...this.compiled.keys()]) {
      if (!seen.has(id)) {
        this.compiled.delete(id)
        this.exhausted.delete(id)
      }
    }
  }

  private cronFor(record: CronRecord): Cron | null {
    const compiled = this.compiled.get(record.id)
    if (compiled) return compiled.cron
    // A record that appeared without a sync (defensive): compile it once.
    try {
      const cron = new Cron(record.trigger.expression, {
        ...(record.trigger.timezone ? { timezone: record.trigger.timezone } : {}),
        paused: true,
      })
      this.compiled.set(record.id, {
        key: `${record.trigger.expression}\u0000${record.trigger.timezone ?? ''}`,
        cron,
      })
      return cron
    } catch (err) {
      log.warn(`Invalid persisted cron trigger ${record.id}:`, err)
      return null
    }
  }
}
