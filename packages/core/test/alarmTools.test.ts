import { tr, withLocale } from '@coworker/i18n'
import { describe, expect, it } from 'vitest'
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

describe('alarm tool schemas match Python (T14)', () => {
  it('exposes trigger_at, message, alarm_id and repeat_seconds', () => {
    const [setAlarm, listAlarms, cancelAlarm] = createAlarmTools(new AlarmStore(':memory:'))
    const propertiesOf = (tool: typeof setAlarm): Record<string, unknown> =>
      tool!.definition.parameters['properties'] as Record<string, unknown>
    expect(Object.keys(propertiesOf(setAlarm))).toEqual([
      'trigger_at',
      'message',
      'alarm_id',
      'repeat_seconds',
    ])
    expect(setAlarm!.definition.parameters['required']).toEqual(['trigger_at', 'message'])
    expect(Object.keys(propertiesOf(listAlarms))).toEqual([])
    expect(cancelAlarm!.definition.parameters['required']).toEqual(['alarm_id'])
  })
})
