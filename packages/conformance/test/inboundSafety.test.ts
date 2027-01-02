import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureLogging, resetLogging, tr } from '@coworker/core'
import {
  ChannelAccessDeniedError,
  ChannelAccessPolicy,
  ChannelRegistry,
  ChannelTrafficStore,
  type ChannelAdapter,
  type InboundChannelMessage,
  type InboundHandler,
  createInMemoryChannelContext,
} from '@coworker/channels'
import {
  TelegramChannel,
  trTelegram,
  type TelegramBotLike,
  type TelegramUpdateLike,
} from '@coworker/plugin-channel-telegram'
import {
  WeComChannelManager,
  trWeCom,
  type WeComWebSocketLike,
} from '@coworker/plugin-channel-wecom'
import { WeixinChannelManager } from '@coworker/plugin-channel-weixin'

const DENIED_REPLY = tr('channel.access.inbound_denied_reply')
/** Every Telegram message starts with the channel-owned chat header. */
const chatHeader = (kind: 'private' | 'group' | 'channel') =>
  trTelegram('channel.telegram.chat_header', { type: trTelegram(`channel.telegram.chat_${kind}`) })
const tmpDirs: string[] = []

afterEach(() => {
  resetLogging()
  vi.restoreAllMocks()
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/**
 * Run `run` while watching for rejections nobody handled. Node reports them
 * after the current macrotask, so the extra tick at the end is what makes the
 * assertion meaningful.
 */
async function expectNoUnhandledRejection(run: () => Promise<void>): Promise<void> {
  const seen: unknown[] = []
  const listener = (reason: unknown) => {
    seen.push(reason)
  }
  process.on('unhandledRejection', listener)
  try {
    await run()
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    process.off('unhandledRejection', listener)
  }
  expect(seen).toEqual([])
}

/**
 * The logger's console lines for one test, taken from the logger itself:
 * every level by default, or what the console shows from `consoleLevel` up.
 */
function captureLogs(consoleLevel: 'debug' | 'info' = 'debug') {
  const lines: string[] = []
  configureLogging({ consoleLevel, colorize: false, writeConsole: (line) => lines.push(line) })
  return lines
}

/** What a console line carries after its time: the level and the scope. */
const logPrefix = (level: 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR', scope: string) =>
  `| ${level.padEnd(8)} | [${scope}] `

interface PollingBotScript {
  /** One entry per `getUpdates` call; the bot hangs (until aborted) once the script is exhausted. */
  updates: Array<Array<TelegramUpdateLike>>
  me?: () => Promise<unknown>
}

function createPollingBot(script: PollingBotScript) {
  const sent: Array<{ chatId: number | string; text: string }> = []
  const getCalls: Array<{ offset: number; timeout: number; allowed_updates?: string[] }> = []
  const state = {
    startCalled: false,
    stopped: false,
    errorHandler: null as ((err: unknown) => void) | null,
  }
  const bot: TelegramBotLike = {
    on() {},
    api: {
      async sendMessage(chatId, text) {
        sent.push({ chatId, text })
        return { message_id: 1 }
      },
      getMe: script.me ?? (async () => ({ id: 424242 })),
      async getUpdates(args, signal) {
        getCalls.push(args)
        const batch = script.updates.shift()
        if (batch) return batch
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('poll aborted')), {
            once: true,
          })
        })
      },
    },
    start() {
      state.startCalled = true
    },
    stop() {
      state.stopped = true
    },
    catch(errorHandler) {
      state.errorHandler = errorHandler
    },
  }
  return { bot, sent, getCalls, state }
}

describe('inbound safety: a rejected or failing inbound message never escapes a channel entry', () => {
  it('answers a policy-denied Telegram sender with the localized notice and keeps polling', async () => {
    const dir = tmpDir('coworker-tg-denied-')
    const { bot, sent, getCalls, state } = createPollingBot({
      updates: [
        [
          {
            update_id: 10,
            message: { chat: { id: 99, type: 'private' }, from: { id: 99 }, text: 'blocked' },
          },
        ],
        [
          {
            update_id: 11,
            message: {
              chat: { id: 42, type: 'private' },
              from: { id: 42 },
              text: 'allowed',
              message_thread_id: 7,
            },
          },
        ],
      ],
    })
    const traffic = new ChannelTrafficStore()
    const registry = new ChannelRegistry(
      new ChannelAccessPolicy({ telegram: { inbound_allow: ['tg:default:42'] } }),
      traffic,
    )
    // The channel shares the registry's own context so the pre-check and the
    // registry gate evaluate the same policy object.
    const channel = new TelegramChannel({
      context: registry.createContext('telegram', { dataDir: dir, workspaceRoot: '' }),
      botToken: 'tok',
      retrySeconds: 0.02,
      createBot: () => bot,
    })
    registry.register(channel)

    const received: string[] = []
    await registry.startAll(async (msg) => {
      received.push(`${msg.participant_id}:${msg.conversation_id}:${msg.content}`)
    })

    await expectNoUnhandledRejection(async () => {
      await waitFor(() => received.length === 1)
    })

    // The denied chat got the notice, nothing reached the agent for it, the
    // denied media was never fetched, and the sender was not remembered.
    expect(sent).toEqual([{ chatId: '99', text: DENIED_REPLY }])
    expect(received).toEqual([`tg:default:42:7:${chatHeader('private')}allowed`])
    expect(channel.listConnections().map((c) => c.participant_id)).toEqual(['tg:default:42'])
    expect(getCalls.map((c) => c.offset)).toEqual([0, 11, 12])

    const entries = traffic.recent(10)
    expect(
      entries.some(
        (e) =>
          e.direction === 'inbound' &&
          e.channel === 'telegram' &&
          e.participant_id === 'tg:default:99' &&
          e.status === 'denied' &&
          e.reason === 'policy',
      ),
    ).toBe(true)
    expect(
      entries.some(
        (e) =>
          e.direction === 'outbound' &&
          e.participant_id === 'tg:default:99' &&
          e.source === 'access_policy' &&
          e.reason === 'rejection_notice' &&
          e.status === 'sent',
      ),
    ).toBe(true)

    await registry.stopAll()
    expect(state.stopped).toBe(true)
  })

  it('also catches the typed denial when the registry, not the pre-check, rejects the sender', async () => {
    const dir = tmpDir('coworker-tg-race-')
    const sent: Array<{ chatId: number | string; text: string }> = []
    let handler: ((ctx: unknown) => Promise<void> | void) | null = null
    const bot: TelegramBotLike = {
      on(_filter, h) {
        handler = h as (ctx: unknown) => Promise<void> | void
      },
      api: {
        async sendMessage(chatId, text) {
          sent.push({ chatId, text })
          return { message_id: 1 }
        },
      },
      start() {},
      stop() {},
    }
    const traffic = new ChannelTrafficStore()
    const registry = new ChannelRegistry(
      new ChannelAccessPolicy({ telegram: { inbound_deny: ['tg:default:77'] } }),
      traffic,
    )
    registry.register(
      new TelegramChannel({
        // Registry-owned context: the pre-check and the registry gate share
        // one policy object, so the typed denial test flips both together.
        context: registry.createContext('telegram', { dataDir: dir, workspaceRoot: '' }),
        botToken: 'tok',
        createBot: () => bot,
      }),
    )
    const received: string[] = []
    await registry.startAll(async (msg) => {
      received.push(msg.content)
    })

    // The policy flips between the channel's early probe and the registry gate.
    const probe = vi.spyOn(registry.access, 'allows').mockImplementationOnce(() => true)
    await expectNoUnhandledRejection(async () => {
      await handler!({
        chat: { id: 77, type: 'private' },
        from: { id: 77 },
        message: { text: 'x' },
      })
    })
    probe.mockRestore()

    expect(received).toEqual([])
    expect(sent).toEqual([{ chatId: '77', text: DENIED_REPLY }])
    const denied = traffic.recent(10).filter((e) => e.status === 'denied')
    expect(denied).toHaveLength(1)
    expect(traffic.recent(10).some((e) => e.direction === 'outbound' && e.status === 'sent')).toBe(
      true,
    )
    await registry.stopAll()
  })

  it('keeps surfacing the typed denial and handler failures to the adapter through the registry gate', async () => {
    class ProbeAdapter implements ChannelAdapter {
      readonly name = 'probe'
      handler: InboundHandler | null = null
      async start(onInbound: InboundHandler): Promise<void> {
        this.handler = onInbound
      }
      async stop(): Promise<void> {}
      async send(): Promise<void> {}
      status() {
        return { name: this.name, running: true }
      }
    }
    const traffic = new ChannelTrafficStore()
    const registry = new ChannelRegistry(
      new ChannelAccessPolicy({ probe: { inbound_deny: ['probe:blocked'] } }),
      traffic,
    )
    const adapter = new ProbeAdapter()
    registry.register(adapter)
    const delivered: string[] = []
    await registry.startAll(async (msg) => {
      delivered.push(msg.participant_id)
      if (msg.participant_id === 'probe:boom') throw new RangeError('agent exploded')
    })
    const message = (participantId: string): InboundChannelMessage => ({
      channel: 'probe',
      participant_id: participantId,
      conversation_id: null,
      content: 'x',
    })

    // The registry still hands channels a typed error they can catch and answer.
    await expect(adapter.handler!(message('probe:blocked'))).rejects.toThrow(
      ChannelAccessDeniedError,
    )
    await expect(adapter.handler!(message('probe:boom'))).rejects.toThrow(RangeError)

    const entries = traffic.recent(10)
    expect(
      entries.some(
        (e) => e.direction === 'inbound' && e.status === 'denied' && e.reason === 'policy',
      ),
    ).toBe(true)
    expect(
      entries.some(
        (e) => e.direction === 'inbound' && e.status === 'failed' && e.reason === 'RangeError',
      ),
    ).toBe(true)
    expect(
      entries.some(
        (e) =>
          e.direction === 'inbound' && e.status === 'received' && e.participant_id === 'probe:boom',
      ),
    ).toBe(false)
  })

  it('retries a failed Telegram update without advancing the offset and honors poll settings', async () => {
    const dir = tmpDir('coworker-tg-retry-')
    const update1: TelegramUpdateLike = {
      update_id: 100,
      message: { chat: { id: 5, type: 'private' }, from: { id: 5 }, text: 'first' },
    }
    const update2: TelegramUpdateLike = {
      update_id: 101,
      channel_post: { chat: { id: -3, type: 'channel' }, text: 'post' },
    }
    const { bot, getCalls, state } = createPollingBot({
      updates: [[update1], [update1, update2]],
    })
    const lines = captureLogs()
    const channel = new TelegramChannel({
      context: createInMemoryChannelContext({ channelId: 'telegram', dataDir: dir }),
      botToken: 'tok',
      retrySeconds: 0.02,
      pollTimeoutSeconds: 45,
      createBot: () => bot,
    })
    const attempts: string[] = []
    const delivered: string[] = []
    const ac = new AbortController()
    await channel.start(async (msg) => {
      attempts.push(msg.content)
      if (attempts.length === 1) throw new Error('agent busy')
      delivered.push(msg.content)
    }, ac.signal)

    await expectNoUnhandledRejection(async () => {
      await waitFor(() => delivered.length === 2)
    })

    // update 100 was fetched again with the same offset and delivered on retry;
    // polling then moved past 101 (a channel post is delivered like a message).
    expect(attempts).toEqual([
      `${chatHeader('private')}first`,
      `${chatHeader('private')}first`,
      `${chatHeader('channel')}post`,
    ])
    expect(getCalls.map((c) => c.offset)).toEqual([0, 0, 102])
    expect(getCalls.every((c) => c.timeout === 45)).toBe(true)
    expect(getCalls[0]?.allowed_updates).toEqual(['message', 'channel_post'])
    expect(getCalls.slice(1).some((c) => c.allowed_updates !== undefined)).toBe(false)
    // The update to be fetched again, 100, is named in a warning.
    const retrying = trTelegram('channel.telegram.update_retrying', {
      instance: 'default',
      update: 100,
      error: '',
    }).trimEnd()
    expect(
      lines.some((line) =>
        line.includes(`${logPrefix('WARNING', 'channels.telegram')}${retrying}`),
      ),
    ).toBe(true)

    // grammY's error handler is installed and never rethrows.
    expect(typeof state.errorHandler).toBe('function')
    expect(() => state.errorHandler!(new Error('middleware'))).not.toThrow()
    expect(state.startCalled).toBe(false)

    // Stopping aborts an in-flight long poll instead of waiting for it.
    ac.abort()
    const stoppedAt = Date.now()
    await channel.stop()
    expect(Date.now() - stoppedAt).toBeLessThan(1000)
    expect(state.stopped).toBe(true)
  })

  it('backs off and recovers when the Bot API rejects identity or polling', async () => {
    const dir = tmpDir('coworker-tg-backoff-')
    let meAttempts = 0
    const { bot } = createPollingBot({
      me: async () => {
        meAttempts += 1
        if (meAttempts === 1) throw new Error('401 Unauthorized')
        return { id: 424242 }
      },
      updates: [
        [],
        [
          {
            update_id: 1,
            message: { chat: { id: 9, type: 'private' }, from: { id: 9 }, text: 'back' },
          },
        ],
      ],
    })
    const lines = captureLogs()
    const channel = new TelegramChannel({
      context: createInMemoryChannelContext({ channelId: 'telegram', dataDir: dir }),
      botToken: 'bad',
      retrySeconds: 0.02,
      createBot: () => bot,
    })
    const received: string[] = []
    const ac = new AbortController()
    await channel.start(async (msg) => {
      received.push(msg.content)
    }, ac.signal)

    await expectNoUnhandledRejection(async () => {
      await waitFor(() => received.length === 1)
    })
    expect(received).toEqual([`${chatHeader('private')}back`])
    expect(meAttempts).toBe(2)
    // One warning for the whole failure streak, one recovery notice.
    expect(lines.filter((line) => line.includes('| WARNING'))).toHaveLength(1)
    expect(lines.filter((line) => line.includes('| INFO'))).toHaveLength(1)
    expect(channel.status().running).toBe(true)

    ac.abort()
    await channel.stop()
    expect(channel.status().running).toBe(false)
  })

  it('answers a policy-denied WeCom sender on the inbound stream and drops handler errors', async () => {
    const dir = tmpDir('coworker-wecom-denied-')
    class FakeWS implements WeComWebSocketLike {
      readyState = 1
      sentFrames: Array<{
        cmd: string
        headers?: { req_id?: string }
        body?: Record<string, unknown>
      }> = []
      private readonly listeners = new Map<string, Array<(ev: never) => void>>()
      addEventListener(type: string, listener: (ev: never) => void): void {
        const list = this.listeners.get(type) ?? []
        list.push(listener)
        this.listeners.set(type, list)
      }
      emit(type: string, ev: unknown): void {
        for (const fn of this.listeners.get(type) ?? []) fn(ev as never)
      }
      send(data: string): void {
        const frame = JSON.parse(data) as {
          cmd: string
          headers?: { req_id?: string }
          body?: Record<string, unknown>
        }
        this.sentFrames.push(frame)
        this.emit('message', {
          data: JSON.stringify({ headers: { req_id: frame.headers?.req_id }, errcode: 0 }),
        })
      }
      close(): void {}
    }
    // What the console shows by default: info and above.
    const lines = captureLogs('info')
    const sockets = new Map<string, FakeWS>()
    const manager = new WeComChannelManager({
      bots: { corp: { enabled: true, bot_id: 'b', secret: 's' } },
      createWebSocket: (_url, instanceId) => {
        const ws = new FakeWS()
        sockets.set(instanceId, ws)
        return ws
      },
    })
    const traffic = new ChannelTrafficStore()
    const registry = new ChannelRegistry(
      new ChannelAccessPolicy({ wecom: { inbound_allow: ['wecom:corp:single:alice'] } }),
      traffic,
    )
    registry.registerDescriptor(
      { id: 'wecom', displayName: 'WeCom', prefixes: ['wecom:'], requiresKnownParticipant: true },
      manager,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: dir, workspaceRoot: '' }),
    )
    const received: string[] = []
    let failOnce = true
    await registry.startAll(async (msg) => {
      received.push(msg.content)
      if (failOnce) {
        failOnce = false
        throw new Error('enqueue exploded')
      }
    })
    const ws = sockets.get('corp')!
    ws.emit('open', {})
    // The prepared runtime and the authenticated connection are on the console at info.
    const wecom = logPrefix('INFO', 'channels.wecomManager')
    expect(lines).toEqual([
      expect.stringContaining(`${wecom}${trWeCom('channel.wecom.prepared', { count: 1 })}`),
      expect.stringContaining(`${wecom}authenticated instance=corp bot=b`),
    ])
    const frame = (reqId: string, userid: string, text: string) => ({
      data: JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: reqId },
        body: {
          msgid: reqId,
          chattype: 'single',
          from: { userid },
          msgtype: 'text',
          text: { content: text },
        },
      }),
    })

    await expectNoUnhandledRejection(async () => {
      ws.emit('message', frame('req-denied', 'bob', 'let me in'))
      ws.emit('message', frame('req-1', 'alice', 'hi'))
      ws.emit('message', frame('req-2', 'alice', 'again'))
      await waitFor(() => received.length === 2)
    })

    // bob was refused on his own stream and never became a known contact;
    // alice's failing delivery was dropped rather than escalated and the next one arrived.
    const denial = ws.sentFrames.find((f) => f.headers?.req_id === 'req-denied')
    expect(denial?.cmd).toBe('aibot_respond_msg')
    expect(denial?.body?.['stream']).toMatchObject({ content: DENIED_REPLY, finish: true })
    expect(received).toEqual(['hi', 'again'])
    expect(manager.listConnections().map((c) => c.participant_id)).toEqual([
      'wecom:corp:single:alice',
    ])
    expect(
      traffic
        .recent(10)
        .some(
          (e) =>
            e.direction === 'inbound' &&
            e.participant_id === 'wecom:corp:single:bob' &&
            e.status === 'denied',
        ),
    ).toBe(true)
    // Alice's failing delivery was dropped, with an error that names the reason.
    expect(
      lines.filter(
        (line) =>
          line.includes(logPrefix('ERROR', 'channels.wecomManager')) &&
          line.includes('enqueue exploded'),
      ),
    ).toHaveLength(1)
    // A Bot displaced by a newer connection says so; it is not reconnected.
    ws.emit('message', {
      data: JSON.stringify({
        cmd: 'aibot_event_callback',
        body: { event: { eventtype: 'disconnected_event' } },
      }),
    })
    expect(lines.at(-1)).toContain(
      `${logPrefix('WARNING', 'channels.wecomManager')}bot corp kicked by a newer connection; will not auto-reconnect`,
    )
    await registry.stopAll()
  })

  it('answers a policy-denied Weixin sender and keeps the account polling through handler errors', async () => {
    const dir = tmpDir('coworker-wx-denied-')
    mkdirSync(path.join(dir, 'memory'), { recursive: true })
    const statePath = path.join(dir, 'memory', 'weixin_state.json')
    writeFileSync(
      path.join(dir, 'memory', 'weixin_connections.json'),
      JSON.stringify({
        connections: [
          {
            bot_instance_id: 'wx-bot-1',
            token: 'tok',
            base_url: 'https://ilink.invalid',
            weixin_user_id: '',
            display_name: 'wx',
            enabled: true,
          },
        ],
      }),
    )
    const inboundMessage = (id: string, text: string) => ({
      message_id: id,
      message_type: 1,
      from_user_id: 'stranger',
      context_token: 'ctx-stranger',
      item_list: [{ type: 1, text_item: { text } }],
    })
    const polls: Array<{ get_updates_buf: string }> = []
    const sentMessages: Array<Record<string, unknown>> = []
    // What the server returns for each cursor it is asked about.
    const batches: Record<string, { get_updates_buf: string; msgs: unknown[] }> = {
      '': { get_updates_buf: 'cur-1', msgs: [inboundMessage('m-denied', 'who dis')] },
      'cur-1': { get_updates_buf: 'cur-2', msgs: [inboundMessage('m-fail', 'boom')] },
      'cur-2': { get_updates_buf: 'cur-3', msgs: [inboundMessage('m-ok', 'still here')] },
    }
    const manager = new WeixinChannelManager({
      dataDir: dir,
      enabled: true,
      retrySeconds: 0.02,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/ilink/bot/getupdates')) {
          const request = JSON.parse(String(init?.body ?? '{}')) as {
            get_updates_buf: string
          }
          polls.push(request)
          await new Promise((r) => setTimeout(r, 15))
          return new Response(JSON.stringify(batches[request.get_updates_buf] ?? { msgs: [] }), {
            status: 200,
          })
        }
        if (url.endsWith('/ilink/bot/sendmessage')) {
          sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        }
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
      }) as typeof fetch,
    })
    const traffic = new ChannelTrafficStore()
    const registry = new ChannelRegistry(
      new ChannelAccessPolicy({ weixin: { inbound_deny: ['weixin:wx-bot-1'] } }),
      traffic,
    )
    registry.registerDescriptor(
      {
        id: 'weixin',
        displayName: 'Weixin Claw',
        prefixes: ['weixin:'],
        requiresKnownParticipant: true,
      },
      manager,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: dir, workspaceRoot: '' }),
    )
    const received: string[] = []
    let failOnce = true
    await registry.startAll(async (msg) => {
      received.push(msg.content)
      if (failOnce) {
        failOnce = false
        throw new Error('agent loop exploded')
      }
    })

    await expectNoUnhandledRejection(async () => {
      await waitFor(() => sentMessages.length === 1)
      // The denied sender's context token was never remembered.
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
        connections: { 'wx-bot-1': { cursor: 'cur-1', context_tokens: {} } },
      })
      // Admit the account again: the next message reaches the agent, whose handler
      // fails once. The cursor does not move past a batch that was not delivered, so
      // the batch is fetched again and the message arrives a second time.
      registry.access.setRule('weixin', {})
      await waitFor(() => received.length === 3)
    })

    const notice = sentMessages[0]!['msg'] as Record<string, unknown>
    expect(notice['to_user_id']).toBe('stranger')
    expect(notice['context_token']).toBe('ctx-stranger')
    expect(notice['item_list']).toEqual([{ type: 1, text_item: { text: DENIED_REPLY } }])
    expect(received).toEqual(['boom', 'boom', 'still here'])
    expect(polls.slice(0, 3).map((p) => p.get_updates_buf)).toEqual(['', 'cur-1', 'cur-1'])
    expect(polls[3]?.get_updates_buf).toBe('cur-2')
    expect(
      traffic
        .recent(10)
        .some(
          (e) =>
            e.direction === 'inbound' &&
            e.participant_id === 'weixin:wx-bot-1' &&
            e.status === 'denied',
        ),
    ).toBe(true)
    expect(polls.length).toBeGreaterThanOrEqual(4)
    await registry.stopAll()
  })
})
