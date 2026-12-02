import { afterEach, describe, expect, it } from 'vitest'
import {
  CommunicationTokenRegistry,
  MockLLMProvider,
  readSpriteWebChatParticipants,
  SpriteManager,
  spriteParticipantId,
} from '@coworker/core'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

describe('Web Chat sprite directory and direct messages', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function boot(options: { withSprites?: boolean; explicit?: boolean } = {}) {
    const harness = await createHarness({
      adminToken: 'adm-tok',
      ...(options.explicit
        ? { tokens: new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: true }) }
        : {}),
    })
    cleanups.push(() => harness.close())
    harness.brain.registerProvider(new MockLLMProvider('alt', 'a1', () => 'ok', { models: ['a1'] }))
    let sprites: SpriteManager | undefined
    if (options.withSprites !== false) {
      sprites = new SpriteManager({
        dataDir: harness.config.dataDir,
        brain: harness.brain,
        memory: harness.memory,
        workspaceRoot: harness.tmp,
        hostName: 'Aster',
        maxActiveSprites: 10,
        startLoops: false,
        messaging: {
          mainInbox: harness.runtime.inboxWatcher,
          external: {
            send: async () => 'sent',
            supportsMessageExtra: () => true,
          },
        },
      })
      cleanups.push(async () => sprites?.stopAll())
    }
    const app = mountApp(harness, sprites ? { sprites } : {})
    const request = (
      method: string,
      pathname: string,
      body?: unknown,
      headers: Record<string, string> = ADMIN,
    ) =>
      app.request(pathname, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    return { harness, sprites, app, request }
  }

  it('lists non-archived sprites for Web Chat with active first and sleeping next', async () => {
    const { sprites, request } = await boot({ explicit: true })
    const active = sprites!.create({ name: 'Active', role: 'On duty' })
    const sleeping = sprites!.create({ name: 'Sleeping', role: 'Resting' })
    const archived = sprites!.create({ name: 'Archived', role: 'Gone' })
    await sprites!.archive(archived.manifest.id)
    sleeping.runtime.state.is_sleeping = true

    const unauthorized = await request('GET', '/api/chat/sprites', undefined, {})
    expect(unauthorized.status).toBe(401)
    const response = await request('GET', '/api/chat/sprites', undefined, {
      authorization: 'Bearer comm-tok',
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      sprites: Array<Record<string, unknown>>
    }
    expect(body.sprites).toHaveLength(2)
    expect(body.sprites[0]).toMatchObject({
      id: active.manifest.id,
      name: 'Active',
      role: 'On duty',
      status: 'active',
      thinking: false,
    })
    expect(body.sprites[1]).toMatchObject({ id: sleeping.manifest.id, status: 'sleeping' })
  })

  it('queues a direct Web Chat message with a normalized conversation and target', async () => {
    const { harness, sprites, request } = await boot()
    const sprite = sprites!.create({ name: 'Atlas', role: 'Keeps records' })
    const id = sprite.manifest.id

    const response = await request('POST', '/messages', {
      sender_id: 'w:alice',
      content: 'hello atlas',
      target: spriteParticipantId(id),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      status: 'queued',
      sender_id: 'w:alice',
      conversation_id: spriteParticipantId(id),
      target: spriteParticipantId(id),
    })
    expect(readSpriteWebChatParticipants(harness.config.dataDir, id)).toEqual(['w:alice'])
    const pending = sprite.runtime.inboxWatcher.getPending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      participant_id: 'w:alice',
      content: 'hello atlas',
      conversation_id: spriteParticipantId(id),
      source: 'web_chat',
    })
  })

  it('keeps an explicit conversation_id and rejects invalid targets and senders', async () => {
    const { sprites, request } = await boot()
    const sprite = sprites!.create({ name: 'Atlas' })
    const id = sprite.manifest.id

    const explicit = await request('POST', '/messages', {
      sender_id: 'w:alice',
      content: 'thread',
      target: spriteParticipantId(id),
      conversation_id: 'thread-7',
    })
    expect(explicit.status).toBe(200)
    expect(((await explicit.json()) as Record<string, unknown>)['conversation_id']).toBe('thread-7')

    expect(
      (
        await request('POST', '/messages', {
          sender_id: 'w:alice',
          content: 'x',
          target: 'bubble:x',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request('POST', '/messages', {
          sender_id: 'main',
          content: 'x',
          target: spriteParticipantId(id),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request('POST', '/messages', {
          sender_id: 'w:alice',
          content: 'x',
          target: 'sprite:spr_missing',
        })
      ).status,
    ).toBe(404)
  })

  it('returns 409 for an archived sprite and 422 for a Desktop envelope target', async () => {
    const { sprites, request } = await boot()
    const sprite = sprites!.create({ name: 'Atlas' })
    await sprites!.archive(sprite.manifest.id)
    const archived = await request('POST', '/messages', {
      sender_id: 'w:alice',
      content: 'x',
      target: spriteParticipantId(sprite.manifest.id),
    })
    expect(archived.status).toBe(409)

    const live = sprites!.create({ name: 'Live' })
    const desktop = await request(
      'POST',
      '/messages',
      {
        sender_id: 'coworker-desktop:d:alice:abc',
        content: 'x',
        target: spriteParticipantId(live.manifest.id),
        protocol_version: 1,
        message_id: 'm1',
        type: 'desktop.thread.event',
        payload: {},
      },
      { ...ADMIN, authorization: 'Bearer comm-tok' },
    )
    expect(desktop.status).toBe(422)
  })

  it('switches a sprite model through POST /switch_model with sprite_id', async () => {
    const { harness, sprites, request } = await boot()
    const sprite = sprites!.create({ name: 'Atlas' })
    const response = await request('POST', '/switch_model', {
      provider: 'alt',
      model_id: 'a1',
      sprite_id: sprite.manifest.id,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      status: 'switched',
      sprite_id: sprite.manifest.id,
      provider: 'alt',
      model_id: 'a1',
      active_changed: true,
    })
    expect(sprites!.getManifest(sprite.manifest.id)).toMatchObject({ provider: 'alt', model: 'a1' })
    // The main line itself did not change.
    expect(harness.brain.currentProvider).toBe('mock')
  })
})

describe('admin sprite model routes', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function boot() {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    harness.brain.registerProvider(new MockLLMProvider('alt', 'a1', () => 'ok', { models: ['a1'] }))
    const sprites = new SpriteManager({
      dataDir: harness.config.dataDir,
      brain: harness.brain,
      memory: harness.memory,
      workspaceRoot: harness.tmp,
      hostName: 'Aster',
      maxActiveSprites: 10,
      startLoops: false,
    })
    cleanups.push(async () => sprites.stopAll())
    const app = mountApp(harness, { sprites })
    const request = (method: string, pathname: string, body?: unknown) =>
      app.request(pathname, {
        method,
        headers: ADMIN,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    return { harness, sprites, request }
  }

  it('reads, switches, and updates a sprite model view', async () => {
    const { harness, sprites, request } = await boot()
    const sprite = sprites.create({ name: 'Atlas', role: 'Keeps records' })
    const id = sprite.manifest.id

    const view = await request('GET', `/api/admin/model?sprite=${id}`)
    expect(view.status).toBe(200)
    expect(await view.json()).toMatchObject({
      subject: spriteParticipantId(id),
      sprite: { id, name: 'Atlas', status: 'active' },
      active: { provider: 'mock', model: 'm1' },
      configured: { provider: '', model: '', thinking_effort: null },
      inherits_model: true,
      inherits_thinking_effort: true,
      thinking_effort: null,
      host_active: { provider: 'mock', model: 'm1' },
      providers: ['mock', 'alt'],
    })

    const switched = await request('POST', `/api/admin/model/switch?sprite=${id}`, {
      provider: 'alt',
      model_id: 'a1',
    })
    expect(switched.status).toBe(200)
    const switchedBody = (await switched.json()) as Record<string, unknown>
    expect(switchedBody).toMatchObject({
      active: { provider: 'alt', model: 'a1' },
      configured: { provider: 'alt', model: 'a1' },
      inherits_model: false,
      active_changed: true,
      status: 'switched',
    })
    expect(sprite.runtime.brain.currentProvider).toBe('alt')

    const effort = await request('PATCH', `/api/admin/model?sprite=${id}`, {
      thinking_effort: 'high',
    })
    expect(effort.status).toBe(200)
    expect(await effort.json()).toMatchObject({
      thinking_effort: 'high',
      configured: { thinking_effort: 'high' },
      inherits_thinking_effort: false,
    })

    const reset = await request('POST', `/api/admin/model/switch?sprite=${id}`, {
      provider: '',
      model_id: '',
    })
    expect(reset.status).toBe(200)
    expect(await reset.json()).toMatchObject({
      active: { provider: harness.brain.currentProvider, model: harness.brain.currentModel },
      inherits_model: true,
    })

    // The sprite PATCH route also accepts provider/model/thinking_effort.
    const patched = await request('PATCH', `/api/admin/sprites/${id}`, {
      provider: 'alt',
      model: 'a1',
      thinking_effort: 'low',
    })
    expect(patched.status).toBe(200)
    expect(sprites.getManifest(id)).toMatchObject({
      provider: 'alt',
      model: 'a1',
      thinking_effort: 'low',
    })
  })

  it('answers 404 for a missing sprite and refuses an unknown provider', async () => {
    const { sprites, request } = await boot()
    expect((await request('GET', '/api/admin/model?sprite=spr_missing')).status).toBe(404)
    const sprite = sprites.create({ name: 'Atlas' })
    const bad = await request('POST', `/api/admin/model/switch?sprite=${sprite.manifest.id}`, {
      provider: 'nope',
      model_id: 'x',
    })
    expect(bad.status).toBe(400)
    expect(sprites.getManifest(sprite.manifest.id)?.provider).toBe('')
  })
})
