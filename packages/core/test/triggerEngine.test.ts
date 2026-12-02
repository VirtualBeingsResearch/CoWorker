import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  TriggerKindSchema,
  TriggerSpecSchema,
  type ActiveWindow,
  type TriggerRecord,
} from '@coworker/contracts'
import { tr, withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TriggerEngine } from '../src/triggers/engine.js'
import { isWithinActiveWindow } from '../src/triggers/policy.js'
import { TriggerLimitError, TriggerStore } from '../src/triggers/store.js'
import { TimeTriggerSource } from '../src/triggers/timeSource.js'
import { loadTriggerRuntimeConfig } from '../src/triggers/types.js'
import type { TriggerDeliveryPayload } from '../src/triggers/types.js'

function makeEngine(
  store: TriggerStore,
  onDeliver?: (payload: TriggerDeliveryPayload) => void,
): { engine: TriggerEngine; deliveries: TriggerDeliveryPayload[] } {
  const deliveries: TriggerDeliveryPayload[] = []
  const engine = new TriggerEngine({
    store,
    onDeliver: (payload) => {
      deliveries.push(payload)
      onDeliver?.(payload)
    },
  })
  engine.registerSource(new TimeTriggerSource(store, engine))
  return { engine, deliveries }
}

function iso(value: string | number | Date): string {
  return new Date(value).toISOString()
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-trigger-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('TriggerStore v1 -> v2 migration (M0)', () => {
  it('loads a bare v1 alarms array and persists the v2 wrapper transparently', () => {
    const dir = makeTempDir()
    const file = path.join(dir, 'alarms.json')
    const overdue = new Date(Date.now() - 60_000).toISOString()
    const future = new Date(Date.now() + 3_600_000).toISOString()
    writeFileSync(
      file,
      JSON.stringify([
        { alarm_id: 'legacy', next_trigger_at: overdue, message: 'old alarm' },
        {
          alarm_id: 'later',
          next_trigger_at: future,
          message: 'repeating',
          repeat_seconds: 300,
        },
      ]),
      'utf8',
    )

    const store = new TriggerStore(file)
    expect(store.listRecords({ status: 'all' }).map((record) => record.id)).toEqual([
      'legacy',
      'later',
    ])
    const legacy = store.get('legacy')!
    expect(legacy.trigger).toMatchObject({ kind: 'time', at: overdue })
    expect(legacy.policy.max_fires).toBe(1)
    expect(legacy.state.next_fire_at).toBe(overdue)
    expect(legacy.trigger_at).toBe(overdue)
    expect(legacy.repeat_seconds).toBeNull()

    const repeating = store.get('later')!
    expect(repeating.policy.max_fires).toBeNull()
    expect(repeating.repeat_seconds).toBe(300)

    // Any mutation rewrites the file as v2 while keeping live records.
    store.pause('later')
    const saved = JSON.parse(readFileSync(file, 'utf8')) as {
      schema_version: number
      triggers: TriggerRecord[]
    }
    expect(saved.schema_version).toBe(2)
    expect(saved.triggers.map((record) => record.id).sort()).toEqual(['later', 'legacy'])
    expect(saved.triggers.find((record) => record.id === 'later')?.state.status).toBe('paused')

    // The v2 file loads back without losing the paused state or the schedule.
    const reloaded = new TriggerStore(file)
    expect(reloaded.get('later')?.state.status).toBe('paused')
    expect(reloaded.get('legacy')?.state.status).toBe('active')
    expect(reloaded.get('legacy')?.state.next_fire_at).toBe(overdue)
  })
})

describe('TriggerEngine policy gate (M0)', () => {
  it('stops a repeating time trigger at max_fires while preserving its cadence', () => {
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const t0 = new Date('2030-01-01T00:00:00.000Z')
    const record = store.upsert({
      message: 'repeat twice',
      trigger: { kind: 'time', at: t0.toISOString(), repeat_seconds: 60 },
      policy: { max_fires: 2 },
    })

    expect(engine.evaluateTick(t0)).toBe(1)
    expect(store.get(record.id)?.state.fire_count).toBe(1)
    expect(store.get(record.id)?.state.next_fire_at).toBe(iso(t0.getTime() + 60_000))

    expect(engine.evaluateTick(new Date(t0.getTime() + 60_000))).toBe(1)
    expect(store.get(record.id)?.state.status).toBe('fired')
    expect(store.get(record.id)?.state.fire_count).toBe(2)

    expect(engine.evaluateTick(new Date(t0.getTime() + 120_000))).toBe(0)
    expect(deliveries).toHaveLength(2)
    expect(deliveries.every((delivery) => delivery.reason === 'matched')).toBe(true)
  })

  it('expires silently or fires one timeout event according to on_expire', () => {
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const t0 = new Date('2030-01-01T00:00:00.000Z')
    const expiresAt = new Date(t0.getTime() + 3_600_000)
    const later = new Date(t0.getTime() + 7_200_000)

    const silent = store.upsert({
      id: 'silent',
      message: 'silent ttl',
      trigger: { kind: 'time', at: later.toISOString() },
      policy: { expires_at: expiresAt.toISOString(), on_expire: 'silent' },
    })
    expect(engine.evaluateTick(expiresAt)).toBe(0)
    expect(store.get(silent.id)?.state.status).toBe('expired')
    expect(store.get(silent.id)?.fired).toBe(false)

    const fired = store.upsert({
      id: 'fired-ttl',
      message: 'deadline missed',
      trigger: { kind: 'time', at: later.toISOString() },
      policy: { expires_at: expiresAt.toISOString(), on_expire: 'fire' },
    })
    expect(engine.evaluateTick(expiresAt)).toBe(1)
    expect(store.get(fired.id)?.state.status).toBe('expired')
    expect(deliveries.at(-1)?.reason).toBe('expired')
    expect(deliveries.at(-1)?.record.id).toBe('fired-ttl')
  })

  it('suppresses hits during the cooldown and fires again once it lapses', () => {
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const t0 = new Date('2030-01-01T00:00:00.000Z')
    store.upsert({
      message: 'cool down',
      trigger: { kind: 'time', at: t0.toISOString(), repeat_seconds: 60 },
      policy: { cooldown_seconds: 120 },
    })

    expect(engine.evaluateTick(t0)).toBe(1)
    expect(engine.evaluateTick(new Date(t0.getTime() + 60_000))).toBe(0)
    expect(engine.evaluateTick(new Date(t0.getTime() + 119_000))).toBe(0)
    expect(engine.evaluateTick(new Date(t0.getTime() + 120_000))).toBe(1)
    expect(deliveries).toHaveLength(2)
  })

  it('defers a hit outside a normal active window and flushes it on re-entry', () => {
    const store = new TriggerStore(':memory:')
    const { engine } = makeEngine(store)
    const window: ActiveWindow = {
      timezone: 'UTC',
      start: '09:00',
      end: '17:00',
      outside_policy: 'defer',
    }
    const at = new Date('2030-01-01T08:00:00.000Z')
    const record = store.upsert({
      message: 'morning window',
      trigger: { kind: 'time', at: at.toISOString() },
      policy: { active_window: window },
    })

    expect(engine.evaluateTick(at)).toBe(0)
    expect(store.get(record.id)?.state.deferred_context).toMatchObject({
      scheduled_at: at.toISOString(),
    })
    expect(store.get(record.id)?.state.status).toBe('active')

    expect(engine.evaluateTick(new Date('2030-01-01T09:00:00.000Z'))).toBe(1)
    expect(store.get(record.id)?.state.status).toBe('fired')
    expect(store.get(record.id)?.state.deferred_context).toBeNull()
  })

  it('supports overnight windows and flushes a deferred hit the next evening', () => {
    const window: ActiveWindow = {
      timezone: 'UTC',
      start: '22:00',
      end: '06:00',
      outside_policy: 'defer',
    }
    expect(isWithinActiveWindow(new Date('2030-01-01T23:30:00.000Z'), window)).toBe(true)
    expect(isWithinActiveWindow(new Date('2030-01-01T03:30:00.000Z'), window)).toBe(true)
    expect(isWithinActiveWindow(new Date('2030-01-01T12:00:00.000Z'), window)).toBe(false)

    const store = new TriggerStore(':memory:')
    const { engine } = makeEngine(store)
    const at = new Date('2030-01-02T07:00:00.000Z')
    const record = store.upsert({
      message: 'overnight',
      trigger: { kind: 'time', at: at.toISOString() },
      policy: { active_window: window },
    })

    expect(engine.evaluateTick(at)).toBe(0)
    expect(store.get(record.id)?.state.deferred_context).not.toBeNull()
    expect(engine.evaluateTick(new Date('2030-01-02T22:00:00.000Z'))).toBe(1)
    expect(store.get(record.id)?.state.status).toBe('fired')
  })

  it('evaluates the active window in its IANA timezone', () => {
    const window: ActiveWindow = {
      timezone: 'Asia/Shanghai',
      start: '09:00',
      end: '17:00',
      outside_policy: 'drop',
    }
    // 01:30 UTC is 09:30 in Shanghai, inside the window.
    const at = new Date('2030-01-01T01:30:00.000Z')
    expect(isWithinActiveWindow(at, { ...window, timezone: 'UTC' })).toBe(false)
    expect(isWithinActiveWindow(at, window)).toBe(true)

    const store = new TriggerStore(':memory:')
    const { engine } = makeEngine(store)
    const record = store.upsert({
      message: 'shanghai',
      trigger: { kind: 'time', at: at.toISOString() },
      policy: { active_window: window },
    })
    expect(engine.evaluateTick(at)).toBe(1)
    expect(store.get(record.id)?.state.fire_count).toBe(1)
  })

  it('drops hits outside a drop-policy active window without deferring them', () => {
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const window: ActiveWindow = {
      timezone: 'UTC',
      start: '09:00',
      end: '17:00',
      outside_policy: 'drop',
    }
    const record = store.upsert({
      id: 'dropper',
      message: 'dropped event',
      trigger: { kind: 'message', participant_id: 'u1' },
    })
    store.update(record.id, { policy: { active_window: window, max_fires: 1 } })

    expect(
      engine.handleCandidate({
        recordId: record.id,
        reason: 'matched',
        matchedAt: new Date('2030-01-01T08:00:00.000Z'),
        context: { participant_id: 'u1' },
      }),
    ).toBeNull()
    expect(store.get(record.id)?.state.status).toBe('active')
    expect(store.get(record.id)?.state.deferred_context).toBeNull()
    expect(deliveries).toHaveLength(0)
  })

  it('marks a trigger disarmed and records probe failures until the error limit', () => {
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const t0 = new Date('2030-01-01T00:00:00.000Z')
    const disarmed = store.upsert({
      id: 'reply',
      message: 'waiting',
      trigger: { kind: 'no_reply', participant_id: 'u1', deadline_at: t0.toISOString() },
    })
    engine.handleCandidate({ recordId: disarmed.id, reason: 'disarmed', matchedAt: t0 })
    expect(store.get(disarmed.id)?.state.status).toBe('disarmed')

    const probe = store.upsert({
      id: 'probe',
      message: 'poll',
      trigger: {
        kind: 'command_probe',
        language: 'shell',
        command: 'true',
        interval_seconds: 30,
        mode: 'exit_code',
      },
    })
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      engine.handleCandidate({
        recordId: probe.id,
        reason: 'error',
        matchedAt: t0,
        context: { error: `boom ${attempt}` },
      })
      expect(store.get(probe.id)?.state.status).toBe('active')
    }
    engine.handleCandidate({
      recordId: probe.id,
      reason: 'error',
      matchedAt: t0,
      context: { error: 'boom 10' },
    })
    expect(store.get(probe.id)?.state.status).toBe('error')
    expect(store.get(probe.id)?.state.probe?.consecutive_errors).toBe(10)
    expect(deliveries.at(-1)?.reason).toBe('error')
    expect(deliveries.at(-1)?.context?.['error']).toBe('boom 10')
  })
})

describe('TriggerEngine control surface (M0)', () => {
  it('pauses, resumes, and manually tests without changing counters or schedules', () => {
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const t0 = new Date('2030-01-01T00:00:00.000Z')
    const record = store.upsert({
      message: 'pausable',
      trigger: { kind: 'time', at: t0.toISOString() },
    })

    expect(store.pause(record.id)?.state.status).toBe('paused')
    expect(engine.evaluateTick(t0)).toBe(0)
    expect(store.resume(record.id)?.state.status).toBe('active')

    expect(engine.triggerTest(record.id)).toBe(true)
    expect(engine.triggerTest('missing')).toBe(false)
    expect(deliveries.at(-1)?.reason).toBe('test')
    expect(store.get(record.id)?.state.fire_count).toBe(0)
    expect(store.get(record.id)?.state.next_fire_at).toBe(t0.toISOString())

    expect(engine.evaluateTick(t0)).toBe(1)
    expect(store.get(record.id)?.state.fire_count).toBe(1)
  })

  it('enforces maxActivePerRuntime while allowing replacement of an existing id', () => {
    const store = new TriggerStore(':memory:', { maxActivePerRuntime: 2 })
    const at = new Date('2030-01-01T00:00:00.000Z')
    const trigger = { kind: 'time' as const, at: at.toISOString() }
    store.upsert({ id: 'one', message: 'first', trigger })
    store.upsert({ id: 'two', message: 'second', trigger })

    expect(() => store.upsert({ id: 'three', message: 'third', trigger })).toThrow(
      TriggerLimitError,
    )
    expect(store.upsert({ id: 'one', message: 'replaced', trigger }).message).toBe('replaced')
    expect(store.listRecords({ status: 'all' })).toHaveLength(2)
  })

  it('debounces bursty hits and clears a pending timer on stop', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const store = new TriggerStore(':memory:')
    const { engine, deliveries } = makeEngine(store)
    const record = store.upsert({
      id: 'burst',
      message: 'debounced',
      trigger: { kind: 'time', at: '2030-01-01T00:00:00.000Z' },
      policy: { debounce_ms: 500, max_fires: 1 },
    })

    engine.handleCandidate({ recordId: record.id, reason: 'matched', matchedAt: new Date() })
    await vi.advanceTimersByTimeAsync(200)
    engine.handleCandidate({ recordId: record.id, reason: 'matched', matchedAt: new Date() })
    await vi.advanceTimersByTimeAsync(400)
    expect(deliveries).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200)
    expect(deliveries).toHaveLength(1)

    const second = store.upsert({
      id: 'burst-2',
      message: 'stopped',
      trigger: { kind: 'time', at: '2030-01-01T00:00:00.000Z' },
      policy: { debounce_ms: 500 },
    })
    engine.handleCandidate({ recordId: second.id, reason: 'matched', matchedAt: new Date() })
    engine.stop()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(deliveries).toHaveLength(1)
  })
})

describe('trigger contracts and localization (M0)', () => {
  it('enables high-privilege trigger sources by default and honors env overrides', () => {
    const defaults = loadTriggerRuntimeConfig({})
    expect(defaults).toMatchObject({
      enableWebhook: true,
      enableHttpPoll: true,
      enableCommandProbe: true,
      maxActivePerRuntime: 50,
      minPollIntervalSeconds: 30,
      probeTimeoutSeconds: 10,
      probeMaxConsecutiveErrors: 10,
      contextMaxChars: 2000,
      webhookMaxBodyBytes: 65536,
      httpPollMaxBodyBytes: 65536,
    })

    const overridden = loadTriggerRuntimeConfig({
      TRIGGER__ENABLE_WEBHOOK: 'false',
      TRIGGER__ENABLE_HTTP_POLL: '0',
      TRIGGER__ENABLE_COMMAND_PROBE: 'off',
      TRIGGER__MAX_ACTIVE_PER_RUNTIME: '7',
      TRIGGER__CONTEXT_MAX_CHARS: '120',
    })
    expect(overridden).toMatchObject({
      enableWebhook: false,
      enableHttpPoll: false,
      enableCommandProbe: false,
      maxActivePerRuntime: 7,
      contextMaxChars: 120,
    })
  })

  it('accepts http_poll POST bodies and rejects bodies on GET/HEAD', () => {
    const base = {
      kind: 'http_poll' as const,
      url: 'https://example.test/status',
      interval_seconds: 30,
      mode: 'diff' as const,
    }
    expect(
      TriggerSpecSchema.safeParse({ ...base, method: 'POST', body: '{"query":1}' }).success,
    ).toBe(true)
    expect(
      TriggerSpecSchema.safeParse({ ...base, method: 'GET', body: '{"query":1}' }).success,
    ).toBe(false)
    expect(
      TriggerSpecSchema.safeParse({ ...base, method: 'HEAD', body: '{"query":1}' }).success,
    ).toBe(false)
    expect(TriggerSpecSchema.safeParse({ ...base, method: 'GET' }).success).toBe(true)
    expect(TriggerKindSchema.options).toEqual([
      'time',
      'cron',
      'message',
      'no_reply',
      'idle',
      'lifecycle',
      'file',
      'webhook',
      'http_poll',
      'command_probe',
    ])
  })

  it('keeps the historical alarm reminder text and localizes trigger reminders', () => {
    const store = new TriggerStore(':memory:')
    const { engine } = makeEngine(store)
    const at = new Date('2030-01-01T00:00:00.000Z')

    const timeRecord = store.upsert({
      id: 'alarm_00000001',
      message: 'drink water',
      trigger: { kind: 'time', at: at.toISOString() },
    })
    const timePayload: TriggerDeliveryPayload = {
      record: store.get(timeRecord.id)!,
      reason: 'matched',
      matchedAt: at,
    }
    expect(engine.formatTriggerDelivery(timePayload)).toBe(
      tr('tool_result.alarm.reminder', { id: 'alarm_00000001', message: 'drink water' }),
    )

    const overduePayload: TriggerDeliveryPayload = {
      ...timePayload,
      restoredLateSeconds: 90,
    }
    expect(engine.formatTriggerDelivery(overduePayload)).toBe(
      tr('tool_result.alarm.reminder', {
        id: 'alarm_00000001',
        message: tr('tool_result.alarm.display', {
          message: 'drink water',
          note: tr('tool_result.alarm.overdue', { seconds: 90 }),
        }),
      }),
    )

    const poll = store.upsert({
      id: 'poll-1',
      message: 'remote changed',
      trigger: {
        kind: 'http_poll',
        url: 'https://example.test/status',
        interval_seconds: 30,
        mode: 'diff',
      },
    })
    const pollPayload: TriggerDeliveryPayload = {
      record: store.get(poll.id)!,
      reason: 'matched',
      matchedAt: at,
      context: { status_code: 200, excerpt: 'deploy done' },
    }
    const en = withLocale('en', () => engine.formatTriggerDelivery(pollPayload))
    const zh = withLocale('zh-CN', () => engine.formatTriggerDelivery(pollPayload))
    expect(en).toContain('[trigger reminder] poll-1 (http_poll): remote changed')
    expect(en).toContain('[trigger context]')
    expect(zh).toContain('[触发器提醒] poll-1（http_poll）：remote changed')
    expect(zh).toContain('[触发上下文]')
    expect(en).not.toBe(zh)
  })
})
