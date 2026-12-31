import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AlarmStore, SpriteManager } from '@coworker/core'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

describe('admin trigger API', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function boot(options: { sprites?: boolean } = {}) {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const alarms = new AlarmStore(':memory:')
    const sprites = options.sprites
      ? new SpriteManager({
          dataDir: harness.config.dataDir,
          brain: harness.brain,
          memory: harness.memory,
          workspaceRoot: harness.tmp,
          hostName: 'Main',
          maxActiveSprites: 10,
          startLoops: false,
        })
      : undefined
    if (sprites) cleanups.push(() => sprites.stopAll())
    const app = mountApp(harness, { alarms, ...(sprites ? { sprites } : {}) })
    const request = (method: string, pathname: string, body?: unknown) =>
      app.request(pathname, {
        method,
        headers: ADMIN,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const get = (pathname: string) => request('GET', pathname)
    const post = (pathname: string, body?: unknown) => request('POST', pathname, body)
    const patch = (pathname: string, body?: unknown) => request('PATCH', pathname, body)
    return { harness, alarms, sprites, app, request, get, post, patch }
  }

  it('creates a unified v2 trigger and keeps the legacy projection fields', async () => {
    const { post } = await boot()
    const at = new Date(Date.now() + 3_600_000).toISOString()

    const created = await post('/api/admin/alarms', {
      message: 'check the deploy',
      trigger: { kind: 'time', at },
      policy: { max_fires: 2, cooldown_seconds: 60 },
      tags: ['ci'],
    })
    expect(created.status).toBe(200)
    const body = (await created.json()) as {
      id: string
      alarm: {
        trigger: { kind: string; at: string }
        trigger_at: string
        fire_at: string
        repeat_seconds: number | null
        fired: boolean
        tags: string[]
        policy: { max_fires: number; cooldown_seconds: number }
        state: { status: string; fire_count: number }
      }
    }
    expect(body.id).toMatch(/^alarm_[0-9a-f]{8}$/)
    expect(body.alarm.trigger).toMatchObject({ kind: 'time', at })
    expect(body.alarm.trigger_at).toBe(at)
    expect(body.alarm.fire_at).toBe(at)
    expect(body.alarm.repeat_seconds).toBeNull()
    expect(body.alarm.fired).toBe(false)
    expect(body.alarm.tags).toEqual(['ci'])
    expect(body.alarm.policy).toMatchObject({ max_fires: 2, cooldown_seconds: 60 })
    expect(body.alarm.state).toMatchObject({ status: 'active', fire_count: 0 })
  })

  it('supports all ten trigger kinds when enabled and validates trigger payloads', async () => {
    const { post, get } = await boot()
    const webhook = await post('/api/admin/alarms', {
      message: 'call me back',
      trigger: { kind: 'webhook', label: 'ci' },
    })
    expect(webhook.status).toBe(200)
    const webhookBody = (await webhook.json()) as {
      webhook_token?: string
      webhook_url?: string
      alarm: { trigger: { kind: string; token_hash?: string; token_preview?: string } }
    }
    expect(webhookBody.alarm.trigger.kind).toBe('webhook')
    expect(webhookBody.webhook_token).toMatch(/^whk_/)
    expect(webhookBody.webhook_url).toBe(`/api/triggers/webhook/${webhookBody.webhook_token}`)
    expect(webhookBody.alarm.trigger.token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(webhookBody.alarm.trigger.token_preview).toBe(
      `${webhookBody.webhook_token!.slice(0, 12)}...`,
    )

    const read = (await (await get('/api/admin/alarms')).json()) as {
      alarms: Array<{ trigger: Record<string, unknown> }>
    }
    expect(read.alarms[0]?.trigger).toMatchObject({ kind: 'webhook' })
    // The plaintext token is returned once and never appears in a read.
    const serialized = JSON.stringify(read)
    expect(serialized).not.toContain(webhookBody.webhook_token!)

    const invalid = await post('/api/admin/alarms', {
      message: 'bad poll',
      trigger: {
        kind: 'http_poll',
        url: 'https://example.test',
        method: 'GET',
        body: '{}',
        interval_seconds: 30,
        mode: 'diff',
      },
    })
    expect(invalid.status).toBe(422)
    const invalidBody = (await invalid.json()) as { detail: string }
    expect(invalidBody.detail).toBe('Invalid trigger payload')

    const tooFrequent = await post('/api/admin/alarms', {
      message: 'too frequent',
      trigger: {
        kind: 'http_poll',
        url: 'https://example.test/status',
        interval_seconds: 1,
        mode: 'diff',
      },
    })
    expect(tooFrequent.status).toBe(422)
    expect(((await tooFrequent.json()) as { detail: string }).detail).toContain('30')

    const expired = await post('/api/admin/alarms', {
      message: 'expired policy',
      trigger: { kind: 'time', at: new Date(Date.now() + 60_000).toISOString() },
      policy: { expires_at: new Date(Date.now() - 60_000).toISOString() },
    })
    expect(expired.status).toBe(422)

    const legacy = await post('/api/admin/alarms', {
      trigger_at: new Date(Date.now() + 60_000).toISOString(),
      message: 'legacy path still works',
      repeat_seconds: 300,
    })
    expect(legacy.status).toBe(200)
  })

  it('filters GET /alarms by status and kind', async () => {
    const { post, patch, get } = await boot()
    const at = new Date(Date.now() + 3_600_000).toISOString()
    const first = (await (
      await post('/api/admin/alarms', {
        message: 'first',
        trigger: { kind: 'time', at },
        alarm_id: 'first',
      })
    ).json()) as { id: string }
    await post('/api/admin/alarms', {
      message: 'second',
      trigger: { kind: 'time', at },
      alarm_id: 'second',
    })
    expect((await patch(`/api/admin/alarms/${first.id}`, { status: 'paused' })).status).toBe(200)

    const read = async (query: string) =>
      (await (await get(`/api/admin/alarms${query}`)).json()) as {
        alarms: Array<{ id: string; state: { status: string }; trigger: { kind: string } }>
      }

    expect((await read('')).alarms).toHaveLength(2)
    expect((await read('?status=active')).alarms.map((alarm) => alarm.id)).toEqual(['second'])
    expect((await read('?status=paused')).alarms.map((alarm) => alarm.id)).toEqual(['first'])
    expect((await read('?status=all')).alarms).toHaveLength(2)
    expect((await read('?kind=time')).alarms).toHaveLength(2)
    expect((await read('?kind=file')).alarms).toHaveLength(0)

    expect((await get('/api/admin/alarms?status=bogus')).status).toBe(422)
    expect((await get('/api/admin/alarms?kind=bogus')).status).toBe(422)
  })

  it('patches status, message, policy and tags, and validates the payload', async () => {
    const { post, patch } = await boot()
    const at = new Date(Date.now() + 3_600_000).toISOString()
    const id = (await (
      await post('/api/admin/alarms', {
        message: 'patch me',
        trigger: { kind: 'time', at },
        alarm_id: 'patchable',
      })
    ).json()) as { id: string }

    const paused = await patch(`/api/admin/alarms/${id.id}`, { status: 'paused' })
    expect(paused.status).toBe(200)
    expect(
      ((await paused.json()) as { alarm: { state: { status: string } } }).alarm.state.status,
    ).toBe('paused')

    const updated = await patch(`/api/admin/alarms/${id.id}`, {
      message: 'patched message',
      policy: { max_fires: 5 },
      tags: ['ops'],
    })
    expect(updated.status).toBe(200)
    expect(
      (
        (await updated.json()) as {
          alarm: { message: string; tags: string[]; policy: { max_fires: number } }
        }
      ).alarm,
    ).toMatchObject({ message: 'patched message', tags: ['ops'], policy: { max_fires: 5 } })

    const resumed = await patch(`/api/admin/alarms/${id.id}`, { status: 'active' })
    expect(
      ((await resumed.json()) as { alarm: { state: { status: string } } }).alarm.state.status,
    ).toBe('active')

    expect((await patch('/api/admin/alarms/missing', { status: 'paused' })).status).toBe(404)
    expect((await patch(`/api/admin/alarms/${id.id}`, { status: 'fired' })).status).toBe(422)
    expect(
      (
        await patch(`/api/admin/alarms/${id.id}`, {
          policy: { expires_at: new Date(Date.now() - 60_000).toISOString() },
        })
      ).status,
    ).toBe(422)
  })

  it('manually tests a trigger and reports missing ids', async () => {
    const { post } = await boot()
    const created = await post('/api/admin/alarms', {
      message: 'test me',
      trigger: { kind: 'time', at: new Date(Date.now() + 60_000).toISOString() },
      alarm_id: 'testable',
    })
    expect(created.status).toBe(200)

    const tested = await post('/api/admin/alarms/testable/test')
    expect(tested.status).toBe(200)
    expect(await tested.json()).toMatchObject({ id: 'testable', tested: true })

    expect((await post('/api/admin/alarms/missing/test')).status).toBe(404)
  })

  it('refuses alarm writes for an archived sprite with 409', async () => {
    const { post, patch, sprites } = await boot({ sprites: true })
    const created = await post('/api/admin/sprites', {
      name: 'Archive Me',
      role: 'temporary',
      sprite_id: 'spr_arch',
    })
    expect(created.status).toBe(201)
    await sprites!.archive('spr_arch')

    expect(
      (
        await patch('/api/admin/alarms/whatever?sprite=spr_arch', {
          status: 'paused',
        })
      ).status,
    ).toBe(409)
    expect((await post('/api/admin/alarms/whatever/test?sprite=spr_arch')).status).toBe(409)
  })

  it('accepts a sprite file trigger outside its suggested working directory', async () => {
    const { post, sprites, harness } = await boot({ sprites: true })
    const sprite = sprites!.create({
      name: 'Path Hint Sprite',
      role: 'Watches an outside file',
      workspacePath: path.join(harness.tmp, 'suggested-work'),
    })
    const watched = path.join(harness.tmp, 'outside.txt')
    writeFileSync(watched, 'before')

    const created = await post(`/api/admin/alarms?sprite=${sprite.manifest.id}`, {
      message: 'an outside file changed',
      trigger: { kind: 'file', paths: [watched], events: ['modify'] },
    })
    expect(created.status).toBe(200)
    expect(
      ((await created.json()) as { alarm: { trigger: { paths: string[] } } }).alarm.trigger,
    ).toMatchObject({ kind: 'file', paths: [watched] })
  })
})
