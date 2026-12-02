import { afterEach, describe, expect, it } from 'vitest'
import { AlarmStore, CommunicationTokenRegistry, SpriteManager } from '@coworker/core'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

interface CreatedWebhook {
  id: string
  webhook_token: string
  webhook_url: string
  alarm: {
    id: string
    trigger: { kind: string; token_hash: string; token_preview: string; headers?: unknown }
  }
}

describe('webhook trigger routes', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function boot(
    options: {
      env?: Record<string, string>
      explicitCommunicationToken?: boolean
    } = {},
  ) {
    const alarms = new AlarmStore(':memory:')
    const harness = await createHarness({
      adminToken: 'adm-tok',
      alarms,
      ...(options.explicitCommunicationToken
        ? {
            tokens: new CommunicationTokenRegistry({
              primaryToken: 'comm-tok',
              explicit: true,
            }),
            env: { API__COMMUNICATION_TOKEN: 'comm-tok', ...options.env },
          }
        : options.env
          ? { env: options.env }
          : {}),
    })
    cleanups.push(() => harness.close())
    const sprites = new SpriteManager({
      dataDir: harness.config.dataDir,
      brain: harness.brain,
      memory: harness.memory,
      workspaceRoot: harness.tmp,
      hostName: 'Main',
      maxActiveSprites: 10,
      startLoops: false,
    })
    cleanups.push(async () => sprites.stopAll())
    harness.runtime.triggerEngine!.start()
    cleanups.push(() => harness.runtime.triggerEngine?.stop())
    const app = mountApp(harness, { alarms, sprites })
    const request = (method: string, pathname: string, body?: unknown) =>
      app.request(pathname, {
        method,
        headers: ADMIN,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const get = (pathname: string) => request('GET', pathname)
    const post = (pathname: string, body?: unknown) => request('POST', pathname, body)
    const hook = (token: string, body: string, headers: Record<string, string> = {}) =>
      app.request(`/api/triggers/webhook/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      })
    return { harness, alarms, sprites, app, request, get, post, hook }
  }

  async function createWebhookFor(
    post: (pathname: string, body?: unknown) => Response | Promise<Response>,
    pathname = '/api/admin/alarms',
    trigger: Record<string, unknown> = { kind: 'webhook', label: 'ci' },
  ): Promise<CreatedWebhook> {
    const response = await post(pathname, { message: 'external callback', trigger })
    expect(response.status).toBe(200)
    return (await response.json()) as CreatedWebhook
  }

  it('returns a webhook token once and redacts http_poll headers on every read', async () => {
    const { harness, post, get } = await boot()
    const created = await createWebhookFor(post)
    expect(created.webhook_token).toMatch(/^whk_/)
    expect(created.webhook_url).toBe(`/api/triggers/webhook/${created.webhook_token}`)
    expect(created.alarm.trigger).toMatchObject({
      kind: 'webhook',
      token_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      token_preview: `${created.webhook_token.slice(0, 12)}...`,
    })

    const poll = await post('/api/admin/alarms', {
      message: 'poll a secret endpoint',
      trigger: {
        kind: 'http_poll',
        url: 'https://example.test/status',
        interval_seconds: 30,
        mode: 'diff',
        headers: {
          Authorization: 'Bearer static-secret',
          'X-Api-Key': '${POLL_API_KEY}',
          Accept: 'application/json',
        },
      },
    })
    expect(poll.status).toBe(200)
    const pollBody = (await poll.json()) as {
      alarm: { trigger: { kind: string; headers: Record<string, string> } }
    }
    expect(pollBody.alarm.trigger.headers).toEqual({
      Authorization: '***',
      'X-Api-Key': '${POLL_API_KEY}',
      Accept: 'application/json',
    })

    const read = await get('/api/admin/alarms')
    expect(read.status).toBe(200)
    const serialized = await read.text()
    expect(serialized).not.toContain(created.webhook_token)
    expect(serialized).not.toContain('static-secret')
    expect(serialized).not.toContain('"webhook_token"')
    expect(serialized).toContain('"Authorization":"***"')
    expect(serialized).toContain('${POLL_API_KEY}')
    // The runtime store still has the real value for execution.
    const stored = harness.runtime.alarms!.get(created.id)!
    expect(stored.trigger.kind).toBe('webhook')
    const storedPoll = harness.runtime.alarms!.listRecords({ kind: 'http_poll' })[0]!
    if (storedPoll.trigger.kind !== 'http_poll') throw new Error('expected http_poll')
    expect(storedPoll.trigger.headers?.['Authorization']).toBe('Bearer static-secret')
  })

  it('wakes the main runtime without any communication token', async () => {
    const { harness, post, hook } = await boot({ explicitCommunicationToken: true })
    const created = await createWebhookFor(post)

    const response = await hook(created.webhook_token, '{"event":"push"}')
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ accepted: true, trigger_id: created.id })

    const pending = harness.runtime.inboxWatcher.getPending()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.content).toContain('external callback')
    expect(pending[0]?.content).toMatch(/UNTRUSTED EXTERNAL DATA|不可信外部数据/)
    expect(pending[0]?.content).toContain('event')
    expect(pending[0]?.content).toContain('push')
  })

  it('also accepts the token from X-Coworker-Trigger-Token', async () => {
    const { harness, post, app } = await boot({ explicitCommunicationToken: true })
    const created = await createWebhookFor(post)
    const response = await app.request('/api/triggers/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'x-coworker-trigger-token': created.webhook_token,
      },
      body: 'header token',
    })
    expect(response.status).toBe(202)
    expect(harness.runtime.inboxWatcher.size).toBe(1)
  })

  it('wakes a sprite runtime and returns 404 as soon as the sprite is archived', async () => {
    const { sprites, post, hook } = await boot({ explicitCommunicationToken: true })
    const created = await post('/api/admin/sprites', {
      name: 'Hook Keeper',
      role: 'Receives callbacks',
      sprite_id: 'spr_hook',
    })
    expect(created.status).toBe(201)
    const sprite = sprites.get('spr_hook')!
    expect(sprite.webhookTriggerSource).not.toBeNull()
    sprite.runtime.triggerEngine!.start()
    cleanups.push(() => sprite.runtime.triggerEngine?.stop())

    const webhook = await createWebhookFor(post, '/api/admin/alarms?sprite=spr_hook', {
      kind: 'webhook',
      label: 'sprite-ci',
    })
    const response = await hook(webhook.webhook_token, 'sprite payload')
    expect(response.status).toBe(202)
    expect((await response.json()) as { trigger_id: string }).toEqual({
      accepted: true,
      trigger_id: webhook.id,
    })
    expect(sprite.runtime.inboxWatcher.getPending()).toHaveLength(1)

    const archived = await post('/api/admin/sprites/spr_hook/archive')
    expect(archived.status).toBe(200)
    expect(sprites.get('spr_hook')).toBeNull()
    const afterArchive = await hook(webhook.webhook_token, 'sprite payload')
    expect(afterArchive.status).toBe(404)
    expect(await afterArchive.json()).toEqual({ detail: 'Not Found' })
  })

  it('filters by payload pattern and rate-limits each token', async () => {
    const { harness, post, hook } = await boot()
    const filtered = await createWebhookFor(post, '/api/admin/alarms', {
      kind: 'webhook',
      payload_pattern: 'deploy',
    })
    const skipped = await hook(filtered.webhook_token, 'something else')
    expect(skipped.status).toBe(200)
    expect(await skipped.json()).toEqual({ accepted: false, filtered: true })
    expect(harness.runtime.inboxWatcher.size).toBe(0)

    const accepted = await hook(filtered.webhook_token, 'PLEASE DEPLOY')
    expect(accepted.status).toBe(202)
    expect(harness.runtime.inboxWatcher.size).toBe(1)

    const limited = await createWebhookFor(post)
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await hook(limited.webhook_token, `event ${attempt}`)
      expect(response.status).toBe(202)
    }
    const rejected = await hook(limited.webhook_token, 'too many')
    expect(rejected.status).toBe(429)
    expect(await rejected.json()).toEqual({ detail: 'Rate limit exceeded' })
  })

  it('rejects an oversized body with 413', async () => {
    const previous = process.env['TRIGGER__WEBHOOK_MAX_BODY_BYTES']
    process.env['TRIGGER__WEBHOOK_MAX_BODY_BYTES'] = '32'
    try {
      const { post, hook } = await boot()
      const created = await createWebhookFor(post)
      const response = await hook(created.webhook_token, 'x'.repeat(64))
      expect(response.status).toBe(413)
      expect(await response.json()).toEqual({ detail: 'Payload Too Large' })
    } finally {
      if (previous === undefined) delete process.env['TRIGGER__WEBHOOK_MAX_BODY_BYTES']
      else process.env['TRIGGER__WEBHOOK_MAX_BODY_BYTES'] = previous
    }
  })

  it('rejects creation and routing when TRIGGER__ENABLE_WEBHOOK=false', async () => {
    const previous = process.env['TRIGGER__ENABLE_WEBHOOK']
    process.env['TRIGGER__ENABLE_WEBHOOK'] = 'false'
    try {
      const { harness, post, hook } = await boot()
      expect(harness.runtime.webhookTriggerSource).toBeNull()

      const denied = await post('/api/admin/alarms', {
        message: 'disabled hook',
        trigger: { kind: 'webhook' },
      })
      expect(denied.status).toBe(422)
      const detail = String(((await denied.json()) as { detail: string }).detail)
      expect(detail).toContain('webhook')
      expect(detail).toContain('TRIGGER__ENABLE_')

      const routed = await hook('whk_not-a-real-token', 'payload')
      expect(routed.status).toBe(404)
      expect(await routed.json()).toEqual({ detail: 'Not Found' })
    } finally {
      if (previous === undefined) delete process.env['TRIGGER__ENABLE_WEBHOOK']
      else process.env['TRIGGER__ENABLE_WEBHOOK'] = previous
    }
  })
})
