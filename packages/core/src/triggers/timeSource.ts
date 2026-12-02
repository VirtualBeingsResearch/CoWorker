import type { TriggerRecord } from '@coworker/contracts'
import type {
  TriggerCandidateSink,
  TriggerMatchCandidate,
  TriggerRecordOf,
  TriggerSource,
} from './types.js'
import type { TriggerStore } from './store.js'

type TimeRecord = TriggerRecordOf<'time'>

/**
 * Ticks absolute and fixed-interval time triggers. It only observes: the
 * engine's policy gate consumes the candidate, advances the schedule, and
 * delivers the wake-up.
 */
export class TimeTriggerSource implements TriggerSource<'time'> {
  readonly kind = 'time' as const
  private records: TimeRecord[] = []

  constructor(
    private readonly store: TriggerStore,
    private readonly sink: TriggerCandidateSink,
  ) {}

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is TimeRecord =>
        record.trigger.kind === 'time' && record.state.status === 'active',
    )
  }

  start(): void {
    // Nothing to acquire: time triggers are evaluated from `tick`.
  }

  stop(): void {
    this.records = []
  }

  tick(now: Date): void {
    const nowMs = now.getTime()
    const due: Array<{ record: TimeRecord; scheduledAt: string }> = []
    for (const record of this.records) {
      // A hit already waiting for its active window must not be re-reported on
      // every tick while its schedule is still in the past.
      if (record.state.deferred_context) continue
      const scheduledAt = record.state.next_fire_at ?? record.trigger.at
      const dueAt = Date.parse(scheduledAt)
      if (Number.isFinite(dueAt) && dueAt <= nowMs) {
        due.push({ record, scheduledAt })
      }
    }
    for (const { record, scheduledAt } of due) {
      // Consumed once: only the first firing after a restore carries the note.
      const restoredLateSeconds = this.store.consumeRestoredLate(record.id)
      const candidate: TriggerMatchCandidate = {
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context: { scheduled_at: scheduledAt },
        ...(restoredLateSeconds !== undefined ? { restoredLateSeconds } : {}),
      }
      this.sink.handleCandidate(candidate)
    }
  }
}
