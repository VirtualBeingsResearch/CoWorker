import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { telegramDescriptor } from '@coworker/plugin-channel-telegram'
import { wecomDescriptor } from '@coworker/plugin-channel-wecom'
import { weixinDescriptor } from '@coworker/plugin-channel-weixin'
import { openaiCompatDescriptor } from '@coworker/plugin-channel-openai-compat'
import { imDescriptor } from '@coworker/plugin-im'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tr, type ConnectionSummary } from '@coworker/core'
import {
  ChannelRegistry,
  ChannelTrafficStore,
  createInMemoryChannelContext,
} from '@coworker/channels'
import {
  TelegramChannel,
  TelegramChannelManager,
  trTelegram,
  type TelegramBotLike,
} from '@coworker/plugin-channel-telegram'
import {
  WeComChannel,
  WeComChannelManager,
  trWeCom,
  type WeComSdkClientLike,
  type WeComWebSocketLike,
} from '@coworker/plugin-channel-wecom'
import { OpenAIChannel, trOpenAiCompat } from '@coworker/plugin-channel-openai-compat'
import { WeixinChannel, WeixinChannelManager, trWeixin } from '@coworker/plugin-channel-weixin'

const tmpDirs: string[] = []

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

const unknown = (participant: string) =>
  tr('tool_result.communicate.participant_unknown', { participant })
const similar = (participant: string, options: string[]) =>
  tr('tool_result.communicate.participant_similar', {
    participant,
    max_distance: 4,
    options: options.map((id) => `  - ${id}`).join('\n'),
  })
const noChannel = (participant: string) => tr('tool_result.communicate.no_channel', { participant })

/** A channel that lists connections and does not vouch for anything itself. */
class Probe {
  readonly name = 'probe'
  readonly participantPrefix = 'probe:'
  readonly requiresKnownParticipant = true
  listed: ConnectionSummary[] = []
  sent: string[] = []
  listConnections(): ConnectionSummary[] {
    return this.listed
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async send(message: { participant_id: string }): Promise<string> {
    this.sent.push(message.participant_id)
    return 'ok'
  }
  status() {
    return { name: this.name, running: true }
  }
}

/** The same channel with an explicit list of participants it vouches for. */
class VouchingProbe extends Probe {
  vouched: string[] = []
  knownParticipantIds(): string[] {
    return this.vouched
  }
}

describe('channels vouch for the participants they can reach', () => {
  it('require a known participant on every channel descriptor', () => {
    // The guarantee now lives on the descriptor; the base refuses unknown
    // participants before the channel is even reached.
    for (const [id, descriptor] of Object.entries({
      telegram: telegramDescriptor,
      wecom: wecomDescriptor,
      weixin: weixinDescriptor,
      openai: openaiCompatDescriptor,
    })) {
      expect(`${id}:${descriptor.requiresKnownParticipant === true}`).toBe(`${id}:true`)
    }
    // IM answers for its own actors: membership is checked at send time, so
    // the descriptor does not vouch for enumerable participants.
    expect(imDescriptor.requiresKnownParticipant).toBeUndefined()
    // A single Bot instance registered on its own gives the same guarantee.
    expect(
      new TelegramChannel({
        context: createInMemoryChannelContext({ channelId: 'telegram' }),
        botToken: 'tok',
      }).requiresKnownParticipant,
    ).toBe(true)
    const noopClient: WeComSdkClientLike = {
      connect: () => {},
      disconnect: () => {},
      sendText: () => Promise.resolve(),
    }
    expect(new WeComChannel({ createClient: () => noopClient }).requiresKnownParticipant).toBe(true)
    expect(
      new WeixinChannel({ baseUrl: 'https://ilink.invalid', botToken: 'tok' })
        .requiresKnownParticipant,
    ).toBe(true)
    expect(new OpenAIChannel().requiresKnownParticipant).toBe(true)
  })

  it('falls back to a channel’s connections only when it does not vouch itself', async () => {
    const traffic = new ChannelTrafficStore()
    const registry = new ChannelRegistry(undefined, traffic)
    const probe = new Probe()
    registry.registerDescriptor(
      { id: 'probe', displayName: 'probe', prefixes: ['probe:'], requiresKnownParticipant: true },
      {
        async start() {},
        async stop() {},
        send: (message: { participant_id: string }) => probe.send(message),
        status: () => ({ ...probe.status(), health: 'healthy' as const }),
        listConnections: () => probe.listed,
        knownParticipantIds: () => probe.listed.map((c) => c.participant_id),
      },
      { trustTier: 'builtin' },
    )
    await registry.startAll(async () => {})

    // Without an explicit list the listed connections count.
    probe.listed = [{ participant_id: 'probe:listed', channel: 'probe', active: true }]
    expect(await registry.dispatch({ participant_id: 'probe:listed', message: 'x' })).toBe('ok')
    await expect(
      registry.dispatch({ participant_id: 'probe:other', message: 'x' }),
    ).rejects.toThrow(unknown('probe:other'))
    // A refused address is recorded as such and never reaches the channel.
    expect(probe.sent).toEqual(['probe:listed'])
    const entries = traffic.recent(10)
    expect(
      entries.some(
        (e) =>
          e.direction === 'outbound' &&
          e.channel === 'probe' &&
          e.participant_id === 'probe:other' &&
          e.status === 'failed' &&
          e.reason === 'participant_validation',
      ),
    ).toBe(true)
    expect(
      entries.some(
        (e) =>
          e.direction === 'outbound' &&
          e.channel === 'probe' &&
          e.participant_id === 'probe:listed' &&
          e.status === 'sent',
      ),
    ).toBe(true)
    // Far from anything known, there is no suggestion.
    await expect(
      registry.dispatch({ participant_id: 'probe:zzzzzzzz', message: 'x' }),
    ).rejects.toThrow(unknown('probe:zzzzzzzz'))
    await registry.stopAll()

    // An explicit list replaces the connections, whatever they say.
    const vouching = new VouchingProbe()
    vouching.listed = [{ participant_id: 'probe:listed', channel: 'probe', active: true }]
    vouching.vouched = ['probe:vouched']
    const vouchingRegistry = new ChannelRegistry()
    vouchingRegistry.register(vouching)
    await vouchingRegistry.startAll(async () => {})
    expect(await vouchingRegistry.dispatch({ participant_id: 'probe:vouched', message: 'x' })).toBe(
      'ok',
    )
    await expect(
      vouchingRegistry.dispatch({ participant_id: 'probe:listed', message: 'x' }),
    ).rejects.toThrow(unknown('probe:listed'))
    await expect(
      vouchingRegistry.dispatch({ participant_id: 'probe:vuched', message: 'x' }),
    ).rejects.toThrow(similar('probe:vuched', ['probe:vouched']))
    expect(vouching.sent).toEqual(['probe:vouched'])
    // An explicit empty list vouches for nothing.
    vouching.vouched = []
    await expect(
      vouchingRegistry.dispatch({ participant_id: 'probe:vouched', message: 'x' }),
    ).rejects.toThrow(unknown('probe:vouched'))
    // A channel that defines the method but answers nothing falls back to its connections.
    ;(
      vouching as unknown as { knownParticipantIds: () => string[] | undefined }
    ).knownParticipantIds = () => undefined
    expect(await vouchingRegistry.dispatch({ participant_id: 'probe:listed', message: 'x' })).toBe(
      'ok',
    )
    expect(vouching.sent).toEqual(['probe:vouched', 'probe:listed'])
    await vouchingRegistry.stopAll()
  })
})

describe('Telegram: known chats, shorthands, and no fallback to another Bot', () => {
  function boot() {
    const sent: Array<{ instance: string; chatId: number | string; text: string }> = []
    const handlers = new Map<string, (ctx: unknown) => Promise<void> | void>()
    const manager = new TelegramChannelManager({
      bots: {
        alpha: { enabled: true, bot_token: 'tok-alpha' },
        beta: { enabled: true, bot_token: 'tok-beta' },
      },
      createBot: (_token, instanceId): TelegramBotLike => ({
        on(_filter, h) {
          handlers.set(instanceId, h as (ctx: unknown) => Promise<void> | void)
        },
        api: {
          async sendMessage(chatId, text) {
            sent.push({ instance: instanceId, chatId, text })
            return { message_id: 1 }
          },
        },
        start() {},
        stop() {},
      }),
    })
    const registry = new ChannelRegistry()
    registry.registerDescriptor(telegramDescriptor, manager, { trustTier: 'builtin' })
    const tgDataDir = tmpDir('coworker-tg-known-')
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: tgDataDir, workspaceRoot: '' }),
    )
    /** One inbound message from a chat, through the registry's inbound path. */
    const hear = async (instance: string, chatId: number) => {
      await handlers.get(instance)!({
        chat: { id: chatId, type: 'private' },
        from: { id: chatId },
        message: { text: `hi from ${chatId}` },
      })
    }
    return { manager, registry, sent, hear }
  }

  it('refuses a chat no Bot has heard from and suggests the closest known one', async () => {
    const { registry, sent, hear } = boot()
    await registry.startAll(async () => {})
    await expect(
      registry.dispatch({ participant_id: 'tg:alpha:555', message: 'hello' }),
    ).rejects.toThrow(unknown('tg:alpha:555'))
    expect(sent).toEqual([])

    await hear('alpha', 4242)
    expect(
      await registry.dispatch({ participant_id: 'tg:alpha:4242', message: 'hello' }),
    ).toContain(
      trTelegram('tool_result.communicate.telegram_sent', { participant: 'tg:alpha:4242' }),
    )
    expect(sent).toEqual([{ instance: 'alpha', chatId: '4242', text: 'hello' }])

    // A typo is refused with the known id next to it, and nothing is sent.
    await expect(
      registry.dispatch({ participant_id: 'tg:alpha:4243', message: 'again' }),
    ).rejects.toThrow(similar('tg:alpha:4243', ['tg:alpha:4242']))
    // The same chat id under a Bot that never saw it is refused the same way.
    await expect(
      registry.dispatch({ participant_id: 'tg:beta:4242', message: 'wrong bot' }),
    ).rejects.toThrow(similar('tg:beta:4242', ['tg:alpha:4242']))
    // Far from anything known, there is nothing to suggest.
    await expect(
      registry.dispatch({ participant_id: 'tg:beta:314159', message: 'nobody' }),
    ).rejects.toThrow(unknown('tg:beta:314159'))
    expect(sent).toHaveLength(1)
    await registry.stopAll()
  })

  it('resolves a shorthand only for a chat exactly one Bot knows', async () => {
    const { registry, sent, hear, manager } = boot()
    await registry.startAll(async () => {})
    await hear('beta', 4242)
    await hear('alpha', 777)
    await hear('beta', 777)
    expect(manager.resolveParticipant('4242')).toBe('tg:beta:4242')
    expect(manager.resolveParticipant('beta:4242')).toBe('tg:beta:4242')
    expect(manager.resolveParticipant('alpha:4242')).toBeNull()
    // Two Bots know 777: the bare id is ambiguous, the full ids are not.
    expect(manager.resolveParticipant('777')).toBeNull()
    expect(manager.resolveParticipant('not-a-chat')).toBeNull()
    expect(manager.resolveParticipant('')).toBeNull()
    await expect(registry.dispatch({ participant_id: '777', message: 'who?' })).rejects.toThrow(
      noChannel('777'),
    )
    // A Bot never answers for another one, whichever is first or "default".
    await expect(registry.dispatch({ participant_id: 'alpha:4242', message: 'x' })).rejects.toThrow(
      noChannel('alpha:4242'),
    )
    // The legacy `telegram:` prefix rides the descriptor, so the address
    // reaches the known-participant gate and is refused with a hint.
    await expect(
      registry.dispatch({ participant_id: 'telegram:4242', message: 'x' }),
    ).rejects.toThrow(similar('telegram:4242', ['tg:beta:4242']))
    expect(sent).toEqual([])

    // A unique bare id goes to the one Bot that knows it.
    expect(await registry.dispatch({ participant_id: '4242', message: 'shorthand' })).toContain(
      'tg:beta:4242',
    )
    expect(sent.at(-1)).toEqual({ instance: 'beta', chatId: '4242', text: 'shorthand' })
    expect(await registry.dispatch({ participant_id: 'beta:777', message: 'full' })).toContain(
      'tg:beta:777',
    )
    expect(sent.at(-1)?.instance).toBe('beta')
    await registry.stopAll()
  })

  it('never answers for an instance that is not configured', async () => {
    const { registry, sent, hear, manager } = boot()
    await registry.startAll(async () => {})
    await hear('alpha', 4242)
    // The chat is known, but through alpha; "gamma" is not a configured Bot, and
    // nothing is delivered by alpha on gamma's behalf.
    await expect(
      registry.dispatch({ participant_id: 'tg:gamma:4242', message: 'x' }),
    ).rejects.toThrow(similar('tg:gamma:4242', ['tg:alpha:4242']))
    await expect(
      registry.dispatch({ participant_id: 'tg:beta:999', message: 'x' }),
    ).rejects.toThrow(unknown('tg:beta:999'))
    // Asked directly, the manager names the missing instance instead of using another Bot.
    await expect(manager.send({ participant_id: 'tg:gamma:4242', content: 'x' })).rejects.toThrow(
      trTelegram('channel.telegram.instance_unknown', { instance: 'gamma' }),
    )
    await expect(manager.send({ participant_id: 'tg:4242', content: 'x' })).rejects.toThrow(
      trTelegram('channel.telegram.participant_invalid', { participant: 'tg:4242' }),
    )
    expect(sent).toEqual([])
    // A configured Bot that is stopped is no longer an answerable address.
    await manager.reconfigure({ alpha: { enabled: false, bot_token: 'tok-alpha' } })
    await expect(
      registry.dispatch({ participant_id: 'tg:alpha:4242', message: 'x' }),
    ).rejects.toThrow()
    expect(sent).toEqual([])
    await registry.stopAll()
  })
})

describe('WeCom, Weixin, and OpenAI: known participants', () => {
  it('requires a WeCom chat the Bot has heard from and resolves an instance-qualified shorthand', async () => {
    const listeners = new Map<string, Array<(evt: never) => void>>()
    const emit = (type: string, evt: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(evt as never)
    }
    const sentFrames: string[] = []
    const ws: WeComWebSocketLike = {
      readyState: 1,
      addEventListener(type: string, listener: (ev: never) => void) {
        const list = listeners.get(type) ?? []
        list.push(listener)
        listeners.set(type, list)
        if (type === 'open') queueMicrotask(() => listener(undefined as never))
      },
      send(raw: string) {
        sentFrames.push(raw)
        const frame = JSON.parse(raw) as { headers?: { req_id?: string } }
        queueMicrotask(() =>
          emit('message', {
            data: JSON.stringify({ headers: { req_id: frame.headers?.req_id }, errcode: 0 }),
          }),
        )
      },
      close() {},
    }
    const manager = new WeComChannelManager({
      bots: {
        corp: { enabled: true, bot_id: 'b1', secret: 's1' },
        team: { enabled: true, bot_id: 'b2', secret: 's2' },
      },
      createWebSocket: () => ws,
    })
    const registry = new ChannelRegistry()
    registry.registerDescriptor(wecomDescriptor, manager, { trustTier: 'builtin' })
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: tmpDir('coworker-wecom-known-'), workspaceRoot: '' }),
    )
    await registry.startAll(async () => {})
    const frame = (reqId: string, userid: string) => ({
      data: JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: reqId },
        body: {
          msgid: reqId,
          chattype: 'single',
          from: { userid },
          msgtype: 'text',
          text: { content: 'hi' },
        },
      }),
    })
    await new Promise((r) => setTimeout(r, 20))
    await expect(
      registry.dispatch({ participant_id: 'wecom:corp:single:zzzz', message: 'x' }),
    ).rejects.toThrow(unknown('wecom:corp:single:zzzz'))
    emit('message', frame('r1', 'alice'))
    emit('message', frame('r2', 'alice'))
    await new Promise((r) => setTimeout(r, 30))
    // Both Bots know alice: the bare id is ambiguous, the instance-qualified one is not.
    expect(manager.resolveParticipant('alice')).toBeNull()
    expect(manager.resolveParticipant('corp:alice')).toBe('wecom:corp:single:alice')
    expect(manager.resolveParticipant('team:alice')).toBe('wecom:team:single:alice')
    const before = sentFrames.length
    expect(await registry.dispatch({ participant_id: 'corp:alice', message: 'hi' })).toContain(
      trWeCom('tool_result.communicate.wecom_sent', { participant: 'wecom:corp:single:alice' }),
    )
    expect(sentFrames.slice(before).filter((raw) => raw.includes('"hi"'))).toHaveLength(1)
    await expect(
      registry.dispatch({ participant_id: 'wecom:corp:single:alics', message: 'x' }),
    ).rejects.toThrow(similar('wecom:corp:single:alics', ['wecom:corp:single:alice']))
    await expect(registry.dispatch({ participant_id: 'alice', message: 'x' })).rejects.toThrow(
      noChannel('alice'),
    )
    expect(await registry.dispatch({ participant_id: 'team:alice', message: 'x' })).toContain(
      'wecom:team:single:alice',
    )
    await registry.stopAll()
  })

  it('lets Weixin be written at its control address and its usable connections', async () => {
    const dir = tmpDir('coworker-weixin-known-')
    mkdirSync(path.join(dir, 'memory'), { recursive: true })
    writeFileSync(
      path.join(dir, 'memory', 'weixin_connections.json'),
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
          {
            bot_instance_id: 'wx-disabled',
            token: 'tok-off',
            base_url: 'https://ilink.invalid',
            weixin_user_id: '',
            display_name: 'Off',
            enabled: false,
          },
        ],
      }),
    )
    const sentMessages: Array<Record<string, unknown>> = []
    const manager = new WeixinChannelManager({
      dataDir: dir,
      enabled: true,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        if (String(input).endsWith('/ilink/bot/sendmessage')) {
          sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        } else {
          // A long poll takes time; answering at once would spin the poller.
          await new Promise((r) => setTimeout(r, 5))
        }
        return new Response(JSON.stringify({ ret: 0 }))
      }) as typeof fetch,
    })
    const registry = new ChannelRegistry()
    registry.registerDescriptor(weixinDescriptor, manager, { trustTier: 'builtin' })
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: tmpDir('coworker-wx-known-'), workspaceRoot: '' }),
    )
    await registry.startAll(async () => {})
    expect([...manager.knownParticipantIds()].sort()).toEqual(['weixin:control', 'weixin:wx-bot-1'])
    // The control address is reachable (its answer is about pairing, not about an unknown id).
    await expect(
      registry.dispatch({
        participant_id: 'weixin:control',
        message: '',
        extra: { action: 'status' },
      }),
    ).rejects.toThrow(trWeixin('tool_result.communicate.weixin_control_no_pairing'))
    // A disabled connection is not known, and neither is a stranger.
    await expect(
      registry.dispatch({ participant_id: 'weixin:wx-disabled', message: 'x' }),
    ).rejects.toThrow(unknown('weixin:wx-disabled'))
    await expect(
      registry.dispatch({ participant_id: 'weixin:zzzzzz', message: 'x' }),
    ).rejects.toThrow(unknown('weixin:zzzzzz'))
    expect(sentMessages).toEqual([])
    // By id, or by the display name when it names exactly one connection.
    expect(
      await registry.dispatch({ participant_id: 'weixin:wx-bot-1', message: 'by id' }),
    ).toContain(trWeixin('tool_result.communicate.weixin_sent', { participant: 'weixin:wx-bot-1' }))
    await registry.dispatch({ participant_id: 'Main', message: 'by name' })
    expect(sentMessages.map((m) => (m['msg'] as Record<string, unknown>)['to_user_id'])).toEqual([
      'owner',
      'owner',
    ])
    await registry.stopAll()
  })

  it('knows the OpenAI control address, the tokens, and whoever the HTTP layer admitted', async () => {
    const channel = new OpenAIChannel({ timeoutMs: 1000 })
    const registry = new ChannelRegistry()
    registry.registerDescriptor(openaiCompatDescriptor, channel, { trustTier: 'builtin' })
    registry.setContextFactory((id) =>
      registry.createContext(id, {
        dataDir: mkdtempSync(path.join(os.tmpdir(), 'coworker-ctx-')),
        workspaceRoot: '',
      }),
    )
    await registry.startAll(async () => {})
    // Known, but nobody is waiting: that is the answer, not "unknown participant".
    await expect(registry.dispatch({ participant_id: 'openai:api', message: '' })).rejects.toThrow(
      trOpenAiCompat('tool_result.communicate.openai_no_waiter', { participant: 'openai:api' }),
    )
    await expect(registry.dispatch({ participant_id: 'openai:apis', message: '' })).rejects.toThrow(
      similar('openai:apis', ['openai:api']),
    )
    expect(
      await registry.dispatch({
        participant_id: 'openai:control',
        message: '',
        extra: { action: 'list' },
      }),
    ).toBe(trOpenAiCompat('tool_result.communicate.openai_token_list_empty'))
    // A holder the HTTP layer admitted for a turn becomes known, even without a store entry.
    await channel.startUserTurn({
      participantId: 'openai:partner',
      conversationId: 'w',
      userText: 'hi',
      stream: false,
    })
    expect(
      await registry.dispatch({
        participant_id: 'openai:partner',
        conversation_id: 'w',
        message: 'part',
      }),
    ).toBe(
      trOpenAiCompat('tool_result.communicate.openai_updated', {
        participant: 'openai:partner',
        conversation: 'w',
      }),
    )
    // An address that merely looks like one is refused with the hint.
    await expect(
      registry.dispatch({ participant_id: 'openai:partne', message: '' }),
    ).rejects.toThrow(similar('openai:partne', ['openai:partner']))
    await registry.stopAll()
  })
})
