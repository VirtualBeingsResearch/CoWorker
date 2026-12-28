import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ToolExecuteOutput } from '../src/tools/registry.js'
import { afterEach, describe, expect, it } from 'vitest'
import { AlarmStore, BubbleManager, createAlarmTools, renderQrPng, tr } from '../src/index.js'

/** Tools return either plain text or a content object; tests parse the text either way. */
function toolText(out: ToolExecuteOutput): string {
  return typeof out === 'string' ? out : out.content
}

/** list_alarms shows trigger times as local `YYYY-MM-DD HH:MM:SS`. */
function localAlarmTime(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** The set_alarm confirmation, with its timing-dependent delay matched loosely. */
function alarmSetPattern(fields: Record<string, string>): RegExp {
  const literal = tr('tool_result.alarm.set', { ...fields, delay: 'DELAY' }).replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&',
  )
  return new RegExp(`^${literal.replace('DELAY', '\\d{3,5}')}$`)
}

describe('Slice 2B tools, QR, and BubbleManager', () => {
  const bubbles = new BubbleManager()

  afterEach(() => {
    bubbles.cancelAll()
  })

  it('AlarmStore persists alarms in Python-compatible alarms.json, exposes trigger_at/repeat_seconds, and reschedules repeats', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-alarm-json-'))
    const jsonPath = path.join(tmp, 'alarms.json')
    try {
      const legacyIso = '2026-11-27T01:06:54.506Z'
      writeFileSync(
        jsonPath,
        JSON.stringify([
          {
            alarm_id: 'alarm_py_1',
            next_trigger_at: legacyIso,
            message: 'python alarm row',
            repeat_seconds: null,
          },
        ]),
        'utf8',
      )

      const loaded = new AlarmStore(jsonPath)
      const list = loaded.list(false)
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({
        id: 'alarm_py_1',
        trigger_at: legacyIso,
        fire_at: legacyIso,
        repeat_seconds: null,
        fired: false,
      })

      const futureIso = new Date(Date.now() + 60_000).toISOString()
      const repeatAlarm = loaded.set(new Date(futureIso), 'hourly reminder', 3600)
      loaded.close()

      const reloaded = new AlarmStore(jsonPath)
      expect(reloaded.list(false)).toHaveLength(2)
      expect(reloaded.list(false).some((a) => a.id === repeatAlarm.id)).toBe(true)

      // Claiming the due one-shot Python alarm drops it from alarms.json on disk while keeping future repeating alarm
      const claimed = reloaded.claimDue(new Date('2026-11-27T02:00:00.000Z'))
      expect(claimed.map((a) => a.id)).toContain('alarm_py_1')
      const savedOnDisk = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
        schema_version: number
        triggers: Array<{ id: string }>
      }
      expect(savedOnDisk.schema_version).toBe(2)
      expect(savedOnDisk.triggers.some((alarm) => alarm.id === 'alarm_py_1')).toBe(false)
      expect(savedOnDisk.triggers.some((alarm) => alarm.id === repeatAlarm.id)).toBe(true)
      reloaded.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    // The tools follow Python's alarm_tools.py: a past time is rejected instead of
    // firing at once, and every result is a localized confirmation.
    const store = new AlarmStore(':memory:')
    const [setAlarm, listAlarms, cancelAlarm] = createAlarmTools(store)

    const pastIso = new Date(Date.now() - 1000).toISOString()
    await expect(
      setAlarm!.execute({ message: 'stand up', trigger_at: pastIso }, {}),
    ).rejects.toThrow(tr('tool_result.alarm.past_time', { time: pastIso }))
    await expect(
      setAlarm!.execute({ message: 'stand up', trigger_at: 'not a date' }, {}),
    ).rejects.toThrow(tr('tool_result.alarm.invalid_time'))
    expect(store.list(false)).toHaveLength(0)

    const future = new Date(Date.now() + 3_600_000)
    const futureIso = future.toISOString()
    const created = toolText(
      await setAlarm!.execute({ message: 'stand up', trigger_at: futureIso }, {}),
    )
    const createdId = /\[(alarm_[0-9a-f]+)\]/.exec(created)?.[1]
    expect(createdId).toMatch(/^alarm_[0-9a-f]{8}$/)
    expect(created).toMatch(
      alarmSetPattern({ id: createdId!, time: futureIso, mode: tr('tool_result.alarm.once') }),
    )

    const active = toolText(await listAlarms!.execute({}, {})).split('\n')
    expect(active).toEqual([
      tr('tool_result.alarm.title'),
      `- [${createdId}] ${localAlarmTime(futureIso)} | ${tr('tool_result.alarm.once')} | stand up`,
    ])

    // Nothing fires before the trigger time; afterwards the one-shot alarm is gone.
    expect(store.claimDue()).toHaveLength(0)
    const due = store.claimDue(new Date(future.getTime() + 1_000))
    expect(due.map((a) => a.message)).toEqual(['stand up'])
    expect(store.claimDue(new Date(future.getTime() + 2_000))).toHaveLength(0)

    // A repeating alarm can be given an id, which a later set with the same id replaces.
    const repeatOut = toolText(
      await setAlarm!.execute(
        {
          message: 'hourly',
          trigger_at: futureIso,
          repeat_seconds: 3600,
          alarm_id: 'hourly-check',
        },
        {},
      ),
    )
    expect(repeatOut).toMatch(
      alarmSetPattern({
        id: 'hourly-check',
        time: futureIso,
        mode: tr('tool_result.alarm.repeat_set', { seconds: 3600 }),
      }),
    )
    await setAlarm!.execute(
      {
        message: 'hourly v2',
        trigger_at: futureIso,
        alarm_id: 'hourly-check',
        repeat_seconds: 3600,
      },
      {},
    )
    expect(store.list(false).map((a) => a.id)).toEqual(['hourly-check'])

    const repeatDue = store.claimDue(new Date(future.getTime() + 1_000))
    expect(repeatDue.map((a) => a.id)).toEqual(['hourly-check'])
    expect(repeatDue[0]?.message).toBe('hourly v2')
    const rescheduled = store.list(false).find((a) => a.id === 'hourly-check')
    expect(Date.parse(rescheduled!.trigger_at)).toBe(future.getTime() + 3_600_000)
    expect(toolText(await listAlarms!.execute({}, {})).split('\n')[1]).toBe(
      `- [hourly-check] ${localAlarmTime(rescheduled!.trigger_at)} | ${tr('tool_result.alarm.repeat_list', { seconds: 3600 })} | hourly v2`,
    )

    expect(toolText(await cancelAlarm!.execute({ alarm_id: 'hourly-check' }, {}))).toBe(
      tr('tool_result.alarm.cancelled', { id: 'hourly-check' }),
    )
    await expect(cancelAlarm!.execute({ alarm_id: 'missing' }, {})).rejects.toThrow(
      tr('tool_result.alarm.missing', { id: 'missing' }),
    )
    expect(toolText(await listAlarms!.execute({}, {}))).toBe(tr('tool_result.alarm.none'))
    store.close()
  })

  it('renderQrPng produces a real scannable PNG (not a 1x1 dummy pixel)', async () => {
    const png = await renderQrPng('https://example.trycloudflare.com')
    // Valid PNG magic bytes
    expect(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true)
    // IHDR width/height at offsets 16..24 must be real QR dimensions (>= 100x100)
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    expect(width).toBeGreaterThanOrEqual(100)
    expect(height).toBeGreaterThanOrEqual(100)
  })

  it('BubbleManager spawns, communicates, completes, and cancels via AbortSignal', async () => {
    const id = bubbles.spawn('summarize', async ({ drainMessages }) => {
      await new Promise((r) => setTimeout(r, 20))
      return `msgs:${drainMessages().join(',')}`
    })
    expect(bubbles.send(id, 'ping')).toBe(true)
    const done = await bubbles.waitFor(id)
    expect(done?.status).toBe('completed')
    expect(done?.result).toBe('msgs:ping')

    const cancelId = bubbles.spawn('long-task', async ({ signal }) => {
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return 'never'
    })
    expect(bubbles.cancel(cancelId)).toBe(true)
    const cancelled = await bubbles.waitFor(cancelId)
    expect(cancelled?.status).toBe('cancelled')
  })

  it('enforces the BubbleManager maxConcurrent guard', async () => {
    const capped = new BubbleManager({ maxConcurrent: 1 })
    const b1 = capped.spawn('b1', async () => {
      await new Promise((r) => setTimeout(r, 40))
      return 'ok'
    })
    expect(() => capped.spawn('b2', async () => 'nope')).toThrow(/Maximum concurrent bubbles/)
    await capped.waitFor(b1)
    capped.setMaxConcurrent(2)
    expect(capped.maxConcurrent).toBe(2)
  })
})
