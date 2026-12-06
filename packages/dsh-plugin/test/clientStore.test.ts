import { afterEach, describe, expect, it, vi } from 'vitest'
import { CoworkerStore, extractMentions } from '../src/client/store.js'
import type { ClientContext, RoomView, RpcResult } from '../src/client/types.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

/** The browser FileReader the store reads attachments through; Node has none. */
class StubFileReader {
  result: string | null = null
  error: Error | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null

  readAsDataURL(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      const type = blob.type || 'application/octet-stream'
      this.result = `data:${type};base64,${Buffer.from(buffer).toString('base64')}`
      this.onload?.()
    })
  }
}

type Handler = (payload: Record<string, unknown>) => RpcResult

interface Harness {
  readonly store: CoworkerStore
  readonly calls: Array<{ channel: string; endpoint: string; payload: Record<string, unknown> }>
}

function ok(value: unknown): RpcResult {
  return { ok: true, value }
}

function fail(message: string): RpcResult {
  return { ok: false, error: { code: 'coworker/rpc_failed', message, details: {} } }
}

function fakeStore(
  handlers: Record<string, Handler> = {},
  baselineValue: Record<string, unknown> = baseline(),
): Harness {
  const calls: Harness['calls'] = []
  const context = {
    effect: () => () => {},
    on: () => () => {},
    connection: {
      rpc: {
        call: async (
          channel: string,
          endpoint: string,
          payload: Record<string, unknown>,
        ): Promise<RpcResult> => {
          calls.push({ channel, endpoint, payload })
          if (endpoint === 'baseline') return ok(baselineValue)
          const handler = handlers[endpoint]
          return handler ? handler(payload) : ok({})
        },
      },
    },
    locale: {
      register: () => () => {},
      getLocale: () => ({ active: 'en' }),
    },
    slots: { inject: () => () => {}, register: () => () => {} },
  }
  return {
    store: new CoworkerStore(context as unknown as ClientContext),
    calls,
  }
}

function coworker(id: string, name: string): Record<string, unknown> {
  return {
    id,
    displayName: name,
    mode: 'direct',
    baseUrl: 'https://coworker.example.com',
    enabled: true,
    online: true,
    status: 'online',
    participantId: `participant:${id}`,
    registrationId: `registration:${id}`,
    latencyMs: 1,
    detail: null,
    permissionsMode: 'user',
    approvalsReviewer: 'user',
    actorId: 'standard',
    local: null,
  }
}

function room(id: string, name: string): Record<string, unknown> {
  return {
    id,
    name,
    description: '',
    members: [
      { id: 'user', kind: 'user', display_name: 'Alice', role: 'owner' },
      { id: 'main', kind: 'main', display_name: 'Main', role: 'member' },
    ],
    default_unmentioned_policy: 'member_modes',
    updated_at: '2026-01-02T00:00:00.000Z',
  }
}

function baseline(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    config: {
      userProfile: { name: 'Alice', prompted: true },
      channelNotifications: {},
      silentMentionAll: [],
      channelAliases: {},
    },
    coworkers: [coworker('a', 'Alpha'), coworker('b', 'Beta')],
    details: [
      {
        coworkerId: 'a',
        channels: [
          { id: 'main', kind: 'main', label: '', identityName: 'Atlas', model: 'deepseek-v4' },
          { id: 'room:lobby', kind: 'room', label: 'Lobby', defaultLabel: 'Lobby' },
        ],
        rooms: [room('lobby', 'Lobby')],
        messages: { main: [] },
      },
      {
        coworkerId: 'b',
        channels: [
          {
            id: 'room:beta',
            kind: 'room',
            label: 'Beta room',
            defaultLabel: 'Beta room',
          },
        ],
        rooms: [room('beta', 'Beta room')],
        messages: {},
      },
    ],
    hub: {
      coworkers: [{ coworkerId: 'a', unread: { main: 2, 'room:lobby': 3 } }],
    },
    capabilities: { presets: [], subagents: [] },
    models: { defaultModel: null, providers: [] },
    ...overrides,
  }
}

describe('client mention extraction', () => {
  it('accepts Unicode names, strips sentence punctuation, and maps mention-all aliases', () => {
    expect(extractMentions('@长庚 你好 @所有人， @everyone! @ALL')).toEqual(['长庚', 'all'])
    expect(extractMentions('hi @alice, @bob。')).toEqual(['alice', 'bob'])
    expect(extractMentions('no mentions')).toEqual([])
  })
})

describe('CoworkerStore aggregated navigation', () => {
  it('switches coworker and channel atomically and marks the channel read', async () => {
    const harness = fakeStore()
    await harness.store.loadBaseline()
    expect(harness.store.getSnapshot().totalUnread).toBe(5)

    harness.store.selectConversation('b', 'room:beta')
    const state = harness.store.getSnapshot()
    expect(state.activeCoworkerId).toBe('b')
    expect(state.activeChannelId).toBe('room:beta')
    expect(state.view).toBe('chat')
    expect(
      harness.calls.some(
        (call) =>
          call.endpoint === 'messages.markRead' &&
          call.payload['coworkerId'] === 'b' &&
          call.payload['channelId'] === 'room:beta',
      ),
    ).toBe(true)
  })

  it('uses Unicode mention tokens when sending a room message', async () => {
    const harness = fakeStore({
      'rooms.send': () =>
        ok({
          message: {
            message_id: 'm1',
            speaker_kind: 'user',
            speaker_name: 'Alice',
            content: '@长庚 @所有人 hello',
            created_at: '2026-01-02T00:00:00.000Z',
          },
          room: room('lobby', 'Lobby'),
        }),
    })
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')
    const pending = harness.store.sendMessage({
      text: '@长庚, @所有人, please review @alice。',
    })
    const optimistic = harness.store.getSnapshot().messages['a::room:lobby']?.at(-1)
    expect(optimistic?.actorName).toBe('')
    await pending
    const send = harness.calls.find((call) => call.endpoint === 'rooms.send')
    expect(send?.payload['mentions']).toEqual(['长庚', 'all', 'alice'])
  })
})

describe('CoworkerStore notification levels and mention badges', () => {
  it('keeps a mentions-only room out of the total until it mentions the user', async () => {
    const harness = fakeStore(
      {
        'messages.markRead': () => ok({}),
        'channels.setNotify': (payload) =>
          ok({
            channelNotifications: payload['level'] === 'mentions' ? { 'a::main': 'mentions' } : {},
            silentMentionAll: [],
          }),
      },
      baseline({
        config: {
          userProfile: { name: 'Alice', prompted: true },
          channelNotifications: { 'a::room:lobby': 'mentions' },
          silentMentionAll: [],
          channelAliases: {},
        },
      }),
    )
    await harness.store.loadBaseline()
    expect(harness.store.getSnapshot().totalUnread).toBe(2)

    harness.store.applyEvent('coworker.room.message', {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
      message: {
        id: 'incoming-1',
        coworkerId: 'a',
        channelId: 'room:lobby',
        actor: 'main',
        actorName: 'Main',
        text: '@所有人 please read',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        mentions: ['user'],
        extra: { mention_all: true },
      },
      mentions: ['user'],
    })
    expect(harness.store.getSnapshot().mentionedChannels['a::room:lobby']).toBe(true)
    expect(harness.store.getSnapshot().totalUnread).toBe(5)

    harness.store.selectConversation('a', 'room:lobby')
    expect(harness.store.getSnapshot().mentionedChannels['a::room:lobby']).toBeUndefined()
    expect(harness.store.getSnapshot().totalUnread).toBe(2)

    await harness.store.setChannelNotify('a', 'main', { level: 'mentions' })
    expect(harness.store.getSnapshot().notificationLevels['a::main']).toBe('mentions')
    expect(harness.store.getSnapshot().totalUnread).toBe(0)
  })

  it('drops @all from the badge and the total when a room ignores it', async () => {
    const harness = fakeStore(
      { 'messages.markRead': () => ok({}) },
      baseline({
        config: {
          userProfile: { name: 'Alice', prompted: true },
          channelNotifications: { 'a::room:lobby': 'mentions' },
          silentMentionAll: ['a::room:lobby'],
          channelAliases: {},
        },
      }),
    )
    await harness.store.loadBaseline()
    harness.store.applyEvent('coworker.room.message', {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
      message: {
        id: 'incoming-all',
        coworkerId: 'a',
        channelId: 'room:lobby',
        actor: 'main',
        actorName: 'Main',
        text: '@所有人 please read',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        mentions: ['user'],
        extra: { mention_all: true },
      },
      mentions: ['user'],
    })
    expect(harness.store.getSnapshot().mentionedChannels['a::room:lobby']).toBeUndefined()
    expect(harness.store.getSnapshot().totalUnread).toBe(2)

    // A direct mention still pierces the quiet room.
    harness.store.applyEvent('coworker.room.message', {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
      message: {
        id: 'incoming-direct',
        coworkerId: 'a',
        channelId: 'room:lobby',
        actor: 'main',
        actorName: 'Main',
        text: '@Alice look',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        mentions: ['user'],
      },
      mentions: ['user'],
    })
    expect(harness.store.getSnapshot().mentionedChannels['a::room:lobby']).toBe(true)
  })

  it('keeps an off channel out of the badge total entirely', async () => {
    const harness = fakeStore(
      { 'messages.markRead': () => ok({}) },
      baseline({
        config: {
          userProfile: { name: 'Alice', prompted: true },
          channelNotifications: { 'a::main': 'off' },
          silentMentionAll: [],
          channelAliases: {},
        },
      }),
    )
    await harness.store.loadBaseline()
    // main (2 unread, off) is excluded; the lobby still counts.
    expect(harness.store.getSnapshot().totalUnread).toBe(3)
  })
})

describe('CoworkerStore room attachments and quiet channels', () => {
  const attachment = { filename: 'notes.txt', media_type: 'text/plain', data: 'aGVsbG8=' }

  it('sends room attachments and keeps them on the echoed message', async () => {
    const harness = fakeStore({
      'rooms.send': () =>
        ok({
          message: {
            message_id: 'm2',
            speaker_kind: 'user',
            speaker_name: 'Alice',
            content: '',
            created_at: '2026-01-02T00:00:00.000Z',
            attachments: [attachment],
          },
          room: room('lobby', 'Lobby'),
        }),
    })
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')

    await harness.store.sendMessage({ text: '', attachments: [attachment] })

    const send = harness.calls.find((call) => call.endpoint === 'rooms.send')
    expect(send?.payload['attachments']).toEqual([attachment])
    const echoed = harness.store.getSnapshot().messages['a::room:lobby']?.at(-1)
    expect(echoed?.attachments).toEqual([attachment])
  })

  it('uploads a room file through the chunked store and returns its reference', async () => {
    vi.stubGlobal('FileReader', StubFileReader)
    const harness = fakeStore({
      'rooms.attachments.upload': (payload) =>
        ok({
          supported: true,
          attachment: {
            attachment_id: 'att_1',
            filename: payload['filename'],
            media_type: payload['mediaType'],
            size: 3,
            kind: payload['kind'],
          },
        }),
    })
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')

    const uploaded = await harness.store.uploadRoomAttachment(
      new File([Buffer.from('png')], 'sheet.png', { type: 'image/png' }),
    )

    expect(uploaded).toMatchObject({
      filename: 'sheet.png',
      media_type: 'image/png',
      attachment_id: 'att_1',
      size: 3,
      kind: 'image',
    })
    expect(uploaded?.url).toBe('/coworker/media/a/lobby/att_1')
    const call = harness.calls.find((item) => item.endpoint === 'rooms.attachments.upload')
    expect(call?.payload).toMatchObject({
      roomId: 'lobby',
      filename: 'sheet.png',
      mediaType: 'image/png',
      kind: 'image',
      dataBase64: Buffer.from('png').toString('base64'),
    })
  })

  it('falls back to inline data only when the teammate has no attachment store', async () => {
    vi.stubGlobal('FileReader', StubFileReader)
    const harness = fakeStore({
      'rooms.attachments.upload': () => ok({ supported: false, reason: 'legacy server' }),
    })
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')

    const uploaded = await harness.store.uploadRoomAttachment(
      new File([Buffer.from('png')], 'sheet.png', { type: 'image/png' }),
    )
    expect(uploaded).toBeNull()
  })

  it('reports a failed upload instead of silently posting an inline copy', async () => {
    vi.stubGlobal('FileReader', StubFileReader)
    const harness = fakeStore({
      'rooms.attachments.upload': () => fail('start attachment upload failed'),
    })
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')

    await expect(
      harness.store.uploadRoomAttachment(
        new File([Buffer.from('png')], 'sheet.png', { type: 'image/png' }),
      ),
    ).rejects.toThrow('start attachment upload failed')
    expect(harness.store.getSnapshot().error).toBe('start attachment upload failed')
  })

  it('keeps attachments that arrive with a room message event', async () => {
    const harness = fakeStore()
    await harness.store.loadBaseline()
    harness.store.applyEvent('coworker.room.message', {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
      message: {
        id: 'incoming-file',
        actor: 'main',
        actorName: 'Main',
        text: '',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        attachments: [{ filename: 'report.pdf', media_type: 'application/pdf', data: 'AA==' }],
      },
      mentions: [],
    })
    const received = harness.store.getSnapshot().messages['a::room:lobby']?.at(-1)
    expect(received?.attachments).toHaveLength(1)
  })

  it('stays quiet for the channel already on screen and toasts elsewhere', async () => {
    const harness = fakeStore()
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')
    harness.store.setPanelVisible(true)

    const notify = (id: string, channelId: string): void => {
      harness.store.applyEvent('coworker.notify', {
        id,
        coworkerId: 'a',
        channelId,
        text: `message ${id}`,
        timestamp: '2026-01-02T00:00:00.000Z',
      })
    }

    notify('n1', 'room:lobby')
    expect(harness.store.getSnapshot().toasts).toHaveLength(0)

    notify('n2', 'main')
    expect(harness.store.getSnapshot().toasts.map((toast) => toast.id)).toEqual(['n2'])

    // A closed panel means nothing is on screen, so the same channel toasts.
    harness.store.setPanelVisible(false)
    notify('n3', 'room:lobby')
    expect(harness.store.getSnapshot().toasts.map((toast) => toast.id)).toEqual(['n3', 'n2'])
  })
})

describe('CoworkerStore profile and remark actions', () => {
  it('updates profile, alias, notifications, and failed-message error state', async () => {
    const harness = fakeStore({
      'channels.setAlias': (payload) =>
        ok({
          channelAliases:
            typeof payload['alias'] === 'string' && payload['alias'].trim()
              ? { 'a::main': String(payload['alias']).trim() }
              : {},
        }),
      'profile.setUserName': () => ok({ userProfile: { name: 'Bob', prompted: true } }),
      'channels.setNotify': () =>
        ok({ channelNotifications: { 'a::main': 'off' }, silentMentionAll: ['a::main'] }),
      'messages.send': () => fail('boom'),
    })
    await harness.store.loadBaseline()

    await harness.store.setChannelAlias('a', 'main', 'Front desk')
    let main = harness.store
      .getSnapshot()
      .details['a']?.channels.find((channel) => channel.id === 'main')
    expect(main?.alias).toBe('Front desk')
    expect(main?.label).toBe('Front desk')
    expect(harness.store.getSnapshot().channelAliases['a::main']).toBe('Front desk')

    await harness.store.setChannelAlias('a', 'main', '')
    main = harness.store
      .getSnapshot()
      .details['a']?.channels.find((channel) => channel.id === 'main')
    expect(main?.alias).toBeUndefined()
    expect(main?.label).toBe('Atlas')

    await harness.store.setUserProfileName('Bob')
    expect(harness.store.getSnapshot().userProfile).toEqual({ name: 'Bob', prompted: true })

    await harness.store.setChannelNotify('a', 'main', { level: 'off', silentMentionAll: true })
    expect(harness.store.getSnapshot().notificationLevels['a::main']).toBe('off')
    expect(harness.store.getSnapshot().silentMentionAll['a::main']).toBe(true)

    harness.store.selectConversation('a', 'main')
    await harness.store.sendMessage({ text: 'fails' })
    const failed = harness.store.getSnapshot().messages['a::main']?.at(-1)
    expect(failed?.failed).toBe(true)
    expect(failed?.error).toBe('boom')
  })
})

describe('CoworkerStore direct-chat local actions', () => {
  it('searches a direct chat through the Host search route', async () => {
    const harness = fakeStore({
      'messages.search': () =>
        ok({
          messages: [
            {
              id: 'm1',
              actor: 'main',
              actorName: 'Atlas',
              text: 'needle',
              timestamp: '2026-01-02T00:00:00.000Z',
              fromUser: false,
            },
          ],
        }),
    })
    await harness.store.loadBaseline()

    const found = await harness.store.searchMessages('a', 'main', { q: 'needle' })

    expect(found.map((entry) => entry.id)).toEqual(['m1'])
    expect(
      harness.calls.find((call) => call.endpoint === 'messages.search')?.payload,
    ).toMatchObject({ coworkerId: 'a', channelId: 'main', q: 'needle' })
  })

  it('recalls a direct message locally and clears the transcript body', async () => {
    const harness = fakeStore({
      'messages.history': () =>
        ok({
          messages: [
            {
              id: 'm1',
              actor: 'user',
              text: 'secret',
              timestamp: '2026-01-02T00:00:00.000Z',
              fromUser: true,
            },
          ],
        }),
      'messages.recall': () =>
        ok({
          message: {
            id: 'm1',
            channelId: 'main',
            text: '',
            recalledAt: '2026-01-02T02:00:00.000Z',
            recalledBy: 'user',
          },
        }),
    })
    await harness.store.loadBaseline()
    await harness.store.loadChannelHistory('a', 'main')
    const target = harness.store
      .getSnapshot()
      .messages['a::main']!.find((entry) => entry.id === 'm1')!

    await harness.store.recallMessage(target)

    const recalled = harness.store
      .getSnapshot()
      .messages['a::main']!.find((entry) => entry.id === 'm1')!
    expect(recalled.text).toBe('')
    expect(recalled.attachments).toEqual([])
    expect(recalled.recalledAt).toBe('2026-01-02T02:00:00.000Z')
    expect(
      harness.calls.find((call) => call.endpoint === 'messages.recall')?.payload,
    ).toMatchObject({ coworkerId: 'a', channelId: 'main', messageId: 'm1' })
  })

  it('reloads a direct chat from the local cache when it opens', async () => {
    const harness = fakeStore({
      'messages.history': () =>
        ok({
          messages: [
            {
              id: 'old',
              actor: 'main',
              text: 'first line',
              timestamp: '2026-01-01T00:00:00.000Z',
              fromUser: false,
            },
          ],
        }),
    })
    await harness.store.loadBaseline()

    harness.store.selectConversation('a', 'main')

    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().messages['a::main']?.map((entry) => entry.id)).toContain(
        'old',
      )
    })
    expect(
      harness.calls.find((call) => call.endpoint === 'messages.history')?.payload,
    ).toMatchObject({ coworkerId: 'a', channelId: 'main' })
  })

  it('applies a direct-chat recall broadcast from another tab', async () => {
    const harness = fakeStore({
      'messages.history': () =>
        ok({
          messages: [
            {
              id: 'm1',
              actor: 'user',
              text: 'secret',
              timestamp: '2026-01-02T00:00:00.000Z',
              fromUser: true,
            },
          ],
        }),
    })
    await harness.store.loadBaseline()
    await harness.store.loadChannelHistory('a', 'main')

    harness.store.applyEvent('coworker.message.recalled', {
      coworkerId: 'a',
      channelId: 'main',
      messageId: 'm1',
      recalledAt: '2026-01-02T03:00:00.000Z',
      recalledBy: 'user',
    })

    const recalled = harness.store
      .getSnapshot()
      .messages['a::main']!.find((entry) => entry.id === 'm1')!
    expect(recalled.text).toBe('')
    expect(recalled.recalledAt).toBe('2026-01-02T03:00:00.000Z')
  })
})

describe('CoworkerStore room history backfill', () => {
  const historyMessage = (
    id: string,
    timestamp = '2026-01-01T09:00:00.000Z',
  ): Record<string, unknown> => ({
    id,
    actor: 'main',
    actorName: 'Main',
    text: `history ${id}`,
    timestamp,
    fromUser: false,
  })

  function roomEvent(id: string, timestamp: string): Record<string, unknown> {
    return {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
      message: {
        id,
        actor: 'main',
        actorName: 'Main',
        text: `live ${id}`,
        timestamp,
        fromUser: false,
      },
      mentions: [],
    }
  }

  it('backfills a room transcript and keeps live messages after the page', async () => {
    const harness = fakeStore({
      'messages.history': () => ok({ messages: [historyMessage('h1'), historyMessage('h2')] }),
    })
    await harness.store.loadBaseline()
    harness.store.applyEvent('coworker.room.message', roomEvent('live-1', '2026-01-02T00:00:00Z'))

    await harness.store.loadChannelHistory('a', 'room:lobby')

    const request = harness.calls.find(
      (call) => call.endpoint === 'messages.history' && call.payload['channelId'] === 'room:lobby',
    )
    expect(request?.payload).toMatchObject({ coworkerId: 'a', channelId: 'room:lobby' })
    expect(harness.store.getSnapshot().messages['a::room:lobby']?.map((item) => item.id)).toEqual([
      'h1',
      'h2',
      'live-1',
    ])
  })

  it('orders the page by time when the store already holds older messages', async () => {
    const harness = fakeStore({
      'messages.history': () =>
        ok({
          messages: [
            historyMessage('h3', '2026-01-01T10:00:00.000Z'),
            historyMessage('h4', '2026-01-01T10:05:00.000Z'),
          ],
        }),
    })
    await harness.store.loadBaseline()
    harness.store.applyEvent('coworker.room.message', roomEvent('h1', '2026-01-01T08:00:00.000Z'))

    await harness.store.loadChannelHistory('a', 'room:lobby')

    expect(harness.store.getSnapshot().messages['a::room:lobby']?.map((item) => item.id)).toEqual([
      'h1',
      'h3',
      'h4',
    ])
  })

  it('opens a room with its persisted page and a direct chat from the local cache', async () => {
    const harness = fakeStore({
      'messages.history': () => ok({ messages: [historyMessage('h1')] }),
    })
    await harness.store.loadBaseline()

    harness.store.selectConversation('a', 'room:lobby')
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().messages['a::room:lobby']?.map((item) => item.id)).toEqual(
        ['h1'],
      )
    })

    harness.store.selectConversation('a', 'main')
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().messages['a::main']?.map((item) => item.id)).toEqual([
        'h1',
      ])
    })
    const channels = harness.calls
      .filter((call) => call.endpoint === 'messages.history')
      .map((call) => call.payload['channelId'])
    expect(channels).toContain('room:lobby')
    expect(channels).toContain('main')
  })

  it('keeps the live transcript and the error banner quiet when history fails', async () => {
    const harness = fakeStore({ 'messages.history': () => fail('offline') })
    await harness.store.loadBaseline()
    harness.store.applyEvent('coworker.room.message', roomEvent('live-2', '2026-01-02T00:00:00Z'))

    await harness.store.loadChannelHistory('a', 'room:lobby')

    const state = harness.store.getSnapshot()
    expect(state.messages['a::room:lobby']?.map((item) => item.id)).toEqual(['live-2'])
    expect(state.error).toBeNull()
  })

  it('reloads the page when a selected room survives a baseline refresh', async () => {
    let page = [historyMessage('h1')]
    const harness = fakeStore({ 'messages.history': () => ok({ messages: page }) })
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().messages['a::room:lobby']).toHaveLength(1)
    })

    page = [historyMessage('h1'), historyMessage('h2')]
    await harness.store.loadBaseline()
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().messages['a::room:lobby']?.map((item) => item.id)).toEqual(
        ['h1', 'h2'],
      )
    })
  })
})

describe('CoworkerStore Phase 1B room state', () => {
  it('loads operations, receipts, and the read cursor when a room opens', async () => {
    const receipts = {
      enabled: true,
      cursors: [
        {
          member_id: 'main',
          owner_id: 'main',
          last_read_seq: 3,
          updated_at: '2026-01-02T00:00:00.000Z',
        },
      ],
    }
    const harness = fakeStore(
      {
        'rooms.operations': () =>
          ok({
            protocol_version: 1,
            operations: [{ id: 'thread', summary: 'Open a thread' }],
            caller_role: 'owner',
          }),
        'rooms.readReceipts': () => ok(receipts),
        'rooms.markReadSeq': () => ok({ enabled: true }),
        'messages.markRead': () => ok({}),
      },
      baseline({
        details: [
          {
            coworkerId: 'a',
            channels: [{ id: 'room:lobby', kind: 'room', label: 'Lobby' }],
            rooms: [room('lobby', 'Lobby')].map((entry) => ({
              ...entry,
              read_receipts_enabled: true,
            })),
            messages: {},
          },
        ],
      }),
    )
    await harness.store.loadBaseline()
    harness.store.applyEvent('coworker.room.message', {
      coworkerId: 'a',
      room: { ...room('lobby', 'Lobby'), read_receipts_enabled: true },
      message: {
        id: 'm7',
        actor: 'main',
        actorName: 'Main',
        text: 'sequenced',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        seq: 7,
      },
      mentions: [],
    })

    harness.store.selectConversation('a', 'room:lobby')
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().roomOperations['a::room:lobby']?.protocol_version).toBe(1)
      expect(harness.store.getSnapshot().roomReadReceipts['a::room:lobby']?.enabled).toBe(true)
    })
    expect(
      harness.calls.some(
        (call) =>
          call.endpoint === 'rooms.markReadSeq' &&
          call.payload['coworkerId'] === 'a' &&
          call.payload['upToSeq'] === 7,
      ),
    ).toBe(true)
  })

  it('keeps the Phase 1B controls hidden when a legacy server rejects operations', async () => {
    const harness = fakeStore(
      {
        'rooms.operations': () => fail('HTTP 404'),
        'messages.markRead': () => ok({}),
      },
      baseline({
        details: [
          {
            coworkerId: 'a',
            channels: [{ id: 'room:lobby', kind: 'room', label: 'Lobby' }],
            rooms: [room('lobby', 'Lobby')],
            messages: {},
          },
        ],
      }),
    )
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().roomOperations['a::room:lobby']).toEqual({
        protocol_version: 0,
        operations: [],
      })
    })
    expect(harness.calls.some((call) => call.endpoint === 'rooms.readReceipts')).toBe(false)
    expect(harness.calls.some((call) => call.endpoint === 'rooms.markReadSeq')).toBe(false)
  })

  it('applies every Phase 1B SSE event to the local view', async () => {
    const harness = fakeStore()
    await harness.store.loadBaseline()
    const baseRoom = room('lobby', 'Lobby') as unknown as RoomView
    let currentRoom: RoomView = baseRoom
    harness.store.applyEvent('coworker.room.message', {
      coworkerId: 'a',
      room: currentRoom,
      message: {
        id: 'm1',
        actor: 'main',
        actorName: 'Main',
        text: 'original',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        seq: 1,
      },
      mentions: [],
    })

    harness.store.applyEvent('coworker.room.updated', {
      coworkerId: 'a',
      room: { ...baseRoom, name: 'Renamed' },
    })
    currentRoom = { ...baseRoom, name: 'Renamed' }
    harness.store.applyEvent('coworker.room.announcement.updated', {
      coworkerId: 'a',
      room: currentRoom,
      announcement: {
        content: 'Heads up',
        updated_by_name: 'Alice',
        updated_at: '2026-01-02T00:00:00.000Z',
        version: 2,
      },
    })
    harness.store.applyEvent('coworker.room.board.updated', {
      coworkerId: 'a',
      room: currentRoom,
      board: [{ id: 'b1', title: 'Plan', status: 'todo', content: 'details' }],
    })
    const invitedRoom = {
      ...currentRoom,
      members: [
        ...currentRoom.members,
        { id: 'sprite:s1', kind: 'sprite', display_name: 'Sprite 1' },
      ],
    }
    harness.store.applyEvent('coworker.room.member.changed', {
      coworkerId: 'a',
      room: invitedRoom,
      action: 'invited',
      memberId: 'sprite:s1',
    })
    currentRoom = invitedRoom
    harness.store.applyEvent('coworker.room.message.edited', {
      coworkerId: 'a',
      room: currentRoom,
      message: {
        id: 'm1',
        actor: 'main',
        actorName: 'Main',
        text: 'edited text',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        seq: 1,
        editedAt: '2026-01-02T01:00:00.000Z',
        editVersion: 2,
        editHistory: [
          {
            version: 1,
            content: 'edited text',
            edited_at: '2026-01-02T01:00:00.000Z',
            edited_by: 'main',
          },
        ],
      },
    })
    harness.store.applyEvent('coworker.room.message.reaction', {
      coworkerId: 'a',
      room: currentRoom,
      message: {
        id: 'm1',
        actor: 'main',
        text: 'edited text',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        seq: 1,
        reactions: { '👍': ['user'] },
      },
    })
    harness.store.applyEvent('coworker.room.read_receipts', {
      coworkerId: 'a',
      roomId: 'lobby',
      cursors: [
        {
          member_id: 'main',
          owner_id: 'main',
          last_read_seq: 1,
          updated_at: '2026-01-02T02:00:00.000Z',
        },
      ],
    })
    harness.store.applyEvent('coworker.room.typing', {
      coworkerId: 'a',
      roomId: 'lobby',
      actorId: 'main',
      actorName: 'Atlas',
      active: true,
      timestamp: '2026-01-02T03:00:00.000Z',
    })
    harness.store.applyEvent('coworker.room.archived', {
      coworkerId: 'a',
      roomId: 'lobby',
      reason: 'kicked',
      room: currentRoom,
    })

    const state = harness.store.getSnapshot()
    const detail = state.details['a']!
    const lobby = detail.rooms.find((entry) => entry.id === 'lobby')!
    expect(lobby.name).toBe('Renamed')
    expect(lobby.announcement?.content).toBe('Heads up')
    expect(lobby.announcement?.version).toBe(2)
    expect(lobby.board).toHaveLength(1)
    expect(lobby.members.some((member) => member['kind'] === 'sprite')).toBe(true)
    expect(lobby.archivedReason).toBe('kicked')
    const message = state.messages['a::room:lobby']?.find((entry) => entry.id === 'm1')
    expect(message?.text).toBe('edited text')
    expect(message?.editVersion).toBe(2)
    expect(message?.editHistory).toHaveLength(1)
    expect(message?.reactions?.['👍']).toEqual(['user'])
    expect(state.roomReadReceipts['a::room:lobby']?.cursors[0]?.last_read_seq).toBe(1)
    expect(state.roomTyping['a::room:lobby']?.[0]?.actorName).toBe('Atlas')

    harness.store.applyEvent('coworker.room.typing', {
      coworkerId: 'a',
      roomId: 'lobby',
      actorId: 'main',
      actorName: 'Atlas',
      active: false,
      timestamp: '2026-01-02T03:00:01.000Z',
    })
    expect(harness.store.getSnapshot().roomTyping['a::room:lobby']).toBeUndefined()

    harness.store.applyEvent('coworker.room.message.recalled', {
      coworkerId: 'a',
      room: currentRoom,
      message: {
        id: 'm1',
        actor: 'main',
        text: '',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        seq: 1,
        recalledAt: '2026-01-02T04:00:00.000Z',
        recalledBy: 'user',
      },
    })
    const recalled = harness.store
      .getSnapshot()
      .messages['a::room:lobby']?.find((entry) => entry.id === 'm1')
    expect(recalled?.recalledAt).toBe('2026-01-02T04:00:00.000Z')
    expect(recalled?.text).toBe('')
  })

  it('optimistically reacts and updates through the room action RPCs', async () => {
    const harness = fakeStore({
      'rooms.messages.react': () =>
        ok({
          room: room('lobby', 'Lobby'),
          message: {
            message_id: 'm1',
            speaker_kind: 'main',
            content: 'hi',
            created_at: '2026-01-02T00:00:00.000Z',
            reactions: { '👍': ['user'] },
          },
          emoji: '👍',
          actor_id: 'user',
          added: true,
        }),
      'rooms.messages.edit': () =>
        ok({
          room: room('lobby', 'Lobby'),
          message: {
            message_id: 'm1',
            speaker_kind: 'main',
            content: 'edited',
            created_at: '2026-01-02T00:00:00.000Z',
            edited_at: '2026-01-02T01:00:00.000Z',
            edit_version: 1,
          },
        }),
      'rooms.messages.recall': () =>
        ok({
          room: room('lobby', 'Lobby'),
          message: {
            message_id: 'm1',
            speaker_kind: 'main',
            content: '',
            created_at: '2026-01-02T00:00:00.000Z',
            recalled_at: '2026-01-02T02:00:00.000Z',
            recalled_by: 'user',
          },
        }),
      'rooms.leave': () => ok({ room: room('lobby', 'Lobby') }),
      'messages.search': () =>
        ok({
          messages: [
            {
              id: 'm1',
              actor: 'main',
              actorName: 'Main',
              text: 'needle',
              timestamp: '2026-01-02T00:00:00.000Z',
              fromUser: false,
            },
          ],
        }),
    })
    await harness.store.loadBaseline()
    harness.store.applyEvent('coworker.room.message', {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
      message: {
        id: 'm1',
        actor: 'main',
        actorName: 'Main',
        text: 'hi',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
        seq: 1,
      },
      mentions: [],
    })
    const target = harness.store
      .getSnapshot()
      .messages['a::room:lobby']!.find((entry) => entry.id === 'm1')!

    await harness.store.reactToMessage(target, '👍')
    let updated = harness.store
      .getSnapshot()
      .messages['a::room:lobby']!.find((entry) => entry.id === 'm1')!
    expect(updated.reactions?.['👍']).toEqual(['user'])

    await harness.store.editRoomMessage(updated, 'edited')
    updated = harness.store
      .getSnapshot()
      .messages['a::room:lobby']!.find((entry) => entry.id === 'm1')!
    expect(updated.text).toBe('edited')
    expect(updated.editedAt).toBe('2026-01-02T01:00:00.000Z')

    await harness.store.recallRoomMessage(updated)
    updated = harness.store
      .getSnapshot()
      .messages['a::room:lobby']!.find((entry) => entry.id === 'm1')!
    expect(updated.recalledAt).toBe('2026-01-02T02:00:00.000Z')

    const found = await harness.store.searchRoomMessages('a', 'lobby', { q: 'needle' })
    expect(found.map((entry) => entry.id)).toEqual(['m1'])

    expect(await harness.store.leaveRoom('lobby')).toBe(true)
    expect(
      harness.store.getSnapshot().details['a']?.rooms.find((entry) => entry.id === 'lobby')
        ?.archivedReason,
    ).toBe('left')
  })

  it('sends room type, parent space, and forwarded bundles through the Host', async () => {
    const harness = fakeStore({
      'rooms.create': () => ok({ room: room('new-channel', 'New channel') }),
      'rooms.messages.forward': () => ok({ room: room('lobby', 'Lobby'), forwarded_count: 1 }),
    })
    await harness.store.loadBaseline()
    await harness.store.createRoom({
      coworkerId: 'a',
      name: 'New channel',
      kind: 'channel',
      spaceId: 'space-1',
      channelPostPolicy: 'admins_only',
      allowComments: false,
    })
    const create = harness.calls.find((call) => call.endpoint === 'rooms.create')
    expect(create?.payload).toMatchObject({
      kind: 'channel',
      spaceId: 'space-1',
      channelPostPolicy: 'admins_only',
      allowComments: false,
    })

    await harness.store.forwardMessages({ coworkerId: 'a', roomId: 'beta' }, [
      {
        id: 'm1',
        coworkerId: 'a',
        channelId: 'room:lobby',
        actor: 'main',
        actorName: 'Main',
        text: 'forward me',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: false,
      },
    ])
    const forward = harness.calls.find((call) => call.endpoint === 'rooms.messages.forward')
    expect(forward?.payload).toMatchObject({
      coworkerId: 'a',
      roomId: 'beta',
      sourceRoomId: 'lobby',
      messageIds: ['m1'],
    })
  })
})

describe('CoworkerStore on-screen unread suppression', () => {
  const unreadEvent = (channelId: string, unread: number): Record<string, unknown> => ({
    coworkerId: 'a',
    channelId,
    unread,
  })

  const markReadCalls = (harness: Harness): number =>
    harness.calls.filter((call) => call.endpoint === 'messages.markRead').length

  it('keeps the open room at zero and acknowledges the count once', async () => {
    const harness = fakeStore({ 'messages.markRead': () => ok({}) })
    await harness.store.loadBaseline()
    harness.store.selectConversation('a', 'room:lobby')
    harness.store.setPanelVisible(true)
    expect(harness.store.getSnapshot().unread['a']?.['main']).toBe(2)
    const before = markReadCalls(harness)

    harness.store.applyEvent('coworker.unread', unreadEvent('room:lobby', 3))

    const state = harness.store.getSnapshot()
    expect(state.unread['a']?.['room:lobby'] ?? 0).toBe(0)
    expect(state.totalUnread).toBe(2)
    expect(markReadCalls(harness)).toBe(before + 1)
    const marks = harness.calls.filter((call) => call.endpoint === 'messages.markRead')
    expect(marks.at(-1)?.payload).toMatchObject({ coworkerId: 'a', channelId: 'room:lobby' })

    // The Host echo of that acknowledgement must not loop back into a request.
    harness.store.applyEvent('coworker.unread', unreadEvent('room:lobby', 0))
    expect(markReadCalls(harness)).toBe(before + 1)
  })

  it('still badges a room the user is not viewing or a channel behind a hidden panel', async () => {
    const harness = fakeStore({ 'messages.markRead': () => ok({}) })
    await harness.store.loadBaseline()
    harness.store.setPanelVisible(true)

    harness.store.applyEvent('coworker.unread', unreadEvent('room:lobby', 2))
    expect(harness.store.getSnapshot().unread['a']?.['room:lobby']).toBe(2)

    harness.store.setPanelVisible(false)
    harness.store.applyEvent('coworker.unread', unreadEvent('main', 1))
    expect(harness.store.getSnapshot().unread['a']?.['main']).toBe(1)
  })
})

function peerOverview(
  mode: 'dsh_bridged' | 'direct_peer' = 'dsh_bridged',
): Record<string, unknown> {
  const direct = mode === 'direct_peer'
  return {
    coworkers: [
      {
        coworkerId: 'a',
        displayName: 'Alpha',
        online: true,
        nodeId: 'cw_aaaaaaaaaaaaaaaa',
        supported: true,
        adminAuthorized: true,
        settings: { public_card_enabled: false, default_exposed_sprites: 'none' },
        peers: [
          {
            node_id: 'cw_bbbbbbbbbbbbbbbb',
            kind: 'coworker',
            display_name: 'Beta',
            enabled: true,
            allow_auto_join_rooms: true,
            exposed_sprites: 'none',
          },
        ],
        invites: [],
        sprites: [{ id: 'spr_1', name: 'Writer', status: 'active' }],
      },
      {
        coworkerId: 'b',
        displayName: 'Beta',
        online: true,
        nodeId: 'cw_bbbbbbbbbbbbbbbb',
        supported: true,
        adminAuthorized: false,
        settings: null,
        peers: [],
        invites: [],
        sprites: [],
      },
    ],
    roomFederation: {
      'a::room:lobby': {
        mode,
        hostCoworkerId: 'a',
        hostNodeId: 'cw_aaaaaaaaaaaaaaaa',
        remoteNodes: [
          {
            nodeId: 'cw_bbbbbbbbbbbbbbbb',
            coworkerId: 'b',
            displayName: 'Beta',
            connectedInDsh: true,
            directPaired: direct,
            kind: 'coworker',
          },
        ],
        unpairedCoworkerIds: direct ? [] : ['b'],
      },
    },
    pendingInvites: [
      {
        coworkerId: 'a',
        coworkerName: 'Alpha',
        invite: {
          invite_id: 'inv_overview',
          room_id: 'remote-room',
          room_name: 'Remote room',
          inviter_name: 'Beta',
          status: 'pending',
        },
      },
    ],
  }
}

describe('CoworkerStore cross-node federation', () => {
  it('hydrates the human identity and the non-blocking peer overview from baseline', async () => {
    const harness = fakeStore(
      { 'peers.overview': () => ok(peerOverview()) },
      baseline({
        humanIdentity: {
          identityId: 'cw_humanidentity000',
          publicKey: 'public-key',
          createdAt: '2026-02-01T00:00:00.000Z',
          credentialKind: 'local_key',
          storageBackend: 'dsh_credentials',
        },
      }),
    )
    await harness.store.loadBaseline()
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().peersByCoworker['a']).toBeDefined()
    })
    const state = harness.store.getSnapshot()
    expect(state.humanIdentity).toMatchObject({
      identityId: 'cw_humanidentity000',
      storageBackend: 'dsh_credentials',
    })
    expect(JSON.stringify(state.humanIdentity)).not.toContain('privateKey')
    expect(state.peersByCoworker['a']?.nodeId).toBe('cw_aaaaaaaaaaaaaaaa')
    expect(state.peersByCoworker['a']?.sprites.map((sprite) => sprite.id)).toEqual(['spr_1'])
    expect(state.roomFederation['a::room:lobby']).toMatchObject({
      mode: 'dsh_bridged',
      unpairedCoworkerIds: ['b'],
    })
    expect(state.pendingInvites).toHaveLength(1)
    expect(state.pendingInvites[0]?.invite.invite_id).toBe('inv_overview')
  })

  it('merges a peer.invite SSE event exactly once and refreshes on peers.updated', async () => {
    const harness = fakeStore({
      'peers.overview': () => ok(peerOverview()),
    })
    await harness.store.loadBaseline()
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().peersByCoworker['a']).toBeDefined()
    })
    const invite = {
      coworkerId: 'a',
      invite: {
        invite_id: 'inv_sse',
        room_id: 'sse-room',
        room_name: 'SSE room',
        inviter_name: 'Beta',
        status: 'pending',
      },
    }
    harness.store.applyEvent('coworker.peer.invite', invite)
    harness.store.applyEvent('coworker.peer.invite', invite)
    const invites = harness.store.getSnapshot().pendingInvites
    expect(invites.filter((entry) => entry.invite.invite_id === 'inv_sse')).toHaveLength(1)

    const before = harness.calls.filter((call) => call.endpoint === 'peers.overview').length
    harness.store.applyEvent('coworker.peers.updated', { reason: 'paired' })
    await vi.waitFor(() => {
      const after = harness.calls.filter((call) => call.endpoint === 'peers.overview').length
      expect(after).toBeGreaterThan(before)
    })
    // A room update also reconciles federation membership.
    const beforeRoomUpdate = harness.calls.filter(
      (call) => call.endpoint === 'peers.overview',
    ).length
    harness.store.applyEvent('coworker.room.updated', {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
    })
    await vi.waitFor(() => {
      const after = harness.calls.filter((call) => call.endpoint === 'peers.overview').length
      expect(after).toBeGreaterThan(beforeRoomUpdate)
    })
  })

  it('forwards every Phase 2-2 action to RPC and applies the returned overview', async () => {
    let mode: 'dsh_bridged' | 'direct_peer' = 'dsh_bridged'
    const harness = fakeStore({
      'identity.info': () =>
        ok({
          identityId: 'cw_humanidentity000',
          publicKey: 'public-key',
          createdAt: '2026-02-01T00:00:00.000Z',
          credentialKind: 'local_key',
          storageBackend: 'file',
        }),
      'identity.export': () =>
        ok({ bundle: 'coworker-id:v1:abc', identityId: 'cw_humanidentity000', publicKey: 'p' }),
      'identity.import': () =>
        ok({
          identityId: 'cw_importedidentity',
          publicKey: 'public-key-2',
          createdAt: '2026-02-02T00:00:00.000Z',
          credentialKind: 'local_key',
          storageBackend: 'dsh_credentials',
        }),
      'peers.overview': () => ok(peerOverview(mode)),
      'peers.card': () => ok({ bundle: 'coworker-card:v1:xyz', nodeId: 'cw_aaaaaaaaaaaaaaaa' }),
      'peers.pairCoworkers': () => {
        mode = 'direct_peer'
        return ok(peerOverview(mode))
      },
      'peers.unpairCoworkers': () => {
        mode = 'dsh_bridged'
        return ok(peerOverview(mode))
      },
      'peers.add': () => ok({ peer: { node_id: 'cw_bbbbbbbbbbbbbbbb' } }),
      'peers.update': () => ok({ peer: { node_id: 'cw_bbbbbbbbbbbbbbbb' } }),
      'peers.remove': () => ok({ deleted: true, node_id: 'cw_bbbbbbbbbbbbbbbb' }),
      'peers.updateSettings': () =>
        ok({ settings: { public_card_enabled: true, default_exposed_sprites: 'all' } }),
      'invites.accept': () => ok({ invite: { invite_id: 'inv_1', room_id: 'r' } }),
      'invites.decline': () => ok({ invite: { invite_id: 'inv_2', room_id: 'r' } }),
      'rooms.memberDm': () => ok({ delivered: true }),
    })
    await harness.store.loadBaseline()

    const identity = await harness.store.refreshIdentity()
    expect(identity?.storageBackend).toBe('file')
    const exported = await harness.store.exportHumanIdentity('passphrase')
    expect(exported.bundle).toBe('coworker-id:v1:abc')
    const imported = await harness.store.importHumanIdentity('bundle', 'passphrase')
    expect(imported?.identityId).toBe('cw_importedidentity')

    const bundle = await harness.store.getPeerBundle('a')
    expect(bundle.bundle).toBe('coworker-card:v1:xyz')

    await harness.store.pairCoworkers('a', 'b')
    expect(harness.store.getSnapshot().roomFederation['a::room:lobby']?.mode).toBe('direct_peer')
    await harness.store.unpairCoworkers('a', 'b')
    expect(harness.store.getSnapshot().roomFederation['a::room:lobby']?.mode).toBe('dsh_bridged')

    await harness.store.addPeer('a', {
      cardOrBundle: 'coworker-card:v1:xyz',
      displayName: 'Beta',
      allowAutoJoinRooms: true,
    })
    const addCall = harness.calls.filter((call) => call.endpoint === 'peers.add').at(-1)
    expect(addCall?.payload).toMatchObject({
      coworkerId: 'a',
      cardOrBundle: 'coworker-card:v1:xyz',
      displayName: 'Beta',
      allowAutoJoinRooms: true,
    })

    await harness.store.updatePeer('a', 'cw_bbbbbbbbbbbbbbbb', {
      enabled: false,
      exposedSprites: 'all',
      allowAutoJoinRooms: false,
    })
    const updateCall = harness.calls.filter((call) => call.endpoint === 'peers.update').at(-1)
    expect(updateCall?.payload).toMatchObject({
      coworkerId: 'a',
      peerNodeId: 'cw_bbbbbbbbbbbbbbbb',
      enabled: false,
      exposedSprites: 'all',
      allowAutoJoinRooms: false,
    })

    await harness.store.updatePeerSettings('a', {
      publicCardEnabled: true,
      defaultExposedSprites: 'all',
    })
    const settingsCall = harness.calls
      .filter((call) => call.endpoint === 'peers.updateSettings')
      .at(-1)
    expect(settingsCall?.payload).toMatchObject({
      coworkerId: 'a',
      publicCardEnabled: true,
      defaultExposedSprites: 'all',
    })

    await harness.store.removePeer('a', 'cw_bbbbbbbbbbbbbbbb')
    expect(
      harness.calls.filter((call) => call.endpoint === 'peers.remove').at(-1)?.payload,
    ).toMatchObject({ coworkerId: 'a', peerNodeId: 'cw_bbbbbbbbbbbbbbbb' })

    await harness.store.acceptInvite('a', 'inv_1')
    expect(
      harness.calls.filter((call) => call.endpoint === 'invites.accept').at(-1)?.payload,
    ).toMatchObject({ coworkerId: 'a', inviteId: 'inv_1' })
    await harness.store.declineInvite('a', 'inv_2')
    expect(
      harness.calls.filter((call) => call.endpoint === 'invites.decline').at(-1)?.payload,
    ).toMatchObject({ coworkerId: 'a', inviteId: 'inv_2' })

    const dm = await harness.store.sendRoomMemberDm('a', 'lobby', 'main@cw_b', 'hello')
    expect(dm).toMatchObject({ delivered: true })
    expect(
      harness.calls.filter((call) => call.endpoint === 'rooms.memberDm').at(-1)?.payload,
    ).toMatchObject({
      coworkerId: 'a',
      roomId: 'lobby',
      targetMemberId: 'main@cw_b',
      content: 'hello',
    })
  })
})

function migrationTombstone(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    new_host_node_id: 'cw_bbbbbbbbbbbbbbbb',
    new_host_name: 'Beta host',
    new_host_endpoints: ['https://beta.example.com'],
    new_room_id: 'beta',
    migrated_at: '2026-01-03T00:00:00.000Z',
    migrated_by: 'user',
    ...overrides,
  }
}

function migrationRequest(
  requestId: string,
  status: 'pending' | 'accepted' | 'declined' = 'pending',
): Record<string, unknown> {
  return {
    request_id: requestId,
    room_id: 'lobby',
    room_name: 'Lobby',
    old_host_node_id: 'cw_cccccccccccccccc',
    new_host_node_id: 'cw_bbbbbbbbbbbbbbbb',
    new_host_name: 'Beta host',
    new_host_card_bundle: 'coworker-card:v1:beta',
    new_host_endpoints: ['https://beta.example.com'],
    requester_name: 'Gamma',
    status,
    created_at: '2026-01-03T00:00:00.000Z',
    updated_at: '2026-01-03T00:00:00.000Z',
  }
}

describe('CoworkerStore room migration state', () => {
  it('applies tombstoned rooms, dedupes migration requests, and stores live progress', async () => {
    const base = baseline({
      coworkers: [
        { ...coworker('a', 'Alpha'), nodeId: 'cw_aaaaaaaaaaaaaaaa' },
        { ...coworker('b', 'Beta'), nodeId: 'cw_bbbbbbbbbbbbbbbb' },
      ],
    })
    const harness = fakeStore(
      {
        'peers.overview': () =>
          ok({
            coworkers: [],
            roomFederation: {},
            pendingInvites: [],
            pendingMigrationRequests: [
              { coworkerId: 'b', coworkerName: 'Beta', request: migrationRequest('mreq_seed') },
            ],
          }),
      },
      base,
    )
    await harness.store.loadBaseline()
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().pendingMigrationRequests).toHaveLength(1)
    })

    harness.store.applyEvent('coworker.room.migrated', {
      coworkerId: 'a',
      room: room('lobby', 'Lobby'),
      tombstone: migrationTombstone({ new_room_id: 'lobby-new' }),
    })
    const migrated = harness.store
      .getSnapshot()
      .details['a']?.rooms.find((entry) => entry.id === 'lobby')
    expect(migrated?.migrated_to).toMatchObject({
      new_host_node_id: 'cw_bbbbbbbbbbbbbbbb',
      new_room_id: 'lobby-new',
    })
    expect(
      harness.store.getSnapshot().details['a']?.channels.find((entry) => entry.id === 'room:lobby'),
    ).toBeDefined()

    const requestEvent = {
      coworkerId: 'a',
      request: migrationRequest('mreq_sse'),
    }
    harness.store.applyEvent('coworker.migration.request', requestEvent)
    harness.store.applyEvent('coworker.migration.request', requestEvent)
    expect(
      harness.store
        .getSnapshot()
        .pendingMigrationRequests.filter((entry) => entry.request.request_id === 'mreq_sse'),
    ).toHaveLength(1)

    harness.store.applyEvent('coworker.migration.request', {
      coworkerId: 'a',
      request: migrationRequest('mreq_sse', 'accepted'),
    })
    expect(
      harness.store
        .getSnapshot()
        .pendingMigrationRequests.some((entry) => entry.request.request_id === 'mreq_sse'),
    ).toBe(false)

    harness.store.applyEvent('coworker.migration.progress', {
      stage: 'attachments',
      roomId: 'lobby',
      roomName: 'Lobby',
      roomIndex: 0,
      totalRooms: 2,
      transferredAttachments: 1,
      totalAttachments: 3,
    })
    expect(harness.store.getSnapshot().migrationProgress).toMatchObject({
      stage: 'attachments',
      roomName: 'Lobby',
      roomIndex: 0,
      totalRooms: 2,
      transferredAttachments: 1,
      totalAttachments: 3,
    })
  })

  it('jumps to the new host only when that node is connected in this DSH', async () => {
    const base = baseline({
      coworkers: [
        { ...coworker('a', 'Alpha'), nodeId: 'cw_aaaaaaaaaaaaaaaa' },
        { ...coworker('b', 'Beta'), nodeId: 'cw_bbbbbbbbbbbbbbbb' },
      ],
    })
    const harness = fakeStore(
      {
        'coworkers.status': () => ok(coworker('b', 'Beta')),
        'rooms.list': () => ok({ rooms: [room('gamma', 'Gamma')] }),
      },
      base,
    )
    await harness.store.loadBaseline()
    expect(
      await harness.store.jumpToMigratedRoom({
        new_host_node_id: 'cw_bbbbbbbbbbbbbbbb',
        new_host_endpoints: ['https://beta.example.com'],
        new_room_id: 'beta',
      }),
    ).toBe(true)
    expect(harness.store.getSnapshot().activeCoworkerId).toBe('b')
    expect(harness.store.getSnapshot().activeChannelId).toBe('room:beta')

    // An unloaded room is fetched before selection.
    expect(
      await harness.store.jumpToMigratedRoom({
        new_host_node_id: 'cw_bbbbbbbbbbbbbbbb',
        new_host_endpoints: [],
        new_room_id: 'gamma',
      }),
    ).toBe(true)
    expect(harness.store.getSnapshot().activeChannelId).toBe('room:gamma')
    expect(
      harness.calls.some(
        (call) => call.endpoint === 'rooms.list' && call.payload['coworkerId'] === 'b',
      ),
    ).toBe(true)

    expect(
      await harness.store.jumpToMigratedRoom({
        new_host_node_id: 'cw_unknown0000000000',
        new_host_endpoints: [],
        new_room_id: 'beta',
      }),
    ).toBe(false)
  })

  it('forwards every migration action and refreshes peers, rooms, and progress', async () => {
    const base = baseline({
      coworkers: [
        { ...coworker('a', 'Alpha'), nodeId: 'cw_aaaaaaaaaaaaaaaa' },
        { ...coworker('b', 'Beta'), nodeId: 'cw_bbbbbbbbbbbbbbbb' },
      ],
    })
    const resultPayload = {
      batchId: 'batch-1',
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      targetNodeId: 'cw_bbbbbbbbbbbbbbbb',
      targetEndpoints: ['https://beta.example.com'],
      receipts: [
        {
          roomId: 'lobby',
          roomName: 'Lobby',
          newRoomId: 'lobby-new',
          ok: true,
          importedMessages: 4,
          importedCursors: 2,
          totalAttachments: 1,
          transferredAttachments: 1,
          failedAttachments: [],
          tombstone: migrationTombstone({ new_room_id: 'lobby-new' }),
        },
      ],
    }
    let accepted = false
    let declined = false
    const harness = fakeStore(
      {
        'peers.overview': () =>
          ok({
            coworkers: [],
            roomFederation: {},
            pendingInvites: [],
            pendingMigrationRequests: [
              ...(accepted
                ? []
                : [
                    {
                      coworkerId: 'a',
                      coworkerName: 'Alpha',
                      request: migrationRequest('mreq_1'),
                    },
                  ]),
              ...(declined
                ? []
                : [
                    {
                      coworkerId: 'a',
                      coworkerName: 'Alpha',
                      request: migrationRequest('mreq_2'),
                    },
                  ]),
            ],
          }),
        'rooms.list': () => ok({ rooms: [] }),
        'coworkers.status': () => ok(coworker('a', 'Alpha')),
        'migration.preflight': () =>
          ok({
            sourceCoworkerId: 'a',
            targetCoworkerId: 'b',
            targetNodeId: 'cw_bbbbbbbbbbbbbbbb',
            targetEndpoints: ['https://beta.example.com'],
            resolvedEndpoints: ['https://beta.example.com'],
            overallStatus: 'yellow',
            rooms: [
              {
                roomId: 'lobby',
                roomName: 'Lobby',
                status: 'yellow',
                counts: { reachable: 1, missing_trust: 1, unreachable: 0 },
                targetEndpoints: ['https://beta.example.com'],
                resolvedEndpoints: ['https://beta.example.com'],
                participants: [
                  {
                    member_id: 'main',
                    display_name: 'Beta main',
                    node_id: 'cw_bbbbbbbbbbbbbbbb',
                    status: 'missing_trust',
                    reason_code: 'peer_missing_target_trust',
                    suggested_action: 'pair_owned_coworkers',
                  },
                ],
              },
            ],
            totalMessages: 4,
            totalAttachments: 1,
            totalAttachmentBytes: 512,
            ownedPairsToTrust: [
              {
                coworkerAId: 'a',
                coworkerBId: 'b',
                labelA: 'Alpha',
                labelB: 'Beta',
              },
            ],
            thirdPartyPeersToRequest: [],
          }),
        'migration.execute': () => ok(resultPayload),
        'migration.pairOwned': () => ok({ paired: ['a'], targetCoworkerId: 'b' }),
        'migration.requestPeerTrust': () => ok({ requests: [] }),
        'migration.requests.accept': () => {
          accepted = true
          return ok({ request: migrationRequest('mreq_1', 'accepted') })
        },
        'migration.requests.decline': () => {
          declined = true
          return ok({ request: migrationRequest('mreq_2', 'declined') })
        },
      },
      base,
    )
    await harness.store.loadBaseline()
    await vi.waitFor(() => {
      expect(harness.store.getSnapshot().pendingMigrationRequests).toHaveLength(2)
    })

    const preflight = await harness.store.preflightRoomMigration({
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomIds: ['lobby'],
      addressMappings: [{ from: 'https://old', to: 'https://new' }],
      probeReachability: false,
    })
    expect(preflight.overallStatus).toBe('yellow')
    expect(preflight.rooms[0]?.roomName).toBe('Lobby')
    expect(preflight.rooms[0]?.participants[0]).toMatchObject({
      display_name: 'Beta main',
      status: 'missing_trust',
      suggested_action: 'pair_owned_coworkers',
    })
    expect(
      harness.calls.filter((call) => call.endpoint === 'migration.preflight').at(-1)?.payload,
    ).toMatchObject({
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomIds: ['lobby'],
      addressMappings: [{ from: 'https://old', to: 'https://new' }],
      probeReachability: false,
    })

    harness.store.applyEvent('coworker.migration.progress', {
      stage: 'exporting',
      roomId: 'lobby',
    })
    const running = harness.store.executeRoomMigration({
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomIds: ['lobby'],
      addressMappings: [{ from: 'https://old', to: 'https://new' }],
    })
    expect(harness.store.getSnapshot().migrationProgress).toBeNull()
    const result = await running
    expect(result.receipts[0]).toMatchObject({
      roomId: 'lobby',
      ok: true,
      newRoomId: 'lobby-new',
      importedMessages: 4,
    })
    expect(
      harness.calls.filter((call) => call.endpoint === 'migration.execute').at(-1)?.payload,
    ).toMatchObject({
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomIds: ['lobby'],
      addressMappings: [{ from: 'https://old', to: 'https://new' }],
    })

    await harness.store.pairOwnedForMigration('b', ['a'])
    expect(
      harness.calls.filter((call) => call.endpoint === 'migration.pairOwned').at(-1)?.payload,
    ).toMatchObject({ targetCoworkerId: 'b', coworkerIds: ['a'] })

    await harness.store.requestPeerMigrationTrust({
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomId: 'lobby',
      peerNodeIds: ['cw_ext'],
      requesterName: 'Alice',
    })
    expect(
      harness.calls.filter((call) => call.endpoint === 'migration.requestPeerTrust').at(-1)
        ?.payload,
    ).toMatchObject({
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomId: 'lobby',
      peerNodeIds: ['cw_ext'],
      requesterName: 'Alice',
    })

    await harness.store.acceptMigrationRequest('a', 'mreq_1')
    expect(
      harness.store
        .getSnapshot()
        .pendingMigrationRequests.some((entry) => entry.request.request_id === 'mreq_1'),
    ).toBe(false)
    await harness.store.declineMigrationRequest('a', 'mreq_2')
    expect(harness.store.getSnapshot().pendingMigrationRequests).toHaveLength(0)
    expect(
      harness.calls.filter((call) => call.endpoint === 'migration.requests.accept').at(-1)?.payload,
    ).toMatchObject({ coworkerId: 'a', requestId: 'mreq_1' })
    expect(
      harness.calls.filter((call) => call.endpoint === 'migration.requests.decline').at(-1)
        ?.payload,
    ).toMatchObject({ coworkerId: 'a', requestId: 'mreq_2' })
  })
})

describe('CoworkerStore onboarding and guide preferences', () => {
  it('persists checklist skip/restore and restarts the walkthrough while preserving user name', async () => {
    let savedProfile: { name: string; prompted: boolean; checklistDismissed?: boolean } = {
      name: 'Alice',
      prompted: true,
    }
    const harness = fakeStore({
      'profile.setUserName': (payload) => {
        const nextName =
          payload['name'] === undefined ? savedProfile.name : String(payload['name']).trim()
        const nextPrompted = payload['prompted'] === undefined ? true : payload['prompted'] === true
        const nextDismissed =
          payload['checklistDismissed'] === undefined
            ? savedProfile.checklistDismissed === true
            : payload['checklistDismissed'] === true
        savedProfile = {
          name: nextName,
          prompted: nextPrompted,
          ...(nextDismissed ? { checklistDismissed: true } : {}),
        }
        return ok({ userProfile: savedProfile })
      },
    })
    await harness.store.loadBaseline()

    await harness.store.setChecklistDismissed(true)
    expect(harness.store.getSnapshot().userProfile).toEqual({
      name: 'Alice',
      prompted: true,
      checklistDismissed: true,
    })

    await harness.store.setChecklistDismissed(false)
    expect(harness.store.getSnapshot().userProfile).toEqual({
      name: 'Alice',
      prompted: true,
    })

    harness.store.setView('settings')
    await harness.store.setChecklistDismissed(true)
    await harness.store.restartGuide()
    expect(harness.store.getSnapshot().userProfile).toEqual({
      name: 'Alice',
      prompted: false,
    })
    expect(harness.store.getSnapshot().view).toBe('chat')
  })
})
