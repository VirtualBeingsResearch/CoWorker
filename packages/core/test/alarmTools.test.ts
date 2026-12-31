import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, withLocale } from '@coworker/i18n'
import { describe, expect, it } from 'vitest'
import { configureLogging, flushLogging, resetLogging } from '../src/logger.js'
import { AlarmStore, createAlarmTools } from '../src/tools/alarmTools.js'

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function localTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** One hour from now on a whole second, expressed the way the schema documents it. */
function inOneHour(): { date: Date; local: string } {
  const date = new Date(Date.now() + 3_600_000)
  date.setMilliseconds(0)
  return { date, local: localTime(date) }
}

const ANY_DELAY = String.raw`\d{3,5}`
const ANY_LOCAL_TIME = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`

/**
 * The `set_alarm` confirmation in the active locale. `delay` is always matched
 * loosely (a few milliseconds pass before the tool measures it); `time` may be
 * given as a regex source too.
 */
function confirmationPattern(fields: {
  id: string
  time: string
  mode: string
  delay?: string
}): RegExp {
  const literal = escapeRegExp(
    tr('tool_result.alarm.set', { ...fields, time: 'TIME', delay: 'DELAY' }),
  )
  return new RegExp(
    `^${literal.replace('TIME', fields.time).replace('DELAY', fields.delay ?? ANY_DELAY)}$`,
  )
}

const LOCALE_CASES = [
  ['zh-CN', '闹钟已设置', '一次性'],
  ['en', 'Alarm set', 'one-time'],
] as const

describe('set_alarm rejects the past and confirms in words (T14)', () => {
  it('refuses a past time even for a repeating alarm and schedules nothing', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm] = createAlarmTools(store)
    const yesterday = localTime(new Date(Date.now() - 86_400_000))

    await expect(
      setAlarm!.execute({ message: 'loop', trigger_at: yesterday, repeat_seconds: 60 }, {}),
    ).rejects.toThrow(tr('tool_result.alarm.past_time', { time: yesterday }))
    expect(store.list(false)).toEqual([])
  })

  it('reports an unparseable or missing time as invalid_time', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm] = createAlarmTools(store)

    for (const trigger_at of ['not a date', '', '2026-13-45 99:99:99']) {
      await expect(setAlarm!.execute({ message: 'x', trigger_at }, {})).rejects.toThrow(
        tr('tool_result.alarm.invalid_time'),
      )
    }
    expect(store.list(false)).toEqual([])
  })

  it('accepts the documented local format and an ISO time with a Z suffix', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm] = createAlarmTools(store)
    const target = inOneHour()

    const fromLocal = text(
      await setAlarm!.execute(
        { message: 'local format', trigger_at: target.local, alarm_id: 'local' },
        {},
      ),
    )
    expect(fromLocal).toMatch(
      confirmationPattern({ id: 'local', time: target.local, mode: tr('tool_result.alarm.once') }),
    )
    // The local format has no sub-second part, so the stored time equals it to the second.
    expect(store.list(false).find((a) => a.id === 'local')!.trigger_at).toBe(
      target.date.toISOString(),
    )

    const iso = target.date.toISOString()
    const fromIso = text(
      await setAlarm!.execute({ message: 'iso format', trigger_at: iso, alarm_id: 'iso' }, {}),
    )
    expect(fromIso).toMatch(
      confirmationPattern({ id: 'iso', time: iso, mode: tr('tool_result.alarm.once') }),
    )
    expect(store.list(false).find((a) => a.id === 'iso')!.trigger_at).toBe(iso)
  })

  it.each(LOCALE_CASES)('confirms in the active locale (%s)', async (locale, prefix, onceLabel) => {
    const store = new AlarmStore(':memory:')
    const [setAlarm, listAlarms, cancelAlarm] = createAlarmTools(store)
    const target = inOneHour()
    const inLocale = <T>(fn: () => T): T => withLocale(locale, fn)

    const confirmation = text(
      await inLocale(() =>
        setAlarm!.execute({ message: 'stretch', trigger_at: target.local, alarm_id: 's1' }, {}),
      ),
    )
    expect(confirmation).toMatch(
      inLocale(() => confirmationPattern({ id: 's1', time: target.local, mode: onceLabel })),
    )
    expect(confirmation).toMatch(new RegExp(`^${prefix}`))
    // Only Coworker-owned prose is translated; the id and the user's message stay verbatim.
    if (locale === 'en') expect(confirmation).not.toMatch(/[\u3400-\u9fff]/)

    expect(text(await inLocale(() => listAlarms!.execute({}, {}))).split('\n')).toEqual([
      inLocale(() => tr('tool_result.alarm.title')),
      `- [s1] ${target.local} | ${onceLabel} | stretch`,
    ])
    expect(text(await inLocale(() => cancelAlarm!.execute({ alarm_id: 's1' }, {})))).toBe(
      inLocale(() => tr('tool_result.alarm.cancelled', { id: 's1' })),
    )
    expect(text(await inLocale(() => listAlarms!.execute({}, {})))).toBe(
      inLocale(() => tr('tool_result.alarm.none')),
    )
    await expect(inLocale(() => cancelAlarm!.execute({ alarm_id: 's1' }, {}))).rejects.toThrow(
      inLocale(() => tr('tool_result.alarm.missing', { id: 's1' })),
    )
  })

  it('keeps accepting fire_at and delay_seconds for callers that used them before', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm] = createAlarmTools(store)

    const viaDelay = text(
      await setAlarm!.execute({ message: 'soon', delay_seconds: 120, alarm_id: 'd1' }, {}),
    )
    expect(viaDelay).toMatch(
      confirmationPattern({
        id: 'd1',
        time: ANY_LOCAL_TIME,
        delay: String.raw`1(19|20)`,
        mode: tr('tool_result.alarm.once'),
      }),
    )
    const delayMs =
      Date.parse(store.list(false).find((a) => a.id === 'd1')!.trigger_at) - Date.now()
    expect(delayMs).toBeGreaterThan(100_000)
    expect(delayMs).toBeLessThanOrEqual(120_000)

    const target = inOneHour()
    const viaFireAt = text(
      await setAlarm!.execute({ message: 'alias', fire_at: target.local, alarm_id: 'f1' }, {}),
    )
    expect(viaFireAt).toMatch(
      confirmationPattern({ id: 'f1', time: target.local, mode: tr('tool_result.alarm.once') }),
    )
  })
})

describe('an alarm that was overdue when its file was loaded (T14)', () => {
  it('fires at once, is late only that first time, and loses the note when replaced', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-alarm-late-'))
    try {
      const file = path.join(dir, 'alarms.json')
      const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()
      writeFileSync(
        file,
        JSON.stringify([
          { alarm_id: 'repeat', next_trigger_at: ago(120), message: 'stretch', repeat_seconds: 60 },
          { alarm_id: 'once', next_trigger_at: ago(30), message: 'call' },
          {
            alarm_id: 'later',
            next_trigger_at: new Date(Date.now() + 3_600_000).toISOString(),
            message: 'not yet',
          },
        ]),
      )

      const store = new AlarmStore(file)
      const first = store.claimDue()
      expect(first.map((a) => [a.id, a.restored_late_seconds])).toEqual([
        ['repeat', 120],
        ['once', 30],
      ])

      // The repeat is scheduled from its original time and is on time again.
      const second = store.claimDue(new Date(Date.now() + 61_000))
      expect(second).toMatchObject([{ id: 'repeat', repeat_seconds: 60 }])
      expect(second[0]).not.toHaveProperty('restored_late_seconds')

      // Scheduling the same id again is a new alarm, not a restored one.
      const replaced = new AlarmStore(file)
      replaced.set(new Date(Date.now() - 5_000), 'again', null, 'once')
      const again = replaced.claimDue()
      expect(again.map((a) => a.id)).toEqual(['once'])
      expect(again[0]).not.toHaveProperty('restored_late_seconds')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports an unusable state file, a restore and each firing on the console', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-alarm-log-'))
    const file = path.join(dir, 'alarms.json')
    const logFile = path.join(dir, 'runtime.log')
    const lines: string[] = []
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    try {
      writeFileSync(file, 'not json', 'utf8')
      expect(new AlarmStore(file).list()).toEqual([])
      expect(lines).toEqual([
        expect.stringMatching(
          /WARNING +\| \[core\.tools\.alarm\] Failed to read alarm state from .+/,
        ),
      ])
      // The file keeps the cause itself.
      await flushLogging()
      expect(readFileSync(logFile, 'utf8')).toContain('SyntaxError')

      lines.length = 0
      writeFileSync(
        file,
        JSON.stringify([
          {
            alarm_id: 'a1',
            next_trigger_at: new Date(Date.now() - 1_000).toISOString(),
            message: 'stand up',
          },
        ]),
      )
      const store = new AlarmStore(file)
      expect(store.claimDue()).toMatchObject([{ id: 'a1' }])
      expect(lines).toEqual([
        expect.stringMatching(/INFO +\| \[core\.tools\.alarm\] Restored 1 alarm\(s\) from /),
        expect.stringMatching(/INFO +\| \[core\.tools\.alarm\] Alarm fired: \[a1\] stand up$/),
      ])
    } finally {
      // Wait for pending async file writes before removing the temp directory (avoids ENOTEMPTY).
      await flushLogging()
      resetLogging()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('alarm tool schemas match Python (T14)', () => {
  it('exposes the legacy alarm parameters and the unified trigger controls', () => {
    const [setAlarm, listAlarms, cancelAlarm] = createAlarmTools(new AlarmStore(':memory:'))
    const propertiesOf = (tool: typeof setAlarm): Record<string, unknown> =>
      tool!.definition.parameters['properties'] as Record<string, unknown>
    expect(Object.keys(propertiesOf(setAlarm))).toEqual([
      'trigger_at',
      'message',
      'alarm_id',
      'repeat_seconds',
      'trigger',
      'policy',
      'tags',
    ])
    expect(setAlarm!.definition.parameters['required']).toEqual(['message'])
    expect(Object.keys(propertiesOf(listAlarms))).toEqual(['status', 'kind'])
    expect(listAlarms!.definition.parameters['required']).toEqual([])
    expect(Object.keys(propertiesOf(cancelAlarm))).toEqual(['alarm_id', 'action'])
    expect(cancelAlarm!.definition.parameters['required']).toEqual(['alarm_id'])
    expect((propertiesOf(cancelAlarm)['action'] as { enum?: string[] }).enum).toEqual([
      'cancel',
      'pause',
      'resume',
    ])
  })
})

describe('trigger tools: pause, resume, policy and unsupported kinds (M0)', () => {
  it('pauses and resumes a trigger through cancel_alarm actions', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm, listAlarms, cancelAlarm] = createAlarmTools(store)
    const target = inOneHour()

    await setAlarm!.execute({ message: 'pause me', trigger_at: target.local, alarm_id: 'p1' }, {})
    expect(text(await cancelAlarm!.execute({ alarm_id: 'p1', action: 'pause' }, {}))).toBe(
      tr('tool_result.alarm.paused', { id: 'p1' }),
    )
    expect(store.get('p1')?.state.status).toBe('paused')
    expect(text(await listAlarms!.execute({ status: 'paused' }, {}))).toContain(
      `- [p1] time | paused | at=${target.date.toISOString()} | pause me`,
    )
    expect(text(await listAlarms!.execute({ status: 'active' }, {}))).toBe(
      tr('tool_result.alarm.none'),
    )

    expect(text(await cancelAlarm!.execute({ alarm_id: 'p1', action: 'resume' }, {}))).toBe(
      tr('tool_result.alarm.resumed', { id: 'p1' }),
    )
    expect(store.get('p1')?.state.status).toBe('active')
    // A resumed active time trigger without advanced policy keeps the legacy line.
    expect(text(await listAlarms!.execute({}, {}))).toContain(
      `- [p1] ${target.local} | ${tr('tool_result.alarm.once')} | pause me`,
    )
  })

  it('stores policy fields supplied with a legacy trigger_at alarm', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm] = createAlarmTools(store)
    const target = inOneHour()

    const confirmation = text(
      await setAlarm!.execute(
        {
          message: 'windowed',
          trigger_at: target.local,
          alarm_id: 'policy-1',
          policy: { max_fires: 2, cooldown_seconds: 45 },
          tags: ['ops', 'ops', 'critical'],
        },
        {},
      ),
    )
    expect(confirmation).toMatch(
      confirmationPattern({
        id: 'policy-1',
        time: target.local,
        mode: tr('tool_result.alarm.once'),
      }),
    )
    const record = store.get('policy-1')!
    expect(record.policy.max_fires).toBe(2)
    expect(record.policy.cooldown_seconds).toBe(45)
    expect(record.tags).toEqual(['ops', 'critical'])
    expect(record.trigger).toMatchObject({ kind: 'time', at: target.date.toISOString() })
  })

  it('creates a unified trigger from its trigger condition and lists it', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm, listAlarms] = createAlarmTools(store, {
      supportedKinds: ['time', 'message'],
    })
    const target = inOneHour()

    const confirmation = text(
      await setAlarm!.execute(
        {
          message: 'watch the channel',
          trigger: { kind: 'message', participant_id: 'u1', pattern: 'deploy' },
          alarm_id: 'm1',
        },
        {},
      ),
    )
    expect(confirmation).toBe(
      tr('tool_result.alarm.set_trigger', {
        id: 'm1',
        kind: 'message',
        condition: 'participant=u1 pattern=deploy',
      }),
    )
    expect(store.get('m1')?.trigger.kind).toBe('message')
    const lines = text(await listAlarms!.execute({ kind: 'message' }, {})).split('\n')
    expect(lines[1]).toBe(
      tr('tool_result.alarm.trigger_line', {
        id: 'm1',
        kind: 'message',
        status: 'active',
        condition: 'participant=u1 pattern=deploy',
        message: 'watch the channel',
      }),
    )
    // A time trigger still renders exactly as before.
    await setAlarm!.execute(
      {
        message: 'classic',
        trigger: { kind: 'time', at: target.date.toISOString() },
        alarm_id: 't1',
      },
      {},
    )
    expect(text(await listAlarms!.execute({ kind: 'time' }, {}))).toContain(
      `- [t1] ${target.local} | ${tr('tool_result.alarm.once')} | classic`,
    )
  })

  it('rejects trigger kinds the runtime has not enabled', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm] = createAlarmTools(store)

    await expect(
      setAlarm!.execute(
        { message: 'nope', trigger: { kind: 'message', participant_id: 'u1' } },
        {},
      ),
    ).rejects.toThrow(
      tr('tool_result.alarm.unsupported_kind', { kind: 'message', supported: 'time' }),
    )
    expect(store.listRecords({ status: 'all' })).toEqual([])
  })

  it('rejects an invalid trigger condition, policy or past expiry', async () => {
    const store = new AlarmStore(':memory:')
    const [setAlarm] = createAlarmTools(store, { supportedKinds: ['time'] })
    const target = inOneHour()

    await expect(
      setAlarm!.execute(
        {
          message: 'bad',
          trigger: {
            kind: 'http_poll',
            url: 'https://example.test',
            method: 'GET',
            body: '{}',
            interval_seconds: 30,
            mode: 'diff',
          },
        },
        {},
      ),
    ).rejects.toThrow(/body is only allowed when method is 'POST'/)
    await expect(
      setAlarm!.execute(
        {
          message: 'bad',
          trigger: {
            kind: 'http_poll',
            url: 'https://example.test',
            method: 'GET',
            body: '{}',
            interval_seconds: 30,
            mode: 'diff',
          },
        },
        {},
      ),
    ).rejects.toThrow(tr('tool_result.alarm.invalid_trigger', { error: '' }))

    await expect(
      setAlarm!.execute(
        {
          message: 'bad policy',
          trigger: { kind: 'time', at: target.date.toISOString() },
          policy: { max_fires: -1 },
        },
        {},
      ),
    ).rejects.toThrow(tr('tool_result.alarm.invalid_policy', { error: '' }))

    const past = new Date(Date.now() - 60_000).toISOString()
    await expect(
      setAlarm!.execute(
        {
          message: 'expired',
          trigger: { kind: 'time', at: target.date.toISOString() },
          policy: { expires_at: past },
        },
        {},
      ),
    ).rejects.toThrow(tr('tool_result.alarm.expires_in_past', { time: past }))
    expect(store.listRecords({ status: 'all' })).toEqual([])
  })
})
