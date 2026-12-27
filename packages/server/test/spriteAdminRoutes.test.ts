import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ChannelAccessPolicy, ChannelRegistry, ChannelTrafficStore } from '@coworker/channels'
import {
  BubbleManager,
  deliverSpriteToExternal,
  makeSpriteManifest,
  SpriteManager,
  TICK_TAG,
  UsageStatsStore,
} from '@coworker/core'
import { createHarness, mountApp, waitFor } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

describe('admin sprite API', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function boot(options: { hostName?: string; startLoops?: boolean } = {}) {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const bubbles = new BubbleManager()
    const sprites = new SpriteManager({
      dataDir: harness.config.dataDir,
      brain: harness.brain,
      memory: harness.memory,
      workspaceRoot: harness.tmp,
      hostName: options.hostName ?? 'Main',
      maxActiveSprites: 10,
      startLoops: options.startLoops ?? false,
      messaging: {
        mainInbox: harness.runtime.inboxWatcher,
        external: {
          send: async () => 'sent',
          supportsMessageExtra: () => false,
        },
      },
    })
    cleanups.push(async () => sprites.stopAll())
    const app = mountApp(harness, { bubbles, sprites })
    const request = (method: string, pathname: string, body?: unknown) =>
      app.request(pathname, {
        method,
        headers: ADMIN,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const get = (pathname: string) => request('GET', pathname)
    const post = (pathname: string, body?: unknown) => request('POST', pathname, body)
    return { harness, bubbles, sprites, app, request, get, post }
  }

  function createBubble(bubbles: BubbleManager): {
    id: string
    participant_id: string
  } {
    const bubble = bubbles.store.create({
      goal: 'research the reef',
      forkedContext: [],
      maxCycles: 2,
    })
    if (typeof bubble === 'string') throw new Error(bubble)
    bubble.status = 'done'
    bubble.result = 'reef findings'
    bubble.palaces = ['ocean']
    bubble.inner_messages = [
      { role: 'assistant', content: 'inner reef finding', timestamp: new Date().toISOString() },
    ]
    bubbles.store.markDone(bubble)
    return bubble
  }

  function spriteLogFile(
    harness: Awaited<ReturnType<typeof createHarness>>,
    spriteId: string,
  ): string {
    return path.join(harness.config.dataDir, 'sprites', spriteId, 'logs', 'interactions.jsonl')
  }

  it('protects every sprite route with the administrator token', async () => {
    const { app } = await boot()
    const missing = await app.request('/api/admin/sprites')
    expect(missing.status).toBe(401)
    const wrong = await app.request('/api/admin/sprites', {
      headers: { authorization: 'Bearer wrong' },
    })
    expect(wrong.status).toBe(403)
    const allowed = await app.request('/api/admin/sprites', { headers: ADMIN })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({ sprites: [] })
  })

  it('creates and lists sprites with runtime summaries', async () => {
    const { get, post } = await boot()

    const badId = await post('/api/admin/sprites', {
      name: 'Bad',
      role: 'invalid id',
      sprite_id: '../escape',
    })
    expect(badId.status).toBe(400)

    const noName = await post('/api/admin/sprites', { role: 'missing name' })
    expect(noName.status).toBe(400)
    const noRole = await post('/api/admin/sprites', { name: 'Nameless' })
    expect(noRole.status).toBe(400)

    const control = await post('/api/admin/sprites', {
      name: 'Control Probe',
      role: 'must never control the host',
      authorized_participants: ['openai:control'],
    })
    expect(control.status).toBe(400)
    expect(String(((await control.json()) as { detail: string }).detail)).toContain(
      'openai:control',
    )

    const created = await post('/api/admin/sprites', {
      name: 'Reef Watcher',
      role: 'Tracks reef conditions',
      sprite_id: 'spr_reef',
      system_prompt_overlay: 'Cite measurements.',
      palaces: ['ocean'],
      authorized_participants: ['wecom:group:reef'],
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as {
      sprite: {
        manifest: Record<string, unknown>
        runtime: Record<string, unknown>
      }
    }
    expect(body.sprite.manifest).toMatchObject({
      id: 'spr_reef',
      name: 'Reef Watcher',
      role: 'Tracks reef conditions',
      status: 'active',
      system_prompt_overlay: 'Cite measurements.',
      palaces: ['ocean'],
      authorized_participants: ['wecom:group:reef'],
    })
    expect(body.sprite.runtime).toMatchObject({
      status: 'active',
      loaded: true,
      active_bubbles: 0,
      task_count: 0,
      alarm_count: 0,
      short_term_messages: 0,
      memory_tree_nodes: 0,
      cycle_count: 0,
      current_provider: 'mock',
      current_model: 'm1',
    })
    // The summary is mirrored at the top level for direct callers.
    expect(body.sprite).toMatchObject({
      active_bubbles: 0,
      current_provider: 'mock',
    })

    const duplicate = await post('/api/admin/sprites', {
      name: 'Reef Watcher 2',
      role: 'duplicate id',
      sprite_id: 'spr_reef',
    })
    expect(duplicate.status).toBe(409)

    const list = (await (await get('/api/admin/sprites')).json()) as {
      sprites: Array<{ manifest: Record<string, unknown>; runtime: Record<string, unknown> }>
    }
    expect(list.sprites).toHaveLength(1)
    expect(list.sprites[0]!.manifest['id']).toBe('spr_reef')

    const overview = (await (await get('/api/admin/overview')).json()) as {
      counts: Record<string, number>
    }
    expect(overview.counts['active_sprites']).toBe(1)

    const invalid = await get('/api/admin/sprites/../bad')
    expect([400, 404]).toContain(invalid.status)
    const unknown = await get('/api/admin/sprites/spr_missing')
    expect(unknown.status).toBe(404)
  })

  it('promotes a bubble from the admin console and links both records', async () => {
    const { bubbles, get, post } = await boot()
    const bubble = createBubble(bubbles)

    const promoted = await post(`/api/admin/bubbles/${bubble.id}/promote`, {
      name: 'Reef Diver',
      role: 'Explores reefs',
      system_prompt_overlay: 'Keep field notes.',
      palaces: ['reef'],
    })
    expect(promoted.status).toBe(200)
    const body = (await promoted.json()) as {
      sprite: { manifest: Record<string, unknown> }
      bubble: Record<string, unknown>
    }
    expect(body.bubble).toMatchObject({
      id: bubble.id,
      status: 'promoted',
      promoted_sprite_id: body.sprite.manifest['id'],
    })
    expect(body.sprite.manifest).toMatchObject({
      name: 'Reef Diver',
      role: 'Explores reefs',
      palaces: ['ocean', 'reef'],
      promoted_from_bubble_id: bubble.id,
    })

    const detail = (await (
      await get(`/api/admin/sprites/${String(body.sprite.manifest['id'])}`)
    ).json()) as { sprite: Record<string, unknown> }
    expect(detail.sprite).toHaveProperty('short_term')
    expect(detail.sprite).toHaveProperty('tasks')
    expect(detail.sprite).toHaveProperty('alarms')
    expect(detail.sprite).toHaveProperty('bubbles')

    const again = await post(`/api/admin/bubbles/${bubble.id}/promote`, {
      name: 'Second Diver',
      role: 'Must fail',
    })
    expect(again.status).toBe(409)

    const unknown = await post('/api/admin/bubbles/bbl_missing/promote', {
      name: 'Nobody',
      role: 'Must fail',
    })
    expect(unknown.status).toBe(404)
    const malformed = await post('/api/admin/bubbles/not%20a%20bubble/promote', {
      name: 'Nobody',
      role: 'Must fail',
    })
    expect(malformed.status).toBe(400)
  })

  it('authorizes external participants and archives safely', async () => {
    const { harness, get, post } = await boot()
    const created = await post('/api/admin/sprites', {
      name: 'Courier',
      role: 'Carries messages',
      sprite_id: 'spr_courier',
    })
    expect(created.status).toBe(201)
    // The retired local direct-chat routes are gone; Web Chat is the only
    // foreground path a caretaker uses to talk to a sprite.
    expect((await get('/api/admin/sprites/spr_courier/messages')).status).toBe(404)
    expect((await post('/api/admin/sprites/spr_courier/messages', { content: 'hi' })).status).toBe(
      404,
    )

    const grant = await post('/api/admin/sprites/spr_courier/authorize', {
      action: 'grant',
      participant_id: 'wecom:group:courier',
    })
    expect(grant.status).toBe(200)
    expect(
      ((await grant.json()) as { sprite: { manifest: Record<string, unknown> } }).sprite.manifest[
        'authorized_participants'
      ],
    ).toEqual(['wecom:group:courier'])
    const revoke = await post('/api/admin/sprites/spr_courier/authorize', {
      action: 'revoke',
      participant_id: 'wecom:group:courier',
    })
    expect(revoke.status).toBe(200)
    expect(
      ((await revoke.json()) as { sprite: { manifest: Record<string, unknown> } }).sprite.manifest[
        'authorized_participants'
      ],
    ).toEqual([])
    const control = await post('/api/admin/sprites/spr_courier/authorize', {
      action: 'grant',
      participant_id: 'weixin:control',
    })
    expect(control.status).toBe(400)
    // The refusal carries a stable code, so the console words it in its own language.
    const controlBody = (await control.json()) as { detail: string; code: string; params: unknown }
    expect(controlBody.detail).toContain('weixin:control')
    expect(controlBody.code).toBe('api.admin.sprite_authorize_control')
    expect(controlBody.params).toEqual({ participant: 'weixin:control' })
    const invalidAction = await post('/api/admin/sprites/spr_courier/authorize', {
      action: 'allow',
      participant_id: 'wecom:group:courier',
    })
    expect(invalidAction.status).toBe(400)

    mkdirSync(path.dirname(spriteLogFile(harness, 'spr_courier')), { recursive: true })
    writeFileSync(
      spriteLogFile(harness, 'spr_courier'),
      `${JSON.stringify({
        seq: 0,
        ts: new Date().toISOString(),
        type: 'message_in',
        participant_id: 'wecom:group:courier',
        source: 'wecom',
        content: 'logged inbound message',
      })}\n`,
      'utf8',
    )
    const logs = (await (await get('/api/admin/sprites/spr_courier/logs')).json()) as {
      entries: Array<Record<string, unknown>>
    }
    expect(logs.entries).toHaveLength(1)
    expect(logs.entries[0]!['preview']).toContain('logged inbound message')

    const archived = await post('/api/admin/sprites/spr_courier/archive')
    expect(archived.status).toBe(200)
    expect(
      ((await archived.json()) as { sprite: { manifest: Record<string, unknown> } }).sprite
        .manifest['status'],
    ).toBe('archived')
    const duplicateArchive = await post('/api/admin/sprites/spr_courier/archive')
    expect(duplicateArchive.status).toBe(409)

    const archivedLogs = await get('/api/admin/sprites/spr_courier/logs')
    expect(archivedLogs.status).toBe(200)

    const unarchived = await post('/api/admin/sprites/spr_courier/unarchive')
    expect(unarchived.status).toBe(200)
    const unarchiveAgain = await post('/api/admin/sprites/spr_courier/unarchive')
    expect(unarchiveAgain.status).toBe(409)
  })

  it('wakes a passively sleeping sprite for one more round with a single heartbeat', async () => {
    const { post, sprites } = await boot({ startLoops: true })
    const created = await post('/api/admin/sprites', {
      name: 'Night Owl',
      role: 'Watches the queue overnight',
      sprite_id: 'spr_owl',
    })
    expect(created.status).toBe(201)
    const handle = sprites.get('spr_owl')
    expect(handle).not.toBeNull()
    // Passive sprites park in a rest that costs no model calls.
    expect(await waitFor(() => handle!.runtime.state.is_sleeping, 5_000)).toBe(true)
    expect(handle!.runtime.state.cycle_count).toBe(0)
    expect(handle!.runtime.shortTerm.all()).toHaveLength(0)

    const resumed = await post('/api/admin/sprites/spr_owl/resume')
    expect(resumed.status).toBe(200)
    expect(await resumed.json()).toMatchObject({ resumed: true })
    // Like the main line's resume, the click wakes the loop with one heartbeat
    // tick and queues no message the sprite would have to answer.
    expect(
      await waitFor(
        () => handle!.runtime.shortTerm.all().some((message) => message.source === 'tick'),
        5_000,
      ),
    ).toBe(true)
    expect(
      handle!.runtime.shortTerm.all().find((message) => message.source === 'tick'),
    ).toMatchObject({ role: 'user', content: `<${TICK_TAG}>` })
    expect(await waitFor(() => handle!.runtime.state.cycle_count > 0, 5_000)).toBe(true)
    expect(handle!.runtime.shortTerm.all().some((message) => message.source === 'system')).toBe(
      false,
    )
    // One click, one round: the heartbeat is not repeated, and the sprite rests again.
    expect(
      handle!.runtime.shortTerm.all().filter((message) => message.source === 'tick'),
    ).toHaveLength(1)
    expect(await waitFor(() => handle!.runtime.state.is_sleeping, 5_000)).toBe(true)

    const unknown = await post('/api/admin/sprites/spr_missing/resume')
    expect(unknown.status).toBe(404)

    expect((await post('/api/admin/sprites/spr_owl/archive')).status).toBe(200)
    const archived = await post('/api/admin/sprites/spr_owl/resume')
    expect(archived.status).toBe(409)
    expect(await archived.json()).toMatchObject({ code: 'api.admin.sprite_archived' })
  })

  it('refuses a name that collides with a sibling or with the main line, with a stable code', async () => {
    const { post } = await boot({ hostName: 'Aster' })
    const first = await post('/api/admin/sprites', {
      name: 'Reef Watcher',
      role: 'Tracks reef conditions',
      sprite_id: 'spr_reef',
    })
    expect(first.status).toBe(201)

    const duplicate = await post('/api/admin/sprites', {
      name: '  reef watcher ',
      role: 'A second one',
    })
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({
      code: 'sprite.name_taken',
      params: { name: 'reef watcher', names: 'Reef Watcher' },
    })

    const host = await post('/api/admin/sprites', { name: 'aster', role: 'The host itself' })
    expect(host.status).toBe(409)
    expect(await host.json()).toMatchObject({ code: 'sprite.name_is_host' })

    const address = await post('/api/admin/sprites', { name: 'main', role: 'An address' })
    expect(address.status).toBe(400)
    expect(await address.json()).toMatchObject({ code: 'sprite.name_reserved' })

    const brokenTemplate = await post('/api/admin/sprites', {
      name: 'Lantern Keeper',
      role: 'Keeps the light',
      prompt_template: '{{IDENTITY}}',
    })
    expect(brokenTemplate.status).toBe(400)
    expect(await brokenTemplate.json()).toMatchObject({
      code: 'sprite.prompt_template_invalid',
      params: { code: 'missing_variable', variable: 'GUIDELINES' },
    })
  })

  it('creates a sprite with a name meaning and its own prompt template', async () => {
    const { get, post } = await boot()
    const created = await post('/api/admin/sprites', {
      name: 'Athena',
      name_meaning: 'goddess of wisdom',
      role: 'Keeps the archive',
      sprite_id: 'spr_athena',
      system_prompt_overlay: 'Cite measurements.',
      prompt_template: '{{IDENTITY}}\n\n{{LANGUAGE_POLICY}}\n\n{{GUIDELINES}}',
    })
    expect(created.status).toBe(201)
    const manifest = ((await created.json()) as { sprite: { manifest: unknown } }).sprite
      .manifest as Record<string, unknown>
    expect(manifest).toMatchObject({
      version: 2,
      name_meaning: 'goddess of wisdom',
      prompt_template: '{{IDENTITY}}\n\n{{LANGUAGE_POLICY}}\n\n{{GUIDELINES}}',
      bound_participants: [],
    })

    const prompt = (await (await get('/api/admin/sprites/spr_athena/system-prompt')).json()) as {
      template: string
      rendered: string
      default_template: string
      variables: string[]
      mandatory_variables: string[]
      custom: boolean
      section_previews: Array<{ name: string; available: boolean }>
    }
    expect(prompt.custom).toBe(true)
    expect(prompt.template).toBe(manifest['prompt_template'])
    // The manager is not started with loops, but the runtime exists: the
    // prompt is rendered in the template's order.
    expect(prompt.rendered.startsWith('[IDENTITY]')).toBe(true)
    expect(prompt.variables[0]).toBe('OVERLAY')
    expect(prompt.mandatory_variables).toEqual(['IDENTITY', 'GUIDELINES', 'LANGUAGE_POLICY'])
    expect(prompt.default_template.startsWith('{{OVERLAY}}')).toBe(true)
    expect(prompt.section_previews.map((section) => section.name)).toContain('AUTHORIZATION')
  })

  it('updates identity and prompt of an existing sprite', async () => {
    const { get, request, post } = await boot({ hostName: 'Aster' })
    await post('/api/admin/sprites', {
      name: 'Athena',
      role: 'Keeps the archive',
      sprite_id: 'spr_athena',
      system_prompt_overlay: 'Cite measurements.',
    })
    const patch = (pathname: string, body: unknown) => request('PATCH', pathname, body)
    const put = (pathname: string, body: unknown) => request('PUT', pathname, body)

    const renamed = await patch('/api/admin/sprites/spr_athena', {
      name_meaning: 'the torch',
      role: 'Maps the unknown',
    })
    expect(renamed.status).toBe(200)
    expect(
      ((await renamed.json()) as { sprite: { manifest: Record<string, unknown> } }).sprite.manifest,
    ).toMatchObject({ name_meaning: 'the torch', role: 'Maps the unknown' })

    const hostName = await patch('/api/admin/sprites/spr_athena', { name: 'Aster' })
    expect(hostName.status).toBe(409)
    expect(await hostName.json()).toMatchObject({ code: 'sprite.name_is_host' })
    const missing = await patch('/api/admin/sprites/spr_missing', { role: 'nobody' })
    expect(missing.status).toBe(404)

    const identity = (await (await get('/api/admin/sprites/spr_athena/identity')).json()) as {
      name: string
      name_meaning: string
      role: string
      personality: string
    }
    expect(identity).toMatchObject({
      name: 'Athena',
      name_meaning: 'the torch',
      role: 'Maps the unknown',
    })

    const tempered = await put('/api/admin/sprites/spr_athena/identity', {
      personality: 'Calm and exact.',
    })
    expect(tempered.status).toBe(200)
    expect(((await tempered.json()) as { personality: string }).personality).toBe('Calm and exact.')
    const promptAfterIdentity = await get('/api/admin/sprites/spr_athena/system-prompt')
    expect(String(((await promptAfterIdentity.json()) as { rendered: string }).rendered)).toContain(
      'Calm and exact.',
    )

    const template = await put('/api/admin/sprites/spr_athena/system-prompt', {
      template: '{{GUIDELINES}}\n\n{{IDENTITY}}\n\n{{LANGUAGE_POLICY}}',
    })
    expect(template.status).toBe(200)
    const rendered = (
      (await (await get('/api/admin/sprites/spr_athena/system-prompt')).json()) as {
        rendered: string
      }
    ).rendered
    expect(rendered.startsWith('[GUIDELINES]')).toBe(true)

    const rejected = await put('/api/admin/sprites/spr_athena/system-prompt', {
      template: '{{IDENTITY}}',
    })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ code: 'sprite.prompt_template_invalid' })

    // An empty template returns the sprite to the default layout, which opens
    // with the overlay.
    const reset = await put('/api/admin/sprites/spr_athena/system-prompt', { template: '' })
    expect(reset.status).toBe(200)
    const afterReset = (await (
      await get('/api/admin/sprites/spr_athena/system-prompt')
    ).json()) as {
      rendered: string
      custom: boolean
    }
    expect(afterReset.custom).toBe(false)
    expect(afterReset.rendered.startsWith('Cite measurements.')).toBe(true)
  })

  it('hands a conversation to a sprite and takes it back, with stable refusal codes', async () => {
    const { get, post, sprites } = await boot()
    await post('/api/admin/sprites', {
      name: 'Reef Watcher',
      role: 'Tracks reef conditions',
      sprite_id: 'spr_reef',
    })
    await post('/api/admin/sprites', {
      name: 'Lantern Keeper',
      role: 'Keeps the light',
      sprite_id: 'spr_lantern',
    })
    const manifest = () => sprites.getManifest('spr_reef')!
    const bob = { participant_id: 'wecom:single:bob', conversation_id: 'bob-1' }

    const missingParticipant = await post('/api/admin/sprites/spr_reef/transfer', {
      conversation_id: 'bob-1',
    })
    expect(missingParticipant.status).toBe(400)
    const control = await post('/api/admin/sprites/spr_reef/transfer', {
      participant_id: 'openai:control',
    })
    expect(control.status).toBe(400)
    expect(await control.json()).toMatchObject({ code: 'sprite.transfer_forbidden_address' })
    const unknown = await post('/api/admin/sprites/spr_missing/transfer', bob)
    expect(unknown.status).toBe(404)

    const transferred = await post('/api/admin/sprites/spr_reef/transfer', {
      ...bob,
      handover_note: 'Bob asks about the bleaching.',
    })
    expect(transferred.status).toBe(200)
    const transferredManifest = (
      (await transferred.json()) as { sprite: { manifest: { bound_participants: unknown[] } } }
    ).sprite.manifest
    expect(transferredManifest.bound_participants).toEqual([
      expect.objectContaining({ participant_id: bob.participant_id, conversation_id: 'bob-1' }),
    ])
    expect(manifest().bound_participants).toHaveLength(1)
    // The handover note reached the sprite.
    expect(
      sprites
        .get('spr_reef')!
        .runtime.inboxWatcher.getPending()
        .map((event) => event.content)[0],
    ).toContain('Bob asks about the bleaching.')

    // The detail view shows the conversation, so the caretaker can take it back.
    const detail = (await (await get('/api/admin/sprites/spr_reef')).json()) as {
      sprite: { manifest: { bound_participants: unknown[] } }
    }
    expect(detail.sprite.manifest.bound_participants).toHaveLength(1)

    // Another sprite cannot take the same conversation.
    const clash = await post('/api/admin/sprites/spr_lantern/transfer', bob)
    expect(clash.status).toBe(409)
    expect(await clash.json()).toMatchObject({
      code: 'sprite.transfer_other_sprite',
      params: expect.objectContaining({ name: 'Reef Watcher', sprite: 'sprite:spr_reef' }),
    })

    const released = await post('/api/admin/sprites/spr_reef/release', bob)
    expect(released.status).toBe(200)
    expect(manifest().bound_participants).toEqual([])
    // Taking back what was never handed over changes nothing and succeeds.
    const again = await post('/api/admin/sprites/spr_reef/release', bob)
    expect(again.status).toBe(200)
  })

  it('serves Runtime and MemoryCenter routes per sprite, and keeps archived sprites read-only', async () => {
    const { harness, sprites, request, get, post } = await boot()
    const created = await post('/api/admin/sprites', {
      sprite_id: 'spr_atlas',
      name: 'Atlas',
      role: 'Maps everything',
      system_prompt_overlay: 'Be concise.',
    })
    expect(created.status).toBe(201)

    // Tasks & alarms isolate cleanly from the main line.
    const spriteTask = await post('/api/admin/tasks?sprite=spr_atlas', {
      description: 'Survey the north ridge',
      details: 'Log coordinates',
    })
    expect(spriteTask.status).toBe(200)
    const createdTask = (await spriteTask.json()) as { id: string }
    const patchedTask = await request(
      'PATCH',
      `/api/admin/tasks/${createdTask.id}?sprite=spr_atlas`,
      {
        status: 'completed',
      },
    )
    expect(patchedTask.status).toBe(200)
    expect(
      ((await (await get('/api/admin/tasks?sprite=spr_atlas')).json()) as { tasks: unknown[] })
        .tasks,
    ).toHaveLength(1)
    expect(
      ((await (await get('/api/admin/tasks')).json()) as { tasks: unknown[] }).tasks,
    ).toHaveLength(0)

    const alarmAt = new Date(Date.now() + 3_600_000).toISOString()
    const spriteAlarm = await post('/api/admin/alarms?sprite=spr_atlas', {
      trigger_at: alarmAt,
      message: 'Check compass',
    })
    expect(spriteAlarm.status).toBe(200)
    expect(
      ((await (await get('/api/admin/alarms?sprite=spr_atlas')).json()) as { alarms: unknown[] })
        .alarms,
    ).toHaveLength(1)
    expect(
      ((await (await get('/api/admin/alarms')).json()) as { alarms: unknown[] }).alarms,
    ).toHaveLength(0)

    // Short-term memory & pinned context.
    const handle = sprites.get('spr_atlas')!
    handle.runtime.shortTerm.append({
      role: 'user',
      content: '[来自主线][main]的消息:\nChart the pass.',
      source: 'main',
    })
    const pinned = await post('/api/admin/memory/pinned?sprite=spr_atlas', {
      label: 'Compass',
      content: 'North is up',
    })
    expect(pinned.status).toBe(201)
    const st = (await (await get('/api/admin/memory/short-term?sprite=spr_atlas')).json()) as {
      messages: Array<{ source: string | null }>
      pinned_items: Array<{ label: string }>
      archived: boolean
    }
    expect(st.archived).toBe(false)
    expect(st.messages.some((m) => m.source === 'main')).toBe(true)
    expect(st.pinned_items.some((p) => p.label === 'Compass')).toBe(true)

    // Long-term memory is scoped to the sprite owner.
    await harness.memory.write('Main line secret', { tags: ['host'] })
    await handle.memory.write('Atlas terrain note', { tags: ['ridge'] })
    const spriteMemories = (await (await get('/api/admin/memories?sprite=spr_atlas')).json()) as {
      memories: Array<{ id: string; content: string }>
    }
    expect(spriteMemories.memories.map((m) => m.content)).toEqual(['Atlas terrain note'])
    const mainMemories = (await (await get('/api/admin/memories')).json()) as {
      memories: Array<{ id: string; content: string }>
    }
    expect(mainMemories.memories.map((m) => m.content)).toEqual(['Main line secret'])
    // Updating a main-line memory through the sprite scope is rejected.
    const crossEdit = await request(
      'PATCH',
      `/api/admin/memories/${mainMemories.memories[0]!.id}?sprite=spr_atlas`,
      { content: 'tampered' },
    )
    expect(crossEdit.status).toBe(404)

    // Interaction logs & detail via /interactions?sprite=...
    const logFile = spriteLogFile(harness, 'spr_atlas')
    mkdirSync(path.dirname(logFile), { recursive: true })
    writeFileSync(
      logFile,
      `${JSON.stringify({ seq: 0, ts: new Date().toISOString(), type: 'message_in', participant_id: 'main', content: 'hi', source: 'main' })}\n`,
      'utf8',
    )
    const logs = (await (await get('/api/admin/interactions?sprite=spr_atlas')).json()) as {
      events: Array<{ seq: number; type: string }>
    }
    expect(logs.events).toHaveLength(1)
    expect((await get('/api/admin/interactions/0?sprite=spr_atlas')).status).toBe(200)

    // Identity updates system_prompt_overlay directly.
    const overlayUpdate = await request('PUT', '/api/admin/sprites/spr_atlas/identity', {
      name: 'Atlas',
      role: 'Maps everything',
      system_prompt_overlay: 'Prefer topographic sketches.',
    })
    expect(overlayUpdate.status).toBe(200)
    expect(
      ((await overlayUpdate.json()) as { system_prompt_overlay: string }).system_prompt_overlay,
    ).toBe('Prefer topographic sketches.')

    // Archiving keeps reads available (including prompt section_previews) and blocks runtime writes.
    expect((await post('/api/admin/sprites/spr_atlas/archive')).status).toBe(200)
    expect(
      (
        (await (await get('/api/admin/tasks?sprite=spr_atlas')).json()) as {
          tasks: unknown[]
          archived: boolean
        }
      ).archived,
    ).toBe(true)
    const archivedWrite = await post('/api/admin/tasks?sprite=spr_atlas', { description: 'nope' })
    expect(archivedWrite.status).toBe(409)
    expect(await archivedWrite.json()).toMatchObject({ code: 'api.admin.sprite_archived' })

    const archivedPrompt = (await (
      await get('/api/admin/sprites/spr_atlas/system-prompt')
    ).json()) as {
      rendered: string
      content: string
      section_previews: Array<{ name: string }>
    }
    expect(archivedPrompt.content).toBe('')
    expect(archivedPrompt.rendered).toContain('Prefer topographic sketches.')
    expect(archivedPrompt.section_previews.length).toBeGreaterThan(0)
  })

  it('records partner-side actor and actor_name in channel traffic and filters by actor', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const trafficStore = new ChannelTrafficStore(
      path.join(harness.config.dataDir, 'logs', 'channel_traffic.jsonl'),
    )
    trafficStore.setDefaultOutboundActor(() => ({ actor: 'main', actor_name: 'Aster' }))
    trafficStore.setInboundActorResolver(({ participant_id }) =>
      participant_id === 'wecom:user:bob'
        ? { actor: 'sprite:spr_reef', actor_name: 'Reef' }
        : { actor: 'main', actor_name: 'Aster' },
    )
    const registry = new ChannelRegistry(new ChannelAccessPolicy({}), trafficStore)
    registry.register({
      name: 'wecom',
      participantPrefix: 'wecom:',
      start: async () => {},
      stop: async () => {},
      send: async () => 'ok',
      status: () => ({ name: 'wecom', running: true, connected: true }),
    })

    // Main outbound, sprite outbound (even on channels without `extra` support, like WeCom), bubble outbound, and routed inbound.
    await registry.dispatch({ participant_id: 'wecom:user:alice', message: 'hello from main' })
    const reefManifest = makeSpriteManifest({
      id: 'spr_reef',
      name: 'Reef',
      role: 'Watch the reef',
      authorized_participants: ['wecom:user:bob'],
    })
    await deliverSpriteToExternal(
      reefManifest,
      {
        mainInbox: harness.runtime.inboxWatcher,
        external: {
          send: (req) => registry.dispatch(req),
          supportsMessageExtra: () => false,
        },
      },
      { participant_id: 'wecom:user:bob', message: 'hello from sprite without extra' },
    )
    await registry.dispatch({
      participant_id: 'wecom:user:alice',
      message: 'hello from bubble',
      actor: 'bubble:bbl_01',
    })
    trafficStore.record({
      direction: 'inbound',
      channel: 'wecom',
      participant_id: 'wecom:user:bob',
      status: 'received',
      source: 'wecom',
    })
    trafficStore.record({
      direction: 'inbound',
      channel: 'wecom',
      participant_id: 'wecom:user:alice',
      status: 'received',
      source: 'wecom',
    })
    trafficStore.record({
      direction: 'inbound',
      channel: 'wecom',
      participant_id: 'wecom:user:bob',
      status: 'received',
      source: 'wecom',
      reason: 'empty',
    })

    const app = mountApp(harness, { trafficStore })
    const allResp = await app.request('/api/admin/channel-traffic', { headers: ADMIN })
    expect(allResp.status).toBe(200)
    const allEntries = (
      (await allResp.json()) as {
        entries: Array<{
          direction: string
          participant_id: string
          actor?: string
          actor_name?: string
          reason: string
        }>
      }
    ).entries
    expect(allEntries).toHaveLength(6)
    expect(allEntries.find((e) => e.reason === 'empty')?.actor).toBeUndefined()
    expect(
      allEntries.find(
        (e) => e.direction === 'inbound' && e.participant_id === 'wecom:user:bob' && !e.reason,
      ),
    ).toMatchObject({ actor: 'sprite:spr_reef', actor_name: 'Reef' })
    expect(allEntries.find((e) => e.direction === 'outbound' && e.actor === 'main')).toMatchObject({
      actor_name: 'Aster',
    })

    const spriteOnly = await app.request('/api/admin/channel-traffic?actor=sprite:spr_reef', {
      headers: ADMIN,
    })
    expect(((await spriteOnly.json()) as { entries: unknown[] }).entries).toHaveLength(2)

    const bubbleOnly = await app.request('/api/admin/channel-traffic?actor=bubble', {
      headers: ADMIN,
    })
    expect(((await bubbleOnly.json()) as { entries: Array<{ actor?: string }> }).entries).toEqual([
      expect.objectContaining({ actor: 'bubble:bbl_01' }),
    ])
  })

  it('aggregates main line and active/archived sprites in GET /api/admin/usage by default and filters by subject or sprite', async () => {
    const mainUsage = new UsageStatsStore(':memory:')
    mainUsage.recordLlmCall({
      scope: 'main',
      provider: 'prov',
      model: 'm1',
      usage: { input_tokens: 1_000, output_tokens: 200, cached_tokens: 400 },
      durationMs: 1_000,
    })
    // Legacy keys written straight into the store must surface canonicalized.
    mainUsage.recordBubbleOutcome({ scope: 'subconscious:audit', status: 'done', cycles: 1 })
    mainUsage.recordSkillLoad({ skillName: 'digest', mode: 'automatic', scope: 'mem0' })
    const harness = await createHarness({ adminToken: 'adm-tok', usageStats: mainUsage })
    cleanups.push(() => harness.close())
    harness.config.llm.modelPrices = [
      {
        provider: 'prov',
        model: 'm1',
        currency: 'USD',
        input_per_million: 2,
        output_per_million: 10,
        cached_input_per_million: 1,
      },
    ]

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

    const reef = sprites.create({ id: 'spr_reef', name: 'Reef', role: 'Tracks reefs' })
    reef.usageStats!.recordLlmCall({
      scope: 'main',
      provider: 'prov',
      model: 'm1',
      usage: { input_tokens: 500, output_tokens: 100 },
      durationMs: 3_000,
    })
    reef.usageStats!.recordToolCall({ toolName: 'read_file', isError: false, scope: 'main' })

    const archiveSprite = sprites.create({
      id: 'spr_old',
      name: 'Old Scout',
      role: 'Archived scout',
    })
    archiveSprite.usageStats!.recordLlmCall({
      scope: 'bubble',
      provider: 'prov',
      model: 'm1',
      usage: { input_tokens: 300, output_tokens: 50 },
    })
    await sprites.archive('spr_old')

    const app = mountApp(harness, { sprites })

    // Default `/api/admin/usage` combines main line + active + archived sprites.
    const allRes = await app.request('/api/admin/usage', { headers: ADMIN })
    expect(allRes.status).toBe(200)
    const allBody = (await allRes.json()) as {
      lifetime: {
        llm_calls: number
        input_tokens: number
        output_tokens: number
        total_tokens: number
        tool_calls: number
        estimated_costs: Record<string, number>
        by_scope?: Record<
          string,
          { llm_calls: number; bubble_runs: number; automatic_skill_loads: number }
        >
      }
      subject?: { mode: string; sprite_count?: number; active_sprite_count?: number }
      subjects?: Array<{
        id: string
        kind: string
        status: string
        lifetime: { total_tokens: number; llm_calls: number }
      }>
    }
    expect(allBody.subject).toMatchObject({
      mode: 'all',
      sprite_count: 2,
      active_sprite_count: 1,
    })
    expect(allBody.lifetime.llm_calls).toBe(3)
    expect(allBody.lifetime.input_tokens).toBe(1_800)
    expect(allBody.lifetime.output_tokens).toBe(350)
    expect(allBody.lifetime.total_tokens).toBe(2_150)
    expect(allBody.lifetime.tool_calls).toBe(1)
    expect(allBody.lifetime.estimated_costs['USD']).toBeGreaterThan(0)
    expect(allBody.subjects?.map((s) => s.id)).toEqual(['main', 'spr_reef', 'spr_old'])
    expect(allBody.subjects?.find((s) => s.id === 'spr_old')?.status).toBe('archived')

    // The aggregated report exposes exactly the canonical scopes: legacy
    // `subconscious:<mode>`, `long_term`, and `mem0` keys never surface.
    const scopeKeys = Object.keys(allBody.lifetime.by_scope ?? {})
    expect(scopeKeys).toEqual(
      expect.arrayContaining([
        'main',
        'summary',
        'vision',
        'bubble',
        'subconscious',
        'memory_extract',
      ]),
    )
    for (const key of scopeKeys) {
      expect(key.startsWith('subconscious:')).toBe(false)
      expect(['long_term', 'mem0']).not.toContain(key)
    }
    expect(allBody.lifetime.by_scope?.['subconscious']?.bubble_runs).toBe(1)
    expect(allBody.lifetime.by_scope?.['memory_extract']?.automatic_skill_loads).toBe(1)

    // `?subject=main` isolates the main line.
    const mainRes = await app.request('/api/admin/usage?subject=main', { headers: ADMIN })
    expect(mainRes.status).toBe(200)
    const mainBody = (await mainRes.json()) as {
      lifetime: { total_tokens: number; llm_calls: number }
      subject?: { mode: string }
    }
    expect(mainBody.subject?.mode).toBe('main')
    expect(mainBody.lifetime.total_tokens).toBe(1_200)
    expect(mainBody.lifetime.llm_calls).toBe(1)

    // `?sprite=spr_reef` returns the live sprite's usage with pricing applied.
    const reefRes = await app.request('/api/admin/usage?sprite=spr_reef', { headers: ADMIN })
    expect(reefRes.status).toBe(200)
    const reefBody = (await reefRes.json()) as {
      lifetime: {
        total_tokens: number
        tool_calls: number
        estimated_costs: Record<string, number>
      }
      subject?: { mode: string; sprite_id: string; archived?: boolean }
    }
    expect(reefBody.subject).toMatchObject({
      mode: 'sprite',
      sprite_id: 'spr_reef',
      archived: false,
    })
    expect(reefBody.lifetime.total_tokens).toBe(600)
    expect(reefBody.lifetime.tool_calls).toBe(1)
    expect(reefBody.lifetime.estimated_costs['USD']).toBeGreaterThan(0)

    // `?sprite=spr_old` reads the archived sprite's persisted `usage_stats.json`.
    const oldRes = await app.request('/api/admin/usage?sprite=spr_old', { headers: ADMIN })
    expect(oldRes.status).toBe(200)
    const oldBody = (await oldRes.json()) as {
      lifetime: { total_tokens: number }
      subject?: { mode: string; sprite_id: string; archived?: boolean }
    }
    expect(oldBody.subject).toMatchObject({
      mode: 'sprite',
      sprite_id: 'spr_old',
      archived: true,
    })
    expect(oldBody.lifetime.total_tokens).toBe(350)

    // Invalid / missing targets fail cleanly.
    expect(
      (await app.request('/api/admin/usage?sprite=spr_missing', { headers: ADMIN })).status,
    ).toBe(404)
    expect(
      (await app.request('/api/admin/usage?sprite=../escape', { headers: ADMIN })).status,
    ).toBe(400)
    expect((await app.request('/api/admin/usage?subject=invalid', { headers: ADMIN })).status).toBe(
      400,
    )
  })
})
