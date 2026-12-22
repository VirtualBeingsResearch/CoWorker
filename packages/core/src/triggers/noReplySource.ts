import type { TriggerRecord } from '@coworker/contracts'
import type { IncomingEvent } from '../context/incomingContent.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { isSystemTriggerSource } from './inboxHelpers.js'
import type { TriggerStore } from './store.js'
import type {
  TriggerCandidateSink,
  TriggerMatchCandidate,
  TriggerRecordOf,
  TriggerSource,
} from './types.js'

type NoReplyRecord = TriggerRecordOf<'no_reply'>

/**
 * `no_reply` triggers wait for a participant's deadline, and disarm as soon as
 * that participant replies first. The engine turns the `disarmed` candidate
 * into a silent state transition; no wake-up is delivered.
 */
export class NoReplyTriggerSource implements TriggerSource<'no_reply'> {
  readonly kind = 'no_reply' as const

  private records: NoReplyRecord[] = []
  private unsubscribe: (() => void) | null = null

  constructor(
    private readonly inbox: InboxWatcher,
    private readonly store: TriggerStore,
    private readonly sink: TriggerCandidateSink,
  ) {}

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is NoReplyRecord =>
        record.trigger.kind === 'no_reply' && record.state.status === 'active',
    )
  }

  start(): void {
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
    for (const record of [...this.records]) {
      if (record.trigger.participant_id !== event.participant_id) continue
      if (
        record.trigger.conversation_id &&
        record.trigger.conversation_id !== event.conversation_id
      ) {
        continue
      }
      const candidate: TriggerMatchCandidate = {
        recordId: record.id,
        reason: 'disarmed',
        matchedAt: new Date(),
        context: {
          participant_id: event.participant_id,
          conversation_id: event.conversation_id ?? undefined,
        },
      }
      this.sink.handleCandidate(candidate)
    }
  }

  tick(now: Date): void {
    const nowMs = now.getTime()
    const due: NoReplyRecord[] = []
    for (const record of [...this.records]) {
      // `next_fire_at` is the normalized deadline; null means this one-shot
      // deadline was already reported.
      if (record.state.next_fire_at === null) continue
      const deadlineMs = Date.parse(record.trigger.deadline_at)
      if (Number.isFinite(deadlineMs) && deadlineMs <= nowMs) due.push(record)
    }

    for (const record of due) {
      // Consume the deadline before reporting so a re-entrant sync cannot
      // report it a second time.
      this.store.applyStateMutation(record.id, (live) => {
        if (live.trigger.kind !== 'no_reply' || live.state.status !== 'active') return false
        if (live.state.next_fire_at === null) return false
        live.state.next_fire_at = null
        return true
      })
      const candidate: TriggerMatchCandidate = {
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context: {
          participant_id: record.trigger.participant_id,
          conversation_id: record.trigger.conversation_id,
          deadline_at: record.trigger.deadline_at,
        },
      }
      this.sink.handleCandidate(candidate)
    }
  }
}
