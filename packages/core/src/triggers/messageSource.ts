import type { TriggerRecord } from '@coworker/contracts'
import type { IncomingEvent } from '../context/incomingContent.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { getLogger } from '../logger.js'
import { isSystemTriggerSource } from './inboxHelpers.js'
import type { TriggerStore } from './store.js'
import type {
  TriggerCandidateSink,
  TriggerMatchCandidate,
  TriggerRecordOf,
  TriggerSource,
} from './types.js'
import { validateSafeRegex } from './validation.js'

const log = getLogger('core.triggers.message')

type MessageRecord = TriggerRecordOf<'message'>

interface CompiledPattern {
  key: string
  regex: RegExp
}

/**
 * Watches inbound messages for `message` triggers. It subscribes to the
 * read-only inbox observer, so it never consumes or delays delivery, and an
 * event claimed by another interceptor (for example a sprite transfer) is
 * never observed here.
 */
export class MessageTriggerSource implements TriggerSource<'message'> {
  readonly kind = 'message' as const

  private records: MessageRecord[] = []
  private readonly patterns = new Map<string, CompiledPattern | null>()
  private unsubscribe: (() => void) | null = null

  constructor(
    private readonly inbox: InboxWatcher,
    private readonly store: TriggerStore,
    private readonly sink: TriggerCandidateSink,
  ) {}

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is MessageRecord =>
        record.trigger.kind === 'message' && record.state.status === 'active',
    )
    this.refreshPatterns()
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
    // Never react to Coworker's own reminders and background notices.
    if (isSystemTriggerSource(event.source)) return
    const content = event.content ?? ''
    for (const record of [...this.records]) {
      if (!this.matches(record, event, content)) continue
      const candidate: TriggerMatchCandidate = {
        recordId: record.id,
        reason: 'matched',
        matchedAt: new Date(),
        context: {
          participant_id: event.participant_id,
          conversation_id: event.conversation_id ?? undefined,
          source: event.source,
          excerpt: event.content,
        },
      }
      this.sink.handleCandidate(candidate)
    }
  }

  private matches(record: MessageRecord, event: IncomingEvent, content: string): boolean {
    const trigger = record.trigger
    if (trigger.participant_id && trigger.participant_id !== event.participant_id) return false
    if (trigger.conversation_id && trigger.conversation_id !== event.conversation_id) return false
    if (trigger.source && trigger.source !== event.source) return false
    if (!trigger.pattern) return true

    if (trigger.match_mode === 'regex') {
      const compiled = this.patterns.get(record.id)
      return compiled ? compiled.regex.test(content) : false
    }
    if (trigger.case_insensitive === false) return content.includes(trigger.pattern)
    return content.toLowerCase().includes(trigger.pattern.toLowerCase())
  }

  private refreshPatterns(): void {
    const seen = new Set<string>()
    for (const record of this.records) {
      const trigger = record.trigger
      if (!trigger.pattern || trigger.match_mode !== 'regex') continue
      seen.add(record.id)
      const caseInsensitive = trigger.case_insensitive !== false
      const key = `${caseInsensitive ? 'i' : ''}\u0000${trigger.pattern}`
      if (this.patterns.get(record.id)?.key === key) continue
      try {
        this.patterns.set(record.id, {
          key,
          regex: validateSafeRegex(trigger.pattern, caseInsensitive),
        })
      } catch (err) {
        // A persisted unsafe pattern is inert instead of crashing inbound flow.
        this.patterns.set(record.id, null)
        log.warn(`Ignoring unsafe message trigger pattern ${record.id}:`, err)
      }
    }
    for (const id of [...this.patterns.keys()]) {
      if (!seen.has(id)) this.patterns.delete(id)
    }
  }
}
