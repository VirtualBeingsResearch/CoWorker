import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureLogging, resetLogging } from '@coworker/core'
import {
  ChannelActivityStore,
  ChannelRegistry,
  channelActivityPath,
  channelStateDir,
  formatLocalTimestamp,
  createInMemoryChannelContext,
} from '@coworker/channels'
import {
  TelegramChannel,
  TelegramChannelManager,
  TelegramState,
  TelegramStateStore,
  telegramStatePath,
  trTelegram,
  type TelegramBotLike,
  type TelegramChatLike,
  type TelegramUpdateLike,
} from '@coworker/plugin-channel-telegram'
import { WeComChannelManager, type WeComWebSocketLike } from '@coworker/plugin-channel-wecom'
import { WeixinChannelManager } from '@coworker/plugin-channel-weixin'

const tmpDirs: string[] = []

afterEach(() => {
  resetLogging()
  vi.restoreAllMocks()
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

/** The logger's console lines for one test, every level included. */
function captureLogs() {
  const lines: string[] = []
  configureLogging({
    consoleLevel: 'debug',
    colorize: false,
    writeConsole: (line) => lines.push(line),
  })
  return lines
}

/** What a console line carries after its time: the level and the scope. */
const logPrefix = (level: 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR', scope: string) =>
  `| ${level.padEnd(8)} | [${scope}] `

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

const LOCAL_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('channel activity (Python channel_activity.json)', () => {
  it('formats local timestamps with second precision and offset', () => {
    const date = new Date(2026, 10, 28, 9, 5, 7)
    const minutes = -date.getTimezoneOffset()
    const sign = minutes >= 0 ? '+' : '-'
    const absolute = Math.abs(minutes)
    const offset = `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`
    expect(formatLocalTimestamp(date)).toBe(`2026-11-28T09:05:07${offset}`)
  })

  it('keeps times in memory without a file and in the file with one', () => {
    const memory = new ChannelActivityStore()
    memory.recordSent('tg:default:1')
    expect(memory.activityFor('tg:default:1').last_sent_at).toMatch(LOCAL_ISO)
    expect(memory.activityFor('tg:default:1').last_received_at).toBeNull()
    expect(memory.activityFor('nobody')).toEqual({ last_sent_at: null, last_received_at: null })

    const dir = tmpDir('coworker-activity-')
    const file = channelActivityPath(dir)
    expect(file).toBe(path.join(dir, 'memory', 'channel_activity.json'))
    const first = new ChannelActivityStore(file)
    first.recordReceived('weixin:bot-a')
    first.recordSent('weixin:bot-a')
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as {
      version: number
      participants: Record<string, { last_sent_at: string; last_received_at: string }>
    }
    expect(onDisk.version).toBe(1)
    expect(Object.keys(onDisk.participants)).toEqual(['weixin:bot-a'])
    expect(onDisk.participants['weixin:bot-a']?.last_sent_at).toMatch(LOCAL_ISO)
    // A new store, as after a restart, reads back what was written.
    const second = new ChannelActivityStore(file)
    expect(second.activityFor('weixin:bot-a')).toEqual(onDisk.participants['weixin:bot-a'])
  })

  it('merges the entries of stores that share one file', () => {
    const dir = tmpDir('coworker-activity-merge-')
    const file = channelActivityPath(dir)
    const telegram = new ChannelActivityStore(file)
    const weixin = new ChannelActivityStore(file)
    telegram.recordSent('tg:default:1')
    weixin.recordSent('weixin:bot-a')
    telegram.recordReceived('tg:default:1')
    const participants = Object.keys(
      (JSON.parse(readFileSync(file, 'utf8')) as { participants: Record<string, unknown> })
        .participants,
    )
    expect(participants.sort()).toEqual(['tg:default:1', 'weixin:bot-a'])
    expect(telegram.activityFor('weixin:bot-a').last_sent_at).toBeNull()
  })

  it('ignores a file it cannot use and survives a failed write', () => {
    const dir = tmpDir('coworker-activity-bad-')
    const file = channelActivityPath(dir)
    mkdirSync(path.dirname(file), { recursive: true })
    const lines = captureLogs()
    for (const content of ['{not json', '{"version": 2, "participants": {}}', '[]']) {
      writeFileSync(file, content)
      const store = new ChannelActivityStore(file)
      expect(store.participantIds()).toEqual([])
    }
    // The unreadable file is logged as a warning; the other two are merely not used.
    expect(
      lines.filter(
        (line) =>
          line.includes(logPrefix('WARNING', 'channels.activity')) &&
          line.includes('Failed to read channel activity'),
      ),
    ).toHaveLength(1)
    // Entries that are not objects are dropped, valid ones kept.
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        participants: { ok: { last_sent_at: '2026-11-28T09:00:00+08:00' }, broken: 5 },
      }),
    )
    expect(new ChannelActivityStore(file).activityFor('ok')).toEqual({
      last_sent_at: '2026-11-28T09:00:00+08:00',
      last_received_at: null,
    })
    // A write that cannot happen is logged, not thrown, and loses nothing.
    // (The store's temp file carries a random suffix, so the failure is
    // simulated by turning the target path itself into a directory and
    // restoring the JSON afterwards.)
    const originalJson = readFileSync(file, 'utf8')
    rmSync(file)
    mkdirSync(file)
    const store = new ChannelActivityStore(file)
    expect(() => store.recordSent('tg:default:1')).not.toThrow()
    // The warning names the store and carries the reason on the line.
    expect(lines.at(-1)).toMatch(
      /WARNING {2}\| \[channels\.activity\] Failed to persist channel activity: \S/,
    )
    rmSync(file, { recursive: true })
    writeFileSync(file, originalJson)
    expect(new ChannelActivityStore(file).activityFor('ok').last_sent_at).toBe(
      '2026-11-28T09:00:00+08:00',
    )
  })
})

describe('Telegram state (Python telegram/state.py)', () => {
  it('resets the offset and chats only for a different Bot', () => {
    const state = new TelegramState()
    expect(state.resetForBot(111)).toBe(true)
    expect(state.resetForBot(111)).toBe(false)
    state.offset = 50
    state.contacts.set(42, { chatId: 42, kind: 'private', displayName: 'Ada', username: 'ada' })
    expect(state.resetForBot(222)).toBe(true)
    expect(state.offset).toBe(0)
    expect(state.contacts.size).toBe(0)
    expect(state.botUserId).toBe(222)
  })

  it('round-trips offset and contacts without the token', () => {
    const dir = tmpDir('coworker-telegram-state-')
    const file = telegramStatePath(dir, 'main')
    expect(file).toBe(path.join(dir, 'memory', 'telegram', 'main.json'))
    const store = new TelegramStateStore(file)
    expect(store.load()).toEqual(new TelegramState())

    const state = new TelegramState({ botUserId: 777, offset: 41 })
    state.contacts.set(-7, { chatId: -7, kind: 'group', displayName: 'Team', username: '' })
    state.contacts.set(42, { chatId: 42, kind: 'private', displayName: 'Ada', username: 'ada' })
    store.save(state)
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('token')
    const parsed = JSON.parse(raw) as {
      version: number
      bot_user_id: number
      offset: number
      contacts: Array<{ chat_id: number }>
    }
    expect(parsed.version).toBe(1)
    expect(parsed.bot_user_id).toBe(777)
    expect(parsed.offset).toBe(41)
    // Contacts are stored sorted by chat id.
    expect(parsed.contacts.map((c) => c.chat_id)).toEqual([-7, 42])

    const loaded = store.load()
    expect(loaded.botUserId).toBe(777)
    expect(loaded.offset).toBe(41)
    expect(loaded.contacts.get(42)).toEqual({
      chatId: 42,
      kind: 'private',
      displayName: 'Ada',
      username: 'ada',
    })
  })

  it('falls back to an empty state for an unusable file and drops bad contacts', () => {
    const dir = tmpDir('coworker-telegram-state-bad-')
    const file = telegramStatePath(dir, 'main')
    mkdirSync(path.dirname(file), { recursive: true })
    const lines = captureLogs()
    writeFileSync(file, '{not json')
    expect(new TelegramStateStore(file).load()).toEqual(new TelegramState())
    // The unusable file is one warning of the state store, with the reason after the text.
    expect(lines).toHaveLength(1)
    const text = trTelegram('channel.telegram.state_load_failed', { error: '' }).trimEnd()
    const line = lines[0] ?? ''
    expect(line).toContain(`${logPrefix('WARNING', 'channels.telegramState')}${text}`)
    expect(line.slice(line.indexOf(text) + text.length)).toMatch(/^:? ?\S/)
    writeFileSync(file, JSON.stringify({ version: 9, offset: 5 }))
    expect(new TelegramStateStore(file).load()).toEqual(new TelegramState())
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        bot_user_id: 'not-a-number',
        offset: -4,
        contacts: [
          { chat_id: 42, kind: 'private', display_name: 'Ada', username: '' },
          { chat_id: 'x', kind: 'private' },
          { chat_id: 43, kind: 'robot' },
        ],
      }),
    )
    const loaded = new TelegramStateStore(file).load()
    expect(loaded.botUserId).toBeNull()
    expect(loaded.offset).toBe(0)
    expect([...loaded.contacts.keys()]).toEqual([42])
  })
})

function createPollingBot(script: Array<Array<TelegramUpdateLike>>, me = { id: 424242 }) {
  const sent: Array<{ chatId: number | string; text: string }> = []
  const offsets: number[] = []
  const bot: TelegramBotLike = {
    on() {},
    api: {
      async sendMessage(chatId, text) {
        sent.push({ chatId, text })
        return { message_id: 1 }
      },
      getMe: async () => me,
      async getUpdates(args, signal) {
        offsets.push(args.offset)
        const batch = script.shift()
        if (batch) return batch
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('poll aborted')), {
            once: true,
          })
        })
      },
    },
    start() {},
    stop() {},
  }
  return { bot, sent, offsets }
}

const update = (updateId: number, chat: TelegramChatLike, text: string): TelegramUpdateLike => ({
  update_id: updateId,
  message: {
    chat: { type: 'private', ...chat },
    from: { id: 1 },
    text,
  },
})

describe('channel state directory (Python memory.db_path)', () => {
  it('keeps channel state in the configured directory instead of <dataDir>/memory', async () => {
    const dir = tmpDir('coworker-channel-state-dir-')
    const stateDir = path.join(dir, 'elsewhere', 'memory')
    mkdirSync(stateDir, { recursive: true })

    // Unset or blank keeps the default next to the data directory.
    expect(channelStateDir(dir)).toBe(path.join(dir, 'memory'))
    expect(channelStateDir(dir, '  ')).toBe(path.join(dir, 'memory'))
    expect(channelActivityPath(dir, stateDir)).toBe(path.join(stateDir, 'channel_activity.json'))
    expect(telegramStatePath(dir, 'default', stateDir)).toBe(
      path.join(stateDir, 'telegram', 'default.json'),
    )

    // Telegram writes its offset and the activity times there.
    const polling = createPollingBot([[update(10, { id: 42, first_name: 'Ada' }, 'hello')]])
    const telegramRegistry = new ChannelRegistry(
      undefined,
      undefined,
      new ChannelActivityStore(channelActivityPath(dir, stateDir)),
    )
    const telegram = new TelegramChannel({
      context: telegramRegistry.createContext('telegram', {
        dataDir: dir,
        stateDir,
        workspaceRoot: '',
      }),
      botToken: 'tok',
      retrySeconds: 0.02,
      createBot: () => polling.bot,
    })
    telegramRegistry.register(telegram)
    await telegramRegistry.startAll(async () => {})
    await waitFor(() => polling.offsets.length >= 2)
    await telegramRegistry.stopAll()
    const saved = JSON.parse(
      readFileSync(path.join(stateDir, 'telegram', 'default.json'), 'utf8'),
    ) as { bot_user_id: number; offset: number }
    expect(saved).toMatchObject({ bot_user_id: 424242, offset: 11 })
    const activity = JSON.parse(
      readFileSync(path.join(stateDir, 'channel_activity.json'), 'utf8'),
    ) as { participants: Record<string, { last_received_at: string }> }
    expect(activity.participants['tg:default:42']?.last_received_at).toMatch(LOCAL_ISO)

    // Weixin reads the accounts it was paired with from there.
    writeFileSync(
      path.join(stateDir, 'weixin_connections.json'),
      JSON.stringify({
        connections: [
          {
            bot_instance_id: 'wx-bot-1',
            token: 'tok',
            base_url: 'https://ilink.invalid',
            weixin_user_id: 'owner',
            display_name: 'Main',
            enabled: true,
          },
        ],
      }),
    )
    const weixin = new WeixinChannelManager({ dataDir: dir, stateDir })
    expect(weixin.listConnections().map((c) => c.participant_id)).toContain('weixin:wx-bot-1')

    // WeCom reads the chat map of each Bot from there as well.
    writeFileSync(
      path.join(stateDir, 'wecom_contacts_corp.json'),
      JSON.stringify({ alice: 'single' }),
    )
    const ws: WeComWebSocketLike = {
      readyState: 1,
      addEventListener(type: string, listener: (ev: never) => void) {
        if (type === 'open') queueMicrotask(() => listener(undefined as never))
      },
      send() {},
      close() {},
    }
    const wecom = new WeComChannelManager({
      bots: { corp: { enabled: true, bot_id: 'bot', secret: 'sec' } },
      createWebSocket: () => ws,
    })
    const wecomRegistry = new ChannelRegistry()
    wecomRegistry.registerDescriptor(
      { id: 'wecom', displayName: 'WeCom', prefixes: ['wecom:'], requiresKnownParticipant: true },
      wecom,
      {
        trustTier: 'builtin',
      },
    )
    wecomRegistry.setContextFactory((id) =>
      wecomRegistry.createContext(id, { dataDir: dir, stateDir, workspaceRoot: '' }),
    )
    await wecomRegistry.startAll(async () => {})
    expect(wecom.knownParticipantIds()).toContain('wecom:corp:single:alice')
    await wecomRegistry.stopAll()

    // The default location is left alone.
    expect(existsSync(path.join(dir, 'memory'))).toBe(false)
  })
})

describe('channel state across restarts', () => {
  it('resumes Telegram from its saved offset, contacts, and activity', async () => {
    const dir = tmpDir('coworker-telegram-resume-')
    const run = async (script: Array<Array<TelegramUpdateLike>>) => {
      const polling = createPollingBot(script)
      const registry = new ChannelRegistry(
        undefined,
        undefined,
        new ChannelActivityStore(channelActivityPath(dir)),
      )
      const channel = new TelegramChannel({
        context: registry.createContext('telegram', { dataDir: dir, workspaceRoot: '' }),
        botToken: 'tok',
        retrySeconds: 0.02,
        createBot: () => polling.bot,
      })
      registry.register(channel)
      const received: string[] = []
      await registry.startAll(async (msg) => {
        received.push(msg.content)
      })
      return { polling, channel, registry, received }
    }

    // First run: two chats write to the Bot.
    const first = await run([
      [update(10, { id: 42, first_name: 'Ada' }, 'hello')],
      [update(11, { id: -7, title: 'Team', type: 'supergroup' }, 'group post')],
    ])
    await waitFor(() => first.polling.offsets.length >= 3)
    first.registry.access.setRule('telegram', {})
    await first.channel.send({ participant_id: 'tg:default:42', content: 'hi Ada' })
    await first.registry.stopAll()

    const stateFile = telegramStatePath(dir, 'default')
    const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      bot_user_id: number
      offset: number
      contacts: Array<{ chat_id: number; kind: string; display_name: string }>
    }
    expect(saved.bot_user_id).toBe(424242)
    // The offset moved past the last delivered update.
    expect(saved.offset).toBe(12)
    expect(saved.contacts).toEqual([
      { chat_id: -7, kind: 'group', display_name: 'Team', username: '' },
      { chat_id: 42, kind: 'private', display_name: 'Ada', username: '' },
    ])
    const activity = JSON.parse(readFileSync(channelActivityPath(dir), 'utf8')) as {
      participants: Record<string, { last_sent_at: string; last_received_at: string }>
    }
    expect(activity.participants['tg:default:42']?.last_sent_at).toMatch(LOCAL_ISO)
    expect(activity.participants['tg:default:42']?.last_received_at).toMatch(LOCAL_ISO)
    expect(activity.participants['tg:default:-7']?.last_received_at).toMatch(LOCAL_ISO)
    const before = first.channel.listConnections().find((c) => c.participant_id === 'tg:default:42')

    // Second run: the Bot resumes where it stopped and knows its chats at once.
    const second = await run([])
    await waitFor(() => second.polling.offsets.length >= 1)
    expect(second.polling.offsets[0]).toBe(12)
    // Contacts come back sorted by chat id.
    expect(second.channel.knownParticipantIds()).toEqual(['tg:default:-7', 'tg:default:42'])
    expect(second.channel.resolveParticipant('42')).toBe('tg:default:42')
    const after = second.channel.listConnections().find((c) => c.participant_id === 'tg:default:42')
    expect(after).toMatchObject({
      display_name: 'Ada',
      kind: 'telegram:private',
      last_sent_at: before?.last_sent_at,
      last_received_at: before?.last_received_at,
    })
    await second.registry.stopAll()

    // A different Bot behind the same instance starts over: old offset and chats do not carry over.
    const otherBot = createPollingBot([], { id: 999 })
    const thirdChannel = new TelegramChannel({
      context: createInMemoryChannelContext({ channelId: 'telegram', dataDir: dir }),
      botToken: 'other',
      retrySeconds: 0.02,
      createBot: () => otherBot.bot,
    })
    const thirdRegistry = new ChannelRegistry()
    thirdRegistry.register(thirdChannel)
    await thirdRegistry.startAll(async () => {})
    await waitFor(() => otherBot.offsets.length >= 1)
    expect(otherBot.offsets[0]).toBe(0)
    expect(thirdChannel.knownParticipantIds()).toEqual([])
    await thirdRegistry.stopAll()
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({
      bot_user_id: 999,
      offset: 0,
      contacts: [],
    })
  })

  it('shares one activity store between the Bot instances of a manager', async () => {
    const dir = tmpDir('coworker-telegram-manager-')
    let handler: ((ctx: unknown) => Promise<void> | void) | null = null
    const manager = new TelegramChannelManager({
      bots: { main: { enabled: true, bot_token: 'tok' } },
      createBot: () =>
        ({
          on(_filter: string, h: (ctx: unknown) => unknown) {
            handler = h as (ctx: unknown) => Promise<void> | void
          },
          api: {
            async sendMessage() {
              return { message_id: 1 }
            },
          },
          start() {},
          stop() {},
        }) as unknown as TelegramBotLike,
    })
    const registry = new ChannelRegistry(
      undefined,
      undefined,
      new ChannelActivityStore(channelActivityPath(dir, dir)),
    )
    registry.registerDescriptor(
      {
        id: 'telegram',
        displayName: 'Telegram',
        prefixes: ['tg:'],
        requiresKnownParticipant: true,
      },
      manager,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: dir, stateDir: dir, workspaceRoot: '' }),
    )
    await registry.startAll(async () => {})
    await handler!({ chat: { id: 5, type: 'private' }, from: { id: 5 }, message: { text: 'hi' } })
    await manager.send({ participant_id: 'tg:main:5', content: 'ho' })
    expect(manager.listConnections()[0]).toMatchObject({
      participant_id: 'tg:main:5',
      last_sent_at: expect.stringMatching(LOCAL_ISO),
      last_received_at: expect.stringMatching(LOCAL_ISO),
    })
    // Known chats survive through the per-instance state file as well.
    await registry.stopAll()
    const fresh = new TelegramChannelManager({
      bots: { main: { enabled: true, bot_token: 'tok' } },
      createBot: () =>
        ({
          on() {},
          api: {
            async sendMessage() {
              return { message_id: 1 }
            },
          },
          start() {},
          stop() {},
        }) as unknown as TelegramBotLike,
    })
    const freshRegistry = new ChannelRegistry(
      undefined,
      undefined,
      new ChannelActivityStore(channelActivityPath(dir, dir)),
    )
    freshRegistry.registerDescriptor(
      {
        id: 'telegram',
        displayName: 'Telegram',
        prefixes: ['tg:'],
        requiresKnownParticipant: true,
      },
      fresh,
      {
        trustTier: 'builtin',
      },
    )
    freshRegistry.setContextFactory((id) =>
      freshRegistry.createContext(id, { dataDir: dir, stateDir: dir, workspaceRoot: '' }),
    )
    await freshRegistry.startAll(async () => {})
    expect(fresh.listConnections()[0]).toMatchObject({
      participant_id: 'tg:main:5',
      last_received_at: expect.stringMatching(LOCAL_ISO),
    })
    await freshRegistry.stopAll()
  })

  it('restores WeCom and Weixin activity times after a restart', async () => {
    const dir = tmpDir('coworker-activity-channels-')
    mkdirSync(path.join(dir, 'memory'), { recursive: true })
    writeFileSync(
      path.join(dir, 'memory', 'weixin_connections.json'),
      JSON.stringify({
        connections: [
          {
            bot_instance_id: 'wx-bot-1',
            token: 'tok',
            base_url: 'https://ilink.invalid',
            weixin_user_id: 'wx-user',
            display_name: 'Wx',
            enabled: true,
          },
        ],
      }),
    )
    const emit = (type: string, evt: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(evt as never)
    }
    const listeners = new Map<string, Array<(ev: never) => void>>()
    const ws: WeComWebSocketLike = {
      readyState: 1,
      addEventListener(type: string, listener: (ev: never) => void) {
        const list = listeners.get(type) ?? []
        list.push(listener)
        listeners.set(type, list)
        if (type === 'open') queueMicrotask(() => listener(undefined as never))
      },
      send(raw: string) {
        const frame = JSON.parse(raw) as { headers?: { req_id?: string } }
        queueMicrotask(() =>
          emit('message', {
            data: JSON.stringify({ headers: { req_id: frame.headers?.req_id }, errcode: 0 }),
          }),
        )
      },
      close() {},
    }
    const registry = new ChannelRegistry(
      undefined,
      undefined,
      new ChannelActivityStore(channelActivityPath(dir)),
    )
    const wecom = new WeComChannelManager({
      bots: { corp: { enabled: true, bot_id: 'bot', secret: 'sec' } },
      createWebSocket: () => ws,
    })
    const weixin = new WeixinChannelManager({
      dataDir: dir,
      enabled: true,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        if (String(input).endsWith('/ilink/bot/getupdates')) {
          const cursor = String(
            (JSON.parse(String(init?.body ?? '{}')) as { get_updates_buf?: string })
              .get_updates_buf ?? '',
          )
          await new Promise((r) => setTimeout(r, 5))
          return new Response(
            JSON.stringify(
              cursor === ''
                ? {
                    get_updates_buf: 'cur-1',
                    msgs: [
                      {
                        message_id: 'm1',
                        message_type: 1,
                        from_user_id: 'wx-user',
                        context_token: 'ctx',
                        session_id: 'sess',
                        item_list: [{ type: 1, text_item: { text: 'hi' } }],
                      },
                    ],
                  }
                : { msgs: [] },
            ),
          )
        }
        return new Response(JSON.stringify({ ret: 0 }))
      }) as typeof fetch,
    })
    registry.registerDescriptor(
      { id: 'wecom', displayName: 'WeCom', prefixes: ['wecom:'], requiresKnownParticipant: true },
      wecom,
      {
        trustTier: 'builtin',
      },
    )
    registry.registerDescriptor(
      {
        id: 'weixin',
        displayName: 'Weixin Claw',
        prefixes: ['weixin:'],
        requiresKnownParticipant: true,
      },
      weixin,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: dir, workspaceRoot: '' }),
    )
    await registry.startAll(async () => {})
    emit('message', {
      data: JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req-1' },
        body: {
          msgid: 'm1',
          chattype: 'single',
          from: { userid: 'alice' },
          msgtype: 'text',
          text: { content: 'hi' },
        },
      }),
    })
    await waitFor(() =>
      Boolean(
        weixin.listConnections().find((c) => c.participant_id === 'weixin:wx-bot-1')
          ?.last_received_at,
      ),
    )
    await wecom.send({ participant_id: 'wecom:corp:single:alice', content: 'ho' })
    const wecomBefore = wecom
      .listConnections()
      .find((c) => c.participant_id === 'wecom:corp:single:alice')
    const weixinBefore = weixin
      .listConnections()
      .find((c) => c.participant_id === 'weixin:wx-bot-1')
    expect(wecomBefore).toMatchObject({
      last_sent_at: expect.stringMatching(LOCAL_ISO),
      last_received_at: expect.stringMatching(LOCAL_ISO),
    })
    await registry.stopAll()

    // Everything the channels remembered about activity is in the one file.
    const participants = Object.keys(
      (
        JSON.parse(readFileSync(channelActivityPath(dir), 'utf8')) as {
          participants: Record<string, unknown>
        }
      ).participants,
    )
    expect(participants.sort()).toEqual(['wecom:corp:single:alice', 'weixin:wx-bot-1'])
    // A fresh process reads it back.
    const freshRegistry = new ChannelRegistry(
      undefined,
      undefined,
      new ChannelActivityStore(channelActivityPath(dir)),
    )
    const freshWecom = new WeComChannelManager({
      bots: { corp: { enabled: true, bot_id: 'bot', secret: 'sec' } },
      createWebSocket: () => ws,
    })
    const freshWeixin = new WeixinChannelManager({
      dataDir: dir,
      enabled: false,
      fetchImpl: (async () => new Response('{}')) as typeof fetch,
    })
    freshRegistry.registerDescriptor(
      { id: 'wecom', displayName: 'WeCom', prefixes: ['wecom:'], requiresKnownParticipant: true },
      freshWecom,
      {
        trustTier: 'builtin',
      },
    )
    freshRegistry.registerDescriptor(
      {
        id: 'weixin',
        displayName: 'Weixin Claw',
        prefixes: ['weixin:'],
        requiresKnownParticipant: true,
      },
      freshWeixin,
      {
        trustTier: 'builtin',
      },
    )
    freshRegistry.setContextFactory((id) =>
      freshRegistry.createContext(id, { dataDir: dir, workspaceRoot: '' }),
    )
    await freshRegistry.startAll(async () => {})
    await waitFor(() => freshWecom.listConnections().length > 0)
    expect(
      freshWecom.listConnections().find((c) => c.participant_id === 'wecom:corp:single:alice'),
    ).toMatchObject({
      last_sent_at: wecomBefore?.last_sent_at,
      last_received_at: wecomBefore?.last_received_at,
    })
    expect(
      freshWeixin.listConnections().find((c) => c.participant_id === 'weixin:wx-bot-1'),
    ).toMatchObject({
      last_sent_at: null,
      last_received_at: weixinBefore?.last_received_at,
    })
    await freshRegistry.stopAll()
    expect(existsSync(channelActivityPath(dir))).toBe(true)
  })
})
