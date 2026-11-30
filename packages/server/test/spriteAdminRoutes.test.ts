import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BubbleManager, SpriteManager, spriteDirectChatPath } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

describe('admin sprite API', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function boot() {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const bubbles = new BubbleManager()
    const sprites = new SpriteManager({
      dataDir: harness.config.dataDir,
      brain: harness.brain,
      memory: harness.memory,
      workspaceRoot: harness.tmp,
      hostName: 'Main',
      maxActiveSprites: 10,
      startLoops: false,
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
      direct_message_count: 0,
    })
    // The summary is mirrored at the top level for direct callers.
    expect(body.sprite).toMatchObject({
      active_bubbles: 0,
      direct_message_count: 0,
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

  it('persists local direct chat, authorizes external participants, and archives safely', async () => {
    const { harness, sprites, get, post } = await boot()
    const created = await post('/api/admin/sprites', {
      name: 'Courier',
      role: 'Carries messages',
      sprite_id: 'spr_courier',
    })
    expect(created.status).toBe(201)
    const handle = sprites.get('spr_courier')!
    expect(handle).not.toBeNull()

    const empty = (await (await get('/api/admin/sprites/spr_courier/messages')).json()) as {
      messages: unknown[]
      total: number
    }
    expect(empty).toEqual({ messages: [], total: 0 })

    const sent = await post('/api/admin/sprites/spr_courier/messages', {
      content: 'hello from the caretaker',
    })
    expect(sent.status).toBe(201)
    expect(handle.runtime.inboxWatcher.size).toBe(1)

    const communicate = handle.runtime.tools.get('communicate')
    expect(communicate).toBeDefined()
    const reply = await communicate!.execute(
      { participant_id: 'admin:direct', message: 'hello from the sprite' },
      {},
    )
    expect(typeof reply === 'string' ? reply : reply.content).toContain('spr_courier')

    const chat = (await (await get('/api/admin/sprites/spr_courier/messages')).json()) as {
      messages: Array<Record<string, unknown>>
      total: number
    }
    expect(chat.total).toBe(2)
    expect(chat.messages.map((message) => message['role'])).toEqual(['caretaker', 'sprite'])
    expect(chat.messages.map((message) => message['content'])).toEqual([
      'hello from the caretaker',
      'hello from the sprite',
    ])
    const file = spriteDirectChatPath(harness.config.dataDir, 'spr_courier')
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8').trim().split(/\r?\n/)).toHaveLength(2)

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
    expect(String(((await control.json()) as { detail: string }).detail)).toContain(
      'weixin:control',
    )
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
        participant_id: 'admin:direct',
        source: 'admin_direct',
        content: 'logged direct message',
      })}\n`,
      'utf8',
    )
    const logs = (await (await get('/api/admin/sprites/spr_courier/logs')).json()) as {
      entries: Array<Record<string, unknown>>
    }
    expect(logs.entries).toHaveLength(1)
    expect(logs.entries[0]!['preview']).toContain('logged direct message')

    const archived = await post('/api/admin/sprites/spr_courier/archive')
    expect(archived.status).toBe(200)
    expect(
      ((await archived.json()) as { sprite: { manifest: Record<string, unknown> } }).sprite
        .manifest['status'],
    ).toBe('archived')
    const duplicateArchive = await post('/api/admin/sprites/spr_courier/archive')
    expect(duplicateArchive.status).toBe(409)

    const archivedSend = await post('/api/admin/sprites/spr_courier/messages', {
      content: 'are you there?',
    })
    expect(archivedSend.status).toBe(409)
    const archivedChat = (await (await get('/api/admin/sprites/spr_courier/messages')).json()) as {
      total: number
    }
    expect(archivedChat.total).toBe(2)
    const archivedLogs = await get('/api/admin/sprites/spr_courier/logs')
    expect(archivedLogs.status).toBe(200)

    const unarchived = await post('/api/admin/sprites/spr_courier/unarchive')
    expect(unarchived.status).toBe(200)
    const unarchiveAgain = await post('/api/admin/sprites/spr_courier/unarchive')
    expect(unarchiveAgain.status).toBe(409)
    const afterWake = await post('/api/admin/sprites/spr_courier/messages', {
      content: 'welcome back',
    })
    expect(afterWake.status).toBe(201)
    const finalChat = (await (await get('/api/admin/sprites/spr_courier/messages')).json()) as {
      total: number
    }
    expect(finalChat.total).toBe(3)
  })

  it('validates message content and unknown sprites on direct-chat routes', async () => {
    const { get, post } = await boot()
    await post('/api/admin/sprites', {
      name: 'Quiet',
      role: 'Tests validation',
      sprite_id: 'spr_quiet',
    })

    const empty = await post('/api/admin/sprites/spr_quiet/messages', { content: '   ' })
    expect(empty.status).toBe(400)
    expect(String(((await empty.json()) as { detail: string }).detail)).toBe(
      tr('api.admin.sprite_message_required'),
    )

    const missing = await post('/api/admin/sprites/spr_missing/messages', { content: 'hi' })
    expect(missing.status).toBe(404)
    const missingChat = await get('/api/admin/sprites/spr_missing/messages')
    expect(missingChat.status).toBe(404)
    const invalid = await get('/api/admin/sprites/UPPER/messages')
    expect(invalid.status).toBe(400)
    const missingArchive = await post('/api/admin/sprites/spr_missing/archive')
    expect(missingArchive.status).toBe(404)
  })
})
