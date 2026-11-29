import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CommunicationTokenRegistry,
  InteractionLogger,
  InteractionLogStore,
  RuntimeEventCollector,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

/** Collect the replayed `data:` events of a runtime log stream, then close it. */
async function readReplay(res: Response, settleMs = 250): Promise<string[]> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const timer = setTimeout(() => {
    void reader.cancel().catch(() => {})
  }, settleMs)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    // the stream was cancelled on purpose
  }
  clearTimeout(timer)
  return text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice('data: '.length))
}

describe('GET /logs/stream history replay bounds', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(seedEvents = 60) {
    const harness = await createHarness()
    cleanups.push(() => harness.close())
    const logsDir = path.join(harness.tmp, 'logs')
    const logger = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    for (let i = 0; i < seedEvents; i += 1) {
      logger.logMessageIn({ participant_id: `u${i}`, content: `message ${i}`, source: 'rest' })
    }
    const interactionLogStore = new InteractionLogStore(logsDir)
    const app = mountApp(harness, {
      interactionLogStore,
      eventCollector: new RuntimeEventCollector(interactionLogStore),
    })
    return { app }
  }

  const contents = (events: string[]) =>
    events.map((event) => (JSON.parse(event) as { content?: string }).content)

  it('replays the last 40 events by default and honours an explicit limit', async () => {
    const { app } = await boot()

    const byDefault = await app.request('/logs/stream')
    expect(byDefault.status).toBe(200)
    const defaults = contents(await readReplay(byDefault))
    expect(defaults).toHaveLength(40)
    expect(defaults[0]).toBe('message 20')
    expect(defaults.at(-1)).toBe('message 59')

    const widened = await app.request('/logs/stream?history_limit=200')
    expect(contents(await readReplay(widened))).toHaveLength(60)

    // 0 disables the replay while keeping the live stream.
    const live = await app.request('/logs/stream?history_limit=0')
    expect(live.status).toBe(200)
    expect(await readReplay(live)).toEqual([])

    // Reading no raw log lines leaves nothing to replay either.
    const noRawLines = await app.request('/logs/stream?history_lines=0')
    expect(noRawLines.status).toBe(200)
    expect(await readReplay(noRawLines)).toEqual([])
  })

  it('answers 422 for out-of-range or non-integer values instead of clamping them', async () => {
    const { app } = await boot(3)
    const cases: Array<[string, string, 'int_parsing' | 'greater_than_equal' | 'less_than_equal']> =
      [
        ['history_limit=201', 'history_limit', 'less_than_equal'],
        ['history_limit=-1', 'history_limit', 'greater_than_equal'],
        ['history_limit=abc', 'history_limit', 'int_parsing'],
        ['history_limit=1.5', 'history_limit', 'int_parsing'],
        ['history_days=0', 'history_days', 'greater_than_equal'],
        ['history_days=31', 'history_days', 'less_than_equal'],
        ['history_lines=20001', 'history_lines', 'less_than_equal'],
        ['history_lines=-5', 'history_lines', 'greater_than_equal'],
      ]
    for (const [query, param, type] of cases) {
      const res = await app.request(`/logs/stream?${query}`)
      expect(res.status, query).toBe(422)
      const detail = (await res.json()) as { detail: Array<Record<string, unknown>> }
      expect(detail.detail, query).toEqual([
        expect.objectContaining({ type, loc: ['query', param], input: query.split('=')[1] }),
      ])
      expect(String(detail.detail[0]?.['msg'])).toBe(
        type === 'int_parsing'
          ? tr('api.logs.query_integer', { param })
          : tr('api.logs.query_range', {
              param,
              min: param === 'history_limit' ? 0 : param === 'history_days' ? 1 : 0,
              max: param === 'history_limit' ? 200 : param === 'history_days' ? 30 : 20_000,
            }),
      )
    }

    // The inclusive bounds are accepted.
    const edges = await app.request(
      '/logs/stream?history_limit=200&history_days=30&history_lines=20000',
    )
    expect(edges.status).toBe(200)
    expect(contents(await readReplay(edges))).toHaveLength(3)
  })

  it('validates the query before the communication token, as request parsing does', async () => {
    const harness = await createHarness({
      tokens: new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: true }),
    })
    cleanups.push(() => harness.close())
    const app = mountApp(harness)
    const invalid = await app.request('/logs/stream?history_days=31')
    expect(invalid.status).toBe(422)
    const valid = await app.request('/logs/stream?history_days=30')
    expect(valid.status).toBe(401)
    void valid.body?.cancel()
  })
})
