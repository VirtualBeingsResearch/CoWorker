import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InteractionLogger, InteractionLogStore } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok' }

/** Walk `{ child: ... }` levels until something else is reached. */
function nestingDepth(value: unknown): { levels: number; leaf: unknown } {
  let cursor = value
  let levels = 0
  while (
    cursor &&
    typeof cursor === 'object' &&
    !Array.isArray(cursor) &&
    Object.keys(cursor).length === 1 &&
    'child' in cursor
  ) {
    cursor = (cursor as { child: unknown }).child
    levels += 1
  }
  return { levels, leaf: cursor }
}

describe('interaction detail bounds', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot() {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const logsDir = path.join(harness.tmp, 'logs')
    const logger = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))

    // 0: a message just past the 32 000 character limit of a detail field.
    logger.logMessageIn({ participant_id: 'u1', content: 'x'.repeat(32_500), source: 'rest' })
    // 1: tool arguments that exceed every structural bound at once.
    const wideArray = Array.from({ length: 250 }, (_, i) => i)
    const wideObject = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, i]))
    let deep: unknown = 'leaf'
    for (let i = 0; i < 12; i += 1) deep = { child: deep }
    logger.logToolCall('call_1', 'demo_tool', { wideArray, wideObject, deep, small: 'ok' })
    // 2: a small record.
    logger.logMessageIn({ participant_id: 'u2', content: 'short message', source: 'rest' })

    const app = mountApp(harness, {
      interactionLogStore: new InteractionLogStore(logsDir),
    })
    const detail = async (seq: number) =>
      (await (await app.request(`/api/admin/interactions/${seq}`, { headers: ADMIN })).json()) as {
        entry: Record<string, unknown>
        truncated: boolean
      }
    return { app, detail }
  }

  it('cuts a field past 32 000 characters and marks the record as truncated', async () => {
    const { detail } = await boot()
    const long = await detail(0)
    expect(long.truncated).toBe(true)
    expect(long.entry['content']).toBe('x'.repeat(32_000) + tr('api.admin.field_truncated'))

    const small = await detail(2)
    expect(small.truncated).toBe(false)
    expect(small.entry['content']).toBe('short message')
  })

  it('keeps 200 items of an array or object and 10 levels of nesting', async () => {
    const { detail } = await boot()
    const { entry, truncated } = await detail(1)
    expect(truncated).toBe(true)
    const args = entry['arguments'] as Record<string, unknown>

    const array = args['wideArray'] as number[]
    expect(array).toHaveLength(200)
    expect(array.at(-1)).toBe(199)

    // 200 real fields, then one localized marker for the rest.
    const object = args['wideObject'] as Record<string, number | string>
    expect(Object.keys(object)).toHaveLength(201)
    expect(object['k199']).toBe(199)
    expect(object['k200']).toBeUndefined()
    expect(object['…']).toBe(tr('api.admin.more_fields_truncated'))

    // `entry` and `arguments` are the first two levels, so eight more survive.
    const deep = nestingDepth(args['deep'])
    expect(deep.levels).toBe(8)
    expect(deep.leaf).toBe(tr('api.admin.nested_truncated'))

    expect(args['small']).toBe('ok')
  })

  it('uses the 480 character preview in the listing', async () => {
    const { app } = await boot()
    const res = await app.request('/api/admin/interactions?limit=10', { headers: ADMIN })
    const listing = (await res.json()) as { events: Array<{ seq: number; preview: string }> }
    const long = listing.events.find((event) => event.seq === 0)!
    expect(long.preview).toBe(`${'x'.repeat(480)}…`)
    const short = listing.events.find((event) => event.seq === 2)!
    expect(short.preview).toBe('short message')
  })
})
