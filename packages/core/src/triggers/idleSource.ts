import type { TriggerRecord } from '@coworker/contracts'
import type { IncomingEvent } from '../context/incomingContent.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { isSystemTriggerSource } from './inboxHelpers.js'
import type {
  TriggerCandidateSink,
  TriggerMatchCandidate,
  TriggerRecordOf,
  TriggerSource,
} from './types.js'

type IdleRecord = TriggerRecordOf<'idle'>

function parseTimestamp(value: string | undefined): number {
  if (!value) return Number.NaN
  return Date.parse(value)
}

/**
 * Fires `idle` triggers after a window without external inbound messages.
 *
 * The effective baseline is the latest of: the trigger's creation, the latest
 * matching-scope activity, its last firing, and the source start time. The
 * start-time term is what keeps a restarted runtime from firing immediately;
 * the last-firing term makes a repeating idle trigger wait a full new window.
 */
export class IdleTriggerSource implements TriggerSource<'idle'> {
  readonly kind = 'idle' as const

  private records: IdleRecord[] = []
  private unsubscribe: (() => void) | null = null
  private startedAtMs: number | null = null
  private lastGlobalActivityMs = 0
  private readonly lastParticipantActivityMs = new Map<string, number>()

  constructor(
    private readonly inbox: InboxWatcher,
    private readonly sink: TriggerCandidateSink,
  ) {}

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is IdleRecord =>
        record.trigger.kind === 'idle' && record.state.status === 'active',
    )
  }

  start(): void {
    this.startedAtMs = Date.now()
    this.lastGlobalActivityMs = this.startedAtMs
    this.lastParticipantActivityMs.clear()
    if (this.unsubscribe) return
    this.unsubscribe = this.inbox.addObserver((event) => {
      this.handleEvent(event)
    })
  }

  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  private handleEvent(event: IncomingEvent): void {
    if (isSystemTriggerSource(event.source)) return
    const parsed = parseTimestamp(event.timestamp)
    const at = Number.isFinite(parsed) ? parsed : Date.now()
    if (at > this.lastGlobalActivityMs) this.lastGlobalActivityMs = at
    if (event.participant_id) {
      const previous = this.lastParticipantActivityMs.get(event.participant_id) ?? 0
      if (at > previous) this.lastParticipantActivityMs.set(event.participant_id, at)
    }
  }

  tick(now: Date): void {
    const nowMs = now.getTime()
    // A source that was never started still honors the creation baseline; a
    // real runtime always calls `start()` first and gets the restart baseline.
    const startMs = this.startedAtMs ?? 0
    const due: IdleRecord[] = []

    for (const record of [...this.records]) {
      const trigger = record.trigger
      const createdAtMs = parseTimestamp(record.created_at)
      const lastFiredMs = parseTimestamp(record.state.last_fired_at ?? undefined)
      const scopeActivityMs =
        trigger.scope === 'participant'
          ? (this.lastParticipantActivityMs.get(trigger.participant_id ?? '') ?? 0)
          : this.lastGlobalActivityMs
      const baseline = Math.max(
        Number.isFinite(createdAtMs) ? createdAtMs : 0,
        Number.isFinite(scopeActivityMs) ? scopeActivityMs : 0,
        Number.isFinite(lastFiredMs) ? lastFiredMs : 0,
        startMs,
      )
      if (nowMs - baseline >= trigger.idle_seconds * 1000) due.push(record)
    }

    for (const record of due) {
      const candidate: TriggerMatchCandidate = {
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context: {
          scope: record.trigger.scope,
          participant_id: record.trigger.participant_id,
          idle_seconds: record.trigger.idle_seconds,
        },
      }
      this.sink.handleCandidate(candidate)
    }
  }
}
