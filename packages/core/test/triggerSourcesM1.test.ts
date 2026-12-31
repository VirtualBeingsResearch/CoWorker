import { afterEach, describe, expect, it, vi } from 'vitest'
import { tr, withLocale } from '@coworker/i18n'
import { InboxWatcher } from '../src/runtime/inboxWatcher.js'
import { CronTriggerSource } from '../src/triggers/cronSource.js'
import { TriggerEngine } from '../src/triggers/engine.js'
import { IdleTriggerSource } from '../src/triggers/idleSource.js'
import { isSystemTriggerSource } from '../src/triggers/inboxHelpers.js'
import { MessageTriggerSource } from '../src/triggers/messageSource.js'
import { NoReplyTriggerSource } from '../src/triggers/noReplySource.js'
import { TriggerStore } from '../src/triggers/store.js'
import type { TriggerDeliveryPayload } from '../src/triggers/types.js'
import {
  MAX_TRIGGER_REGEX_LENGTH,
  TriggerValidationError,
  validateCronTrigger,
  validateSafeRegex,
} from '../src/triggers/validation.js'
import { createAlarmTools } from '../src/tools/alarmTools.js'
import { createHarness, mountApp } from '../../server/test/helpers/runtimeHarness.js'

function makeEngine(store: TriggerStore): {
  engine: TriggerEngine
  deliveries: TriggerDeliveryPayload[]
} {
  const deliveries: TriggerDeliveryPayload[] = []
  const engine = new TriggerEngine({
    store,
    onDeliver: (payload) => {
      deliveries.push(payload)
    },
  })
  return { engine, deliveries }
}

function iso(value: string | number | Date): string {
  return new Date(value).toISOString()
}

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

afterEach(() => {
  vi.useRealTimers()
})

describe('InboxWatcher observers (M1)', () => {
  it('isolates observer failures, unsubscribes cleanly, and skips intercepted events', () => {
    const inbox = new InboxWatcher()
    const seen: string[] = []
    const unsubscribe = inbox.addObserver(() => {
      throw new Error('observer boom')
    })
    const second = inbox.addObserver((event) => {
      seen.push(event.content)
    })

    expect(() =>
      inbox.push({ participant_id: 'alice', content: 'one', source: 'wecom' }),
    ).not.toThrow()
    expect(seen).toEqual(['one'])

    unsubscribe()
    inbox.push({ participant_id: 'alice', content: 'two', source: 'wecom' })
    expect(seen).toEqual(['one', 'two'])

    second()
    inbox.push({ participant_id: 'alice', content: 'three', source: 'wecom' })
    expect(seen).toEqual(['one', 'two'])

    const claimed: string[] = []
    inbox.addObserver((event) => claimed.push(event.content))
    inbox.addInterceptor(() => true)
    inbox.push({ participant_id: 'alice', content: 'claimed', source: 'wecom' })
    expect(claimed).toEqual([])
  })
})

describe('CronTriggerSource (M1)', () => {
  it('computes a 5-field cron and never fires the same occurrence twice', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const source = new CronTriggerSource(store, engine)
    engine.registerSource(source)

    const record = store.upsert({
      id: 'cron-daily',
      message: 'daily standup',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
    })
    expect(store.get(record.id)?.state.next_fire_at).toBe('2030-01-01T09:00:00.000Z')

    expect(engine.evaluateTick(new Date('2030-01-01T09:00:00.000Z'))).toBe(1)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.reason).toBe('matched')
    expect(deliveries[0]?.context).toEqual({ expression: '0 9 * * *', timezone: 'UTC' })
    expect(store.get(record.id)?.state.next_fire_at).toBe('2030-01-02T09:00:00.000Z')

    // Re-evaluating the same instant must not fire again.
    expect(engine.evaluateTick(new Date('2030-01-01T09:00:00.000Z'))).toBe(0)
    expect(engine.evaluateTick(new Date('2030-01-01T09:00:59.000Z'))).toBe(0)
    expect(deliveries).toHaveLength(1)

    expect(engine.evaluateTick(new Date('2030-01-02T09:00:00.000Z'))).toBe(1)
    expect(store.get(record.id)?.state.fire_count).toBe(2)
  })

  it.each([
    ['Asia/Shanghai', '2030-01-01T01:00:00.000Z'],
    ['UTC', '2030-01-01T09:00:00.000Z'],
    ['America/New_York', '2030-01-01T14:00:00.000Z'],
  ])('evaluates an IANA timezone (%s)', (timezone, expected) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const record = store.upsert({
      message: 'morning',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone },
    })
    expect(store.get(record.id)?.state.next_fire_at).toBe(expected)
  })

  it('skips missed historical ticks on sync and jumps to the next future run', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T12:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const record = store.upsert({
      id: 'cron-restart',
      message: 'daily',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
    })
    store.applyStateMutation(record.id, (live) => {
      live.state.next_fire_at = '2029-12-31T09:00:00.000Z'
      return true
    })

    const { engine, deliveries } = makeEngine(store)
    const source = new CronTriggerSource(store, engine)
    engine.registerSource(source)

    // The missed 2029/2030 ticks are dropped instead of replayed in a burst.
    expect(store.get(record.id)?.state.next_fire_at).toBe('2030-01-02T09:00:00.000Z')
    expect(engine.evaluateTick(new Date('2030-01-01T12:00:00.000Z'))).toBe(0)
    expect(deliveries).toHaveLength(0)
  })

  it('repairs a missing next_fire_at on sync', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T12:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const record = store.upsert({
      id: 'cron-missing',
      message: 'daily',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
    })
    store.applyStateMutation(record.id, (live) => {
      live.state.next_fire_at = null
      return true
    })

    const { engine } = makeEngine(store)
    engine.registerSource(new CronTriggerSource(store, engine))
    expect(store.get(record.id)?.state.next_fire_at).toBe('2030-01-02T09:00:00.000Z')
  })

  it('rejects invalid cron expressions, timezones, and expressions with no future run', () => {
    expect(() => validateCronTrigger({ kind: 'cron', expression: 'not a cron' })).toThrow(
      TriggerValidationError,
    )
    expect(() =>
      validateCronTrigger({
        kind: 'cron',
        expression: '0 9 * * *',
        timezone: 'Mars/Olympus',
      }),
    ).toThrow(TriggerValidationError)
    expect(() =>
      validateCronTrigger({ kind: 'cron', expression: '0 0 30 2 *', timezone: 'UTC' }),
    ).toThrow(tr('tool_result.trigger_validation.cron_no_next_run', { expression: '0 0 30 2 *' }))

    const store = new TriggerStore(':memory:')
    expect(() =>
      store.upsert({
        message: 'bad cron',
        trigger: { kind: 'cron', expression: '* * *' },
      }),
    ).toThrow(tr('tool_result.trigger_validation.cron_invalid', { expression: '* * *', error: '' }))
    expect(store.listRecords({ status: 'all' })).toEqual([])
  })
})

describe('MessageTriggerSource (M1)', () => {
  it('matches the next message from one participant', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new MessageTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    const record = store.upsert({
      id: 'next-alice',
      message: 'next time Alice messages',
      trigger: { kind: 'message', participant_id: 'alice' },
    })

    inbox.push({ participant_id: 'bob', content: 'not me', source: 'wecom' })
    expect(deliveries).toHaveLength(0)
    inbox.push({ participant_id: 'alice', content: 'hello there', source: 'wecom' })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.record.id).toBe(record.id)
    expect(deliveries[0]?.context).toMatchObject({
      participant_id: 'alice',
      source: 'wecom',
      excerpt: 'hello there',
    })
    expect(store.get(record.id)?.state.status).toBe('fired')
  })

  it('scopes by conversation and source', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new MessageTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    store.upsert({
      id: 'scoped',
      message: 'scoped message',
      trigger: {
        kind: 'message',
        participant_id: 'alice',
        conversation_id: 'c1',
        source: 'wecom',
      },
      policy: { max_fires: null },
    })

    inbox.push({ participant_id: 'alice', content: 'x', source: 'telegram', conversation_id: 'c1' })
    inbox.push({ participant_id: 'alice', content: 'x', source: 'wecom', conversation_id: 'c2' })
    expect(deliveries).toHaveLength(0)
    inbox.push({ participant_id: 'alice', content: 'x', source: 'wecom', conversation_id: 'c1' })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.context?.['conversation_id']).toBe('c1')
  })

  it('matches contains case-insensitively by default and case-sensitively on request', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new MessageTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    store.upsert({
      id: 'ci',
      message: 'ci contains',
      trigger: { kind: 'message', participant_id: 'alice', pattern: 'Deploy' },
    })
    store.upsert({
      id: 'cs',
      message: 'cs contains',
      trigger: {
        kind: 'message',
        participant_id: 'alice',
        pattern: 'Deploy',
        case_insensitive: false,
      },
    })

    inbox.push({ participant_id: 'alice', content: 'the DEPLOY is done', source: 'wecom' })
    expect(deliveries.map((delivery) => delivery.record.id)).toEqual(['ci'])

    inbox.push({ participant_id: 'alice', content: 'the Deploy is done', source: 'wecom' })
    expect(deliveries.map((delivery) => delivery.record.id)).toEqual(['ci', 'cs'])
  })

  it('supports safe regex patterns and rejects ReDoS constructs', () => {
    expect(validateSafeRegex('deploy\\s+done').test('the DEPLOY   done now')).toBe(true)
    expect(validateSafeRegex('deploy\\s+done', false).test('the DEPLOY   done now')).toBe(false)
    expect(() => validateSafeRegex('(a+)+$')).toThrow(TriggerValidationError)
    expect(() => validateSafeRegex('(a|aa)+$')).toThrow(TriggerValidationError)
    expect(() => validateSafeRegex('[')).toThrow(
      tr('tool_result.trigger_validation.regex_invalid', { error: '' }),
    )
    expect(() => validateSafeRegex('a'.repeat(MAX_TRIGGER_REGEX_LENGTH + 1))).toThrow(
      TriggerValidationError,
    )

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new MessageTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    store.upsert({
      id: 'regex',
      message: 'regex match',
      trigger: {
        kind: 'message',
        participant_id: 'alice',
        pattern: 'deploy\\s+done',
        match_mode: 'regex',
      },
    })
    inbox.push({ participant_id: 'alice', content: 'DEPLOY   DONE', source: 'wecom' })
    expect(deliveries).toHaveLength(1)

    expect(() =>
      store.upsert({
        message: 'unsafe',
        trigger: {
          kind: 'message',
          participant_id: 'alice',
          pattern: '(a+)+$',
          match_mode: 'regex',
        },
      }),
    ).toThrow(tr('tool_result.trigger_validation.regex_unsafe'))
  })

  it('never self-triggers on system sources', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new MessageTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    store.upsert({
      id: 'no-self',
      message: 'no self trigger',
      trigger: { kind: 'message', participant_id: 'alarm' },
      policy: { max_fires: null },
    })

    for (const systemSource of ['alarm', 'system', 'task_reminder', 'web_async', 'code_job']) {
      expect(isSystemTriggerSource(systemSource)).toBe(true)
      inbox.push({ participant_id: 'alarm', content: 'internal', source: systemSource })
    }
    expect(deliveries).toHaveLength(0)

    inbox.push({ participant_id: 'alarm', content: 'external', source: 'wecom' })
    expect(deliveries).toHaveLength(1)
  })

  it('keeps sprite-routed messages out of the main line observers', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))

    const mainStore = new TriggerStore(':memory:')
    const main = makeEngine(mainStore)
    const mainInbox = new InboxWatcher()
    const mainSource = new MessageTriggerSource(mainInbox, mainStore, main.engine)
    main.engine.registerSource(mainSource)
    mainSource.start()

    const spriteStore = new TriggerStore(':memory:')
    const sprite = makeEngine(spriteStore)
    const spriteInbox = new InboxWatcher()
    const spriteSource = new MessageTriggerSource(spriteInbox, spriteStore, sprite.engine)
    sprite.engine.registerSource(spriteSource)
    spriteSource.start()

    mainStore.upsert({
      id: 'main-alice',
      message: 'main watches alice',
      trigger: { kind: 'message', participant_id: 'alice' },
    })
    spriteStore.upsert({
      id: 'sprite-alice',
      message: 'sprite watches alice',
      trigger: { kind: 'message', participant_id: 'alice' },
    })

    // Stand-in for the sprite inbound router: it claims the message and hands
    // it to the sprite's own inbox.
    mainInbox.addInterceptor((event) => {
      if (event.participant_id !== 'alice') return false
      spriteInbox.push(event)
      return true
    })

    mainInbox.push({ participant_id: 'alice', content: 'hello', source: 'wecom' })
    expect(main.deliveries).toHaveLength(0)
    expect(sprite.deliveries).toHaveLength(1)
    expect(sprite.deliveries[0]?.record.id).toBe('sprite-alice')
  })
})

describe('NoReplyTriggerSource (M1)', () => {
  it('fires at the deadline when no reply arrived', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new NoReplyTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    const record = store.upsert({
      id: 'no-reply',
      message: 'check whether Alice replied',
      trigger: {
        kind: 'no_reply',
        participant_id: 'alice',
        deadline_at: '2030-01-01T00:01:00.000Z',
      },
    })
    expect(store.get(record.id)?.state.next_fire_at).toBe('2030-01-01T00:01:00.000Z')

    expect(engine.evaluateTick(new Date('2030-01-01T00:00:59.000Z'))).toBe(0)
    expect(engine.evaluateTick(new Date('2030-01-01T00:01:00.000Z'))).toBe(1)
    expect(deliveries[0]?.context).toMatchObject({
      participant_id: 'alice',
      deadline_at: '2030-01-01T00:01:00.000Z',
    })
    expect(store.get(record.id)?.state.status).toBe('fired')

    // The one-shot deadline is consumed.
    expect(engine.evaluateTick(new Date('2030-01-01T00:02:00.000Z'))).toBe(0)
  })

  it('disarms silently when the target replies before the deadline', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new NoReplyTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    const record = store.upsert({
      id: 'replied',
      message: 'waiting',
      trigger: {
        kind: 'no_reply',
        participant_id: 'alice',
        deadline_at: '2030-01-01T00:10:00.000Z',
      },
    })

    inbox.push({ participant_id: 'alice', content: 'on my way', source: 'wecom' })
    expect(store.get(record.id)?.state.status).toBe('disarmed')
    expect(deliveries).toHaveLength(0)

    expect(engine.evaluateTick(new Date('2030-01-01T00:10:00.000Z'))).toBe(0)
    expect(deliveries).toHaveLength(0)
  })

  it('respects conversation scoping when disarming', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new NoReplyTriggerSource(inbox, store, engine)
    engine.registerSource(source)
    source.start()

    const record = store.upsert({
      id: 'scoped-reply',
      message: 'waiting in c1',
      trigger: {
        kind: 'no_reply',
        participant_id: 'alice',
        conversation_id: 'c1',
        deadline_at: '2030-01-01T00:10:00.000Z',
      },
    })

    inbox.push({
      participant_id: 'alice',
      content: 'different conversation',
      source: 'wecom',
      conversation_id: 'c2',
    })
    expect(store.get(record.id)?.state.status).toBe('active')

    inbox.push({
      participant_id: 'alice',
      content: 'the right one',
      source: 'wecom',
      conversation_id: 'c1',
    })
    expect(store.get(record.id)?.state.status).toBe('disarmed')
    expect(deliveries).toHaveLength(0)
  })

  it('fires a deadline that elapsed while the runtime was down', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    store.upsert({
      id: 'downtime',
      message: 'late',
      trigger: {
        kind: 'no_reply',
        participant_id: 'alice',
        deadline_at: '2030-01-01T00:01:00.000Z',
      },
    })

    vi.setSystemTime(new Date('2030-01-01T00:05:00.000Z'))
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    engine.registerSource(new NoReplyTriggerSource(inbox, store, engine))
    expect(engine.evaluateTick(new Date('2030-01-01T00:05:00.000Z'))).toBe(1)
    expect(deliveries[0]?.record.id).toBe('downtime')
  })

  it('rejects a past or invalid deadline and a missing participant', () => {
    const store = new TriggerStore(':memory:')
    expect(() =>
      store.upsert({
        message: 'past',
        trigger: {
          kind: 'no_reply',
          participant_id: 'alice',
          deadline_at: '2000-01-01T00:00:00.000Z',
        },
      }),
    ).toThrow(
      tr('tool_result.trigger_validation.no_reply_deadline_past', {
        deadline: '2000-01-01T00:00:00.000Z',
      }),
    )
    expect(() =>
      store.upsert({
        message: 'bad',
        trigger: { kind: 'no_reply', participant_id: 'alice', deadline_at: 'not a date' },
      }),
    ).toThrow(
      tr('tool_result.trigger_validation.no_reply_deadline_invalid', { deadline: 'not a date' }),
    )
    expect(() =>
      store.upsert({
        message: 'no participant',
        trigger: { kind: 'no_reply', participant_id: '  ', deadline_at: iso(Date.now() + 60_000) },
      }),
    ).toThrow(tr('tool_result.trigger_validation.no_reply_participant_required'))
  })
})

describe('IdleTriggerSource (M1)', () => {
  it('fires after a global silence window and ignores system messages', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new IdleTriggerSource(inbox, engine)
    engine.registerSource(source)
    source.start()

    store.upsert({
      id: 'global-idle',
      message: 'idle globally',
      trigger: { kind: 'idle', idle_seconds: 60, scope: 'global' },
      policy: { max_fires: null },
    })

    expect(engine.evaluateTick(new Date('2030-01-01T00:00:59.000Z'))).toBe(0)
    inbox.push({ participant_id: 'alarm', content: 'reminder', source: 'alarm' })
    inbox.push({ participant_id: 'system', content: 'notice', source: 'system' })
    expect(engine.evaluateTick(new Date('2030-01-01T00:01:00.000Z'))).toBe(1)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.context).toMatchObject({ scope: 'global', idle_seconds: 60 })

    // A repeating idle trigger waits a full new window after firing.
    expect(engine.evaluateTick(new Date('2030-01-01T00:01:59.000Z'))).toBe(0)
    expect(engine.evaluateTick(new Date('2030-01-01T00:02:00.000Z'))).toBe(1)
    expect(deliveries).toHaveLength(2)
  })

  it('resets the silence timer on matching activity', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new IdleTriggerSource(inbox, engine)
    engine.registerSource(source)
    source.start()

    store.upsert({
      id: 'activity-idle',
      message: 'idle after activity',
      trigger: { kind: 'idle', idle_seconds: 60, scope: 'global' },
      policy: { max_fires: null },
    })

    inbox.push({
      participant_id: 'alice',
      content: 'hello',
      source: 'wecom',
      timestamp: '2030-01-01T00:00:30.000Z',
    })
    expect(engine.evaluateTick(new Date('2030-01-01T00:01:00.000Z'))).toBe(0)
    expect(engine.evaluateTick(new Date('2030-01-01T00:01:30.000Z'))).toBe(1)
    expect(deliveries).toHaveLength(1)
  })

  it('scopes activity to one participant', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new IdleTriggerSource(inbox, engine)
    engine.registerSource(source)
    source.start()

    store.upsert({
      id: 'participant-idle',
      message: 'idle waiting for alice',
      trigger: {
        kind: 'idle',
        idle_seconds: 60,
        scope: 'participant',
        participant_id: 'alice',
      },
      policy: { max_fires: null },
    })

    // Bob's message does not reset Alice's silence baseline.
    inbox.push({ participant_id: 'bob', content: 'hi', source: 'wecom' })
    expect(engine.evaluateTick(new Date('2030-01-01T00:01:00.000Z'))).toBe(1)

    inbox.push({
      participant_id: 'alice',
      content: 'here',
      source: 'wecom',
      timestamp: '2030-01-01T00:01:10.000Z',
    })
    expect(engine.evaluateTick(new Date('2030-01-01T00:01:59.000Z'))).toBe(0)
    expect(engine.evaluateTick(new Date('2030-01-01T00:02:10.000Z'))).toBe(1)
    expect(deliveries).toHaveLength(2)
  })

  it('starts a fresh baseline on restart instead of firing immediately', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    store.upsert({
      id: 'restart-idle',
      message: 'restart idle',
      trigger: { kind: 'idle', idle_seconds: 60, scope: 'global' },
      policy: { max_fires: null },
    })

    vi.setSystemTime(new Date('2030-01-01T00:05:00.000Z'))
    const { engine, deliveries } = makeEngine(store)
    const inbox = new InboxWatcher()
    const source = new IdleTriggerSource(inbox, engine)
    engine.registerSource(source)
    source.start()

    expect(engine.evaluateTick(new Date('2030-01-01T00:05:59.000Z'))).toBe(0)
    expect(engine.evaluateTick(new Date('2030-01-01T00:06:00.000Z'))).toBe(1)
    expect(deliveries).toHaveLength(1)
  })
})

describe('set_alarm M1 trigger kinds and localized validation', () => {
  const supportedKinds = ['time', 'cron', 'message', 'no_reply', 'idle'] as const

  it.each(['en', 'zh-CN'] as const)('creates all M1 kinds in %s', async (locale) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const [setAlarm] = createAlarmTools(store, { supportedKinds })

    await withLocale(locale, async () => {
      const cron = text(
        await setAlarm!.execute(
          {
            message: 'weekday standup',
            trigger: {
              kind: 'cron',
              expression: '0 9 * * 1-5',
              timezone: 'Asia/Shanghai',
            },
            alarm_id: 'cron-1',
          },
          {},
        ),
      )
      expect(cron).toBe(
        tr('tool_result.alarm.set_trigger', {
          id: 'cron-1',
          kind: 'cron',
          condition: 'cron=0 9 * * 1-5 tz=Asia/Shanghai',
        }),
      )
      expect(store.get('cron-1')?.state.next_fire_at).toBe('2030-01-01T01:00:00.000Z')

      const message = text(
        await setAlarm!.execute(
          {
            message: 'next time Alice messages',
            trigger: { kind: 'message', participant_id: 'alice' },
            alarm_id: 'message-1',
          },
          {},
        ),
      )
      expect(message).toBe(
        tr('tool_result.alarm.set_trigger', {
          id: 'message-1',
          kind: 'message',
          condition: 'participant=alice',
        }),
      )

      const deadline = '2030-01-01T01:00:00.000Z'
      const noReply = text(
        await setAlarm!.execute(
          {
            message: 'wait for Alice',
            trigger: { kind: 'no_reply', participant_id: 'alice', deadline_at: deadline },
            alarm_id: 'no-reply-1',
          },
          {},
        ),
      )
      expect(noReply).toBe(
        tr('tool_result.alarm.set_trigger', {
          id: 'no-reply-1',
          kind: 'no_reply',
          condition: `participant=alice deadline=${deadline}`,
        }),
      )
      expect(store.get('no-reply-1')?.state.next_fire_at).toBe(deadline)

      const idle = text(
        await setAlarm!.execute(
          {
            message: 'idle watch',
            trigger: {
              kind: 'idle',
              idle_seconds: 300,
              scope: 'participant',
              participant_id: 'alice',
            },
            alarm_id: 'idle-1',
          },
          {},
        ),
      )
      expect(idle).toBe(
        tr('tool_result.alarm.set_trigger', {
          id: 'idle-1',
          kind: 'idle',
          condition: 'idle=300s scope=participant participant=alice',
        }),
      )
    })
  })

  it.each(['en', 'zh-CN'] as const)('reports localized validation errors in %s', async (locale) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const [setAlarm] = createAlarmTools(store, { supportedKinds })

    await withLocale(locale, async () => {
      await expect(
        setAlarm!.execute(
          { message: 'bad', trigger: { kind: 'cron', expression: 'not a cron' } },
          {},
        ),
      ).rejects.toThrow(
        tr('tool_result.trigger_validation.cron_invalid', {
          expression: 'not a cron',
          error: '',
        }),
      )

      await expect(
        setAlarm!.execute(
          {
            message: 'bad tz',
            trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Mars/Olympus' },
          },
          {},
        ),
      ).rejects.toThrow(
        tr('tool_result.trigger_validation.cron_timezone_invalid', {
          timezone: 'Mars/Olympus',
          error: '',
        }),
      )

      await expect(
        setAlarm!.execute(
          {
            message: 'unsafe',
            trigger: {
              kind: 'message',
              participant_id: 'alice',
              pattern: '(a+)+$',
              match_mode: 'regex',
            },
          },
          {},
        ),
      ).rejects.toThrow(tr('tool_result.trigger_validation.regex_unsafe'))

      await expect(
        setAlarm!.execute(
          {
            message: 'past deadline',
            trigger: {
              kind: 'no_reply',
              participant_id: 'alice',
              deadline_at: '2000-01-01T00:00:00.000Z',
            },
          },
          {},
        ),
      ).rejects.toThrow(
        tr('tool_result.trigger_validation.no_reply_deadline_past', {
          deadline: '2000-01-01T00:00:00.000Z',
        }),
      )

      await expect(
        setAlarm!.execute(
          {
            message: 'no participant',
            trigger: { kind: 'idle', idle_seconds: 60, scope: 'participant' },
          },
          {},
        ),
      ).rejects.toThrow(tr('tool_result.trigger_validation.idle_participant_required'))

      await expect(
        setAlarm!.execute({ message: 'empty filter', trigger: { kind: 'message' } }, {}),
      ).rejects.toThrow(tr('tool_result.trigger_validation.message_filter_required'))
    })
    expect(store.listRecords({ status: 'all' })).toEqual([])
  })
})

describe('Admin API M1 trigger kinds (POST /api/admin/alarms)', () => {
  async function bootAdmin(): Promise<{
    harness: Awaited<ReturnType<typeof createHarness>>
    app: ReturnType<typeof mountApp>
    close: () => Promise<void>
  }> {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const alarms = new TriggerStore(':memory:')
    const app = mountApp(harness, { alarms })
    return { harness, app, close: () => harness.close() }
  }

  const post = (app: ReturnType<typeof mountApp>, body: unknown) =>
    app.request('/api/admin/alarms', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify(body),
    })

  it.each(['en', 'zh-CN'] as const)('creates all M1 kinds in %s', async (locale) => {
    const { app, close } = await bootAdmin()
    try {
      await withLocale(locale, async () => {
        const deadline = new Date(Date.now() + 3_600_000).toISOString()
        const cases: Array<{ id: string; trigger: Record<string, unknown>; kind: string }> = [
          {
            id: 'admin-cron',
            trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
            kind: 'cron',
          },
          {
            id: 'admin-message',
            trigger: { kind: 'message', participant_id: 'alice' },
            kind: 'message',
          },
          {
            id: 'admin-no-reply',
            trigger: { kind: 'no_reply', participant_id: 'alice', deadline_at: deadline },
            kind: 'no_reply',
          },
          {
            id: 'admin-idle',
            trigger: { kind: 'idle', idle_seconds: 120, scope: 'global' },
            kind: 'idle',
          },
        ]
        for (const entry of cases) {
          const response = await post(app, {
            message: `admin ${entry.kind}`,
            trigger: entry.trigger,
            alarm_id: entry.id,
          })
          expect(response.status, entry.kind).toBe(200)
          const body = (await response.json()) as {
            id: string
            alarm: {
              trigger: { kind: string }
              state: { status: string; next_fire_at: string | null }
            }
          }
          expect(body.id).toBe(entry.id)
          expect(body.alarm.trigger.kind).toBe(entry.kind)
          expect(body.alarm.state.status).toBe('active')
          if (entry.kind === 'cron') {
            expect(Date.parse(body.alarm.state.next_fire_at ?? '')).toBeGreaterThan(Date.now())
          }
          if (entry.kind === 'no_reply') {
            expect(body.alarm.state.next_fire_at).toBe(deadline)
          }
        }
      })
    } finally {
      await close()
    }
  })

  it.each(['en', 'zh-CN'] as const)('returns localized 422 errors in %s', async (locale) => {
    const { app, close } = await bootAdmin()
    try {
      await withLocale(locale, async () => {
        const invalidCron = await post(app, {
          message: 'bad cron',
          trigger: { kind: 'cron', expression: 'not a cron' },
        })
        expect(invalidCron.status).toBe(422)
        const invalidCronBody = (await invalidCron.json()) as { detail: string }
        expect(invalidCronBody.detail).toContain(
          tr('tool_result.trigger_validation.cron_invalid', {
            expression: 'not a cron',
            error: '',
          }),
        )

        const badTimezone = await post(app, {
          message: 'bad timezone',
          trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Mars/Olympus' },
        })
        expect(badTimezone.status).toBe(422)
        expect(((await badTimezone.json()) as { detail: string }).detail).toContain(
          tr('tool_result.trigger_validation.cron_timezone_invalid', {
            timezone: 'Mars/Olympus',
            error: '',
          }),
        )

        const unsafe = await post(app, {
          message: 'unsafe regex',
          trigger: {
            kind: 'message',
            participant_id: 'alice',
            pattern: '(a+)+$',
            match_mode: 'regex',
          },
        })
        expect(unsafe.status).toBe(422)
        expect(((await unsafe.json()) as { detail: string }).detail).toBe(
          tr('tool_result.trigger_validation.regex_unsafe'),
        )

        const badIdle = await post(app, {
          message: 'idle without participant',
          trigger: { kind: 'idle', idle_seconds: 60, scope: 'participant' },
        })
        expect(badIdle.status).toBe(422)
        expect(((await badIdle.json()) as { detail: string }).detail).toBe(
          tr('tool_result.trigger_validation.idle_participant_required'),
        )

        const past = await post(app, {
          message: 'past deadline',
          trigger: {
            kind: 'no_reply',
            participant_id: 'alice',
            deadline_at: '2000-01-01T00:00:00.000Z',
          },
        })
        expect(past.status).toBe(422)
        expect(((await past.json()) as { detail: string }).detail).toBe(
          tr('tool_result.trigger_validation.no_reply_deadline_past', {
            deadline: '2000-01-01T00:00:00.000Z',
          }),
        )
      })
    } finally {
      await close()
    }
  })
})
