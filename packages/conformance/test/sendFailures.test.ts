import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deliveryCutPoint, type ProgressTailDelivery } from '@coworker/channel-contracts'
import { tr } from '@coworker/core'
import type { ChannelAdapter as ContractChannelAdapter } from '@coworker/channel-contracts'
import {
  ChannelDeliveryError,
  ChannelProgressCoordinator,
  ChannelRegistry,
  type InboundChannelMessage,
  type OutboundChannelMessage,
} from '@coworker/channels'
import {
  TelegramChannelManager,
  trTelegram,
  type TelegramBotLike,
} from '@coworker/plugin-channel-telegram'
import {
  WeComChannelManager,
  trWeCom,
  type WeComWebSocketLike,
} from '@coworker/plugin-channel-wecom'
import { WeixinChannelManager, trWeixin } from '@coworker/plugin-channel-weixin'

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

const failed = (channel: 'telegram' | 'wecom' | 'weixin', error: unknown) => {
  const translate =
    channel === 'telegram' ? trTelegram : channel === 'wecom' ? trWeCom : trWeixin
  return translate(`tool_result.communicate.${channel}_failed`, {
    error: error instanceof Error ? error.message : String(error),
  })
}

/** The shared contract helper behind every channel's partial-delivery note. */
const channelCutNote = (
  chunks: readonly string[],
  attachments: readonly Record<string, unknown>[],
  delivery: ProgressTailDelivery,
) => {
  const cut = deliveryCutPoint(chunks, attachments, delivery)
  return cut.kind === 'text'
    ? tr('tool_result.communicate.cut_at_text', { preview: cut.preview })
    : tr('tool_result.communicate.cut_at_attachment', { filename: cut.filename })
}

describe('a failed send is reported in words', () => {
  it('wraps the reason with the channel’s text, once', () => {
    const error = new Error('socket closed')
    const wrapped = new ChannelDeliveryError(
      trWeCom('tool_result.communicate.wecom_failed', { error: error.message }),
    )
    expect(wrapped).toBeInstanceOf(ChannelDeliveryError)
    expect(wrapped.message).toBe(failed('wecom', error))
    // Something the channel already described is passed on as is.
    expect(new ChannelDeliveryError(wrapped.message)).toBeInstanceOf(ChannelDeliveryError)
    expect(trWeixin('tool_result.communicate.weixin_failed', { error: 'ret=-14' })).toBe(
      failed('weixin', 'ret=-14'),
    )
  })

  it('names the first piece of a reply that did not reach the recipient', () => {
    const chunks = ['one', 'two words here', 'three']
    const attachments = [{ path: '/tmp/report.pdf' }]
    const nothingSent = { chunksSent: 0, chunksTotal: 2, attachmentsSent: 0, attachmentsTotal: 0 }
    // Stopped before the first tail chunk.
    expect(channelCutNote(chunks, attachments, nothingSent)).toBe(
      tr('tool_result.communicate.cut_at_text', { preview: 'two words here' }),
    )
    // One tail chunk went out, the second did not.
    expect(channelCutNote(chunks, attachments, { ...nothingSent, chunksSent: 1 })).toBe(
      tr('tool_result.communicate.cut_at_text', { preview: 'three' }),
    )
    // The text went out, the first attachment did not.
    expect(
      channelCutNote(chunks, attachments, {
        chunksSent: 2,
        chunksTotal: 2,
        attachmentsSent: 0,
        attachmentsTotal: 1,
      }),
    ).toBe(tr('tool_result.communicate.cut_at_attachment', { filename: 'report.pdf' }))
    // A long, whitespace-heavy chunk is collapsed and cut after 60 characters.
    const long = `  ${'word '.repeat(30)}\n\n${'tail'.repeat(40)}  `
    expect(channelCutNote(['x', long], [], { ...nothingSent, chunksTotal: 1 })).toBe(
      tr('tool_result.communicate.cut_at_text', { preview: `${'word '.repeat(12)}…` }),
    )
    // The count includes the chunk that went into the placeholder.
    expect(
      trTelegram('tool_result.communicate.telegram_sent_partial', {
        participant: 'tg:a:1',
        chunks_sent: 2,
        chunks_total: 3,
        attachments_sent: 0,
        attachments_total: 3,
        cut: channelCutNote(chunks, attachments, {
          chunksSent: 1,
          chunksTotal: 2,
          attachmentsSent: 0,
          attachmentsTotal: 3,
          error: 'Boom',
        }),
        error: 'Boom',
      }),
    ).toBe(
      trTelegram('tool_result.communicate.telegram_sent_partial', {
        participant: 'tg:a:1',
        chunks_sent: 2,
        chunks_total: 3,
        attachments_sent: 0,
        attachments_total: 3,
        cut: tr('tool_result.communicate.cut_at_text', { preview: 'three' }),
        error: 'Boom',
      }),
    )
  })
})

describe('Telegram', () => {
  interface Controls {
    failSend?: (text: string) => boolean
    failEdit?: boolean
  }

  function createBot(controls: Controls) {
    const sent: Array<{ chatId: number | string; text: string }> = []
    const edited: Array<{ chatId: number | string; messageId: number; text: string }> = []
    const deleted: Array<{ chatId: number | string; messageId: number }> = []
    const uploaded: string[] = []
    let handler: ((ctx: unknown) => Promise<void> | void) | null = null
    let seq = 100
    const bot: TelegramBotLike = {
      on(_filter, h) {
        handler = h as (ctx: unknown) => Promise<void> | void
      },
      api: {
        async sendMessage(chatId, text) {
          if (controls.failSend?.(text)) throw new Error('boom')
          sent.push({ chatId, text })
          return { message_id: ++seq }
        },
        async editMessageText(chatId, messageId, text) {
          if (controls.failEdit) throw new Error('edit failed')
          edited.push({ chatId, messageId, text })
          return true
        },
        async deleteMessage(chatId, messageId) {
          deleted.push({ chatId, messageId })
          return true
        },
        async sendPhoto(chatId, photo) {
          uploaded.push(`photo:${String(photo)}`)
          return { message_id: ++seq }
        },
        async sendDocument(chatId, document) {
          uploaded.push(`document:${String(document)}`)
          return { message_id: ++seq }
        },
      },
      start() {},
      stop() {},
    }
    return { bot, sent, edited, deleted, uploaded, handler: () => handler }
  }

  const managerDataDir = () => tmpDir('coworker-tg-send-')

  function managerFor(bot: TelegramBotLike) {
    return new TelegramChannelManager({
      bots: { default: { enabled: true, bot_token: 'tok' } },
      createBot: () => bot,
    })
  }

  function registerTelegram(registry: ChannelRegistry, manager: TelegramChannelManager) {
    registry.registerDescriptor(
      {
        id: 'telegram',
        displayName: 'telegram',
        prefixes: ['tg:'],
        requiresKnownParticipant: true,
      },
      manager,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: managerDataDir(), workspaceRoot: '' }),
    )
  }

  it('reports a failed send with telegram_failed and keeps the pre-checks as they are', async () => {
    const { bot } = createBot({ failSend: () => true })
    const manager = managerFor(bot)
    const registry = new ChannelRegistry()
    registerTelegram(registry, manager)
    await registry.startAll(async () => {})
    await expect(manager.send({ participant_id: 'tg:default:5', content: '' })).rejects.toThrow(
      tr('tool_result.communicate.message_empty'),
    )
    await expect(manager.send({ participant_id: 'tg:default:5', content: 'hi' })).rejects.toThrow(
      failed('telegram', new Error('boom')),
    )
    // An address that names no Bot instance is reported the same way.
    await expect(manager.send({ participant_id: 'tg:other:5', content: 'hi' })).rejects.toThrow(
      trTelegram('channel.telegram.instance_unknown', { instance: 'other' }),
    )
    // A stopped manager names its missing instance.
    await registry.stopAll()
    await expect(manager.send({ participant_id: 'tg:default:5', content: 'hi' })).rejects.toThrow(
      trTelegram('channel.telegram.instance_unknown', { instance: 'default' }),
    )
  })

  function harness(controls: Controls) {
    const fake = createBot(controls)
    const registry = new ChannelRegistry()
    const coordinator = new ChannelProgressCoordinator({
      registry,
      config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
    })
    registry.setProgressCoordinator(coordinator)
    registerTelegram(registry, managerFor(fake.bot))
    /** A private chat writes in, which opens a placeholder. */
    const openPlaceholder = async () => {
      await registry.startAll(async () => {})
      await fake.handler()!({
        chat: { id: 7, type: 'private' },
        from: { id: 7 },
        message: { text: 'ping' },
      })
      await coordinator.flush('tg:default:7')
    }
    /** The replies sent as new messages, without the placeholder text. */
    const replyMessages = () => fake.sent.filter((m) => m.text !== tr('channel.progress.thinking'))
    return { ...fake, registry, coordinator, openPlaceholder, replyMessages }
  }

  const participant = 'tg:default:7'
  const chunkA = 'a'.repeat(4096)
  const chunkB = 'b'.repeat(4096)
  const chunkC = 'c'.repeat(100)
  const longReply = `${chunkA}\n${chunkB}\n${chunkC}`

  it('reports a reply that stopped part-way instead of resending it from the start', async () => {
    const failB = true
    const h = harness({ failSend: (text) => text === chunkB && failB })
    await h.openPlaceholder()
    const result = await h.registry.dispatch({ participant_id: participant, message: longReply })

    // The beginning of the reply sits in the placeholder; the rest stopped at chunk B.
    expect(h.edited).toEqual([{ chatId: '7', messageId: 101, text: chunkA }])
    expect(h.replyMessages()).toEqual([])
    expect(result).toBe(
      trTelegram('tool_result.communicate.telegram_sent_partial', {
        participant,
        chunks_sent: 1,
        chunks_total: 3,
        attachments_sent: 0,
        attachments_total: 0,
        cut: tr('tool_result.communicate.cut_at_text', { preview: `${'b'.repeat(60)}…` }),
        error: 'boom',
      }),
    )
    // Nothing was withdrawn and the placeholder is gone.
    expect(h.deleted).toEqual([])
    expect(h.coordinator.livePlaceholders()).toHaveLength(0)
    await h.registry.stopAll()
  })

  it('counts the chunks that did go out and leaves unsent attachments out of the count', async () => {
    const failC = true
    const h = harness({ failSend: (text) => text === chunkC && failC })
    await h.openPlaceholder()
    const result = await h.registry.dispatch({
      participant_id: participant,
      message: longReply,
      attachments: [
        { type: 'image', path: path.join(tmpDir('coworker-tg-partial-att-'), 'missing.png') },
      ],
    })
    expect(h.replyMessages()).toEqual([{ chatId: '7', text: chunkB }])
    expect(result).toContain(
      tr('tool_result.communicate.cut_at_text', { preview: `${'c'.repeat(60)}…` }),
    )
    expect(result).toContain('2/3')
    expect(result).toContain('0/1')
    // The attachments had not started when the text stopped: nothing was uploaded.
    expect(h.uploaded).toEqual([])
    await h.registry.stopAll()
  })

  it('delivers the whole tail normally when nothing fails', async () => {
    const h = harness({})
    await h.openPlaceholder()
    const result = await h.registry.dispatch({ participant_id: participant, message: longReply })
    expect(h.edited).toHaveLength(1)
    expect(h.replyMessages().map((m) => m.text)).toEqual([chunkB, chunkC])
    expect(result).toBe(trTelegram('tool_result.communicate.telegram_sent', { participant }))
    await h.registry.stopAll()
  })

  it('falls back to a normal send only when nothing had reached the chat yet', async () => {
    const h = harness({ failEdit: true })
    await h.openPlaceholder()
    const result = await h.registry.dispatch({ participant_id: participant, message: longReply })
    // The placeholder was removed and the complete reply was sent as new messages.
    expect(h.edited).toEqual([])
    expect(h.deleted).toEqual([{ chatId: '7', messageId: 101 }])
    expect(h.replyMessages().map((m) => m.text)).toEqual([chunkA, chunkB, chunkC])
    expect(result).toBe(trTelegram('tool_result.communicate.telegram_sent', { participant }))
    await h.registry.stopAll()
  })

  it('does not retry attachments that were all refused after the placeholder was closed', async () => {
    const h = harness({})
    await h.openPlaceholder()
    const missing = path.join(tmpDir('coworker-tg-partial-rej-'), 'missing.png')
    const before = h.sent.length
    await expect(
      h.registry.dispatch({
        participant_id: participant,
        message: '',
        attachments: [{ type: 'voice', path: missing }],
      }),
    ).rejects.toThrow(
      failed(
        'telegram',
        `missing.png (${trTelegram('channel.telegram.attachment_type_invalid', { type: 'voice' })})`,
      ),
    )
    // The placeholder was closed with an empty finish and nothing else was sent.
    expect(h.sent.slice(before)).toEqual([])
    expect(h.deleted).toEqual([{ chatId: '7', messageId: 101 }])
    expect(h.coordinator.livePlaceholders()).toHaveLength(0)
    await h.registry.stopAll()
  })
})

describe('WeCom', () => {
  /** A WeCom socket that acknowledges frames, or refuses them as told. */
  function createSocket(controls: { refuse?: (frame: WeComFrameLike) => string | null }) {
    const sentFrames: WeComFrameLike[] = []
    const listeners = new Map<string, Array<(evt: never) => void>>()
    const emit = (type: string, evt: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(evt as never)
    }
    const ws: WeComWebSocketLike = {
      readyState: 1,
      addEventListener(type: string, listener: (ev: never) => void) {
        const list = listeners.get(type) ?? []
        list.push(listener)
        listeners.set(type, list)
        if (type === 'open') queueMicrotask(() => listener(undefined as never))
      },
      send(raw: string) {
        const frame = JSON.parse(raw) as WeComFrameLike
        const handshake = frame.cmd === 'aibot_subscribe' || frame.cmd === 'ping'
        if (!handshake) sentFrames.push(frame)
        const reason = controls.refuse?.(frame) ?? null
        queueMicrotask(() =>
          emit('message', {
            data: JSON.stringify({
              headers: { req_id: frame.headers?.req_id ?? '' },
              errcode: reason ? 1 : 0,
              errmsg: reason ?? 'ok',
            }),
          }),
        )
      },
      close() {},
    }
    return { ws, sentFrames, emit }
  }

  interface WeComFrameLike {
    cmd: string
    headers?: { req_id?: string }
    body?: Record<string, unknown>
  }

  it('reports a failed send with wecom_failed and keeps the pre-checks as they are', async () => {
    const { ws } = createSocket({ refuse: () => 'denied' })
    const manager = new WeComChannelManager({
      bots: { corp: { enabled: true, bot_id: 'b', secret: 's' } },
      createWebSocket: () => ws,
    })
    const registry = new ChannelRegistry()
    registry.registerDescriptor(
      { id: 'wecom', displayName: 'WeCom', prefixes: ['wecom:'], requiresKnownParticipant: true },
      manager,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: tmpDir('coworker-wecom-failed-'), workspaceRoot: '' }),
    )
    await registry.startAll(async () => {})
    await expect(
      manager.send({ participant_id: 'wecom:corp:single:bob', content: '' }),
    ).rejects.toThrow(tr('tool_result.communicate.message_empty'))
    // Every reply is refused by the server.
    await expect(
      manager.send({ participant_id: 'wecom:corp:single:bob', content: 'hi' }),
    ).rejects.toThrow(failed('wecom', new Error('WeCom ack error (code=1): denied')))
    await expect(
      manager.send({ participant_id: 'wecom:none:single:bob', content: 'hi' }),
    ).rejects.toThrow(
      failed('wecom', trWeCom('channel.wecom.instance_unknown', { instance: 'none' })),
    )
    await registry.stopAll()
  })

  it('reports a reply that stopped part-way instead of resending it from the start', async () => {
    const paraA = 'a'.repeat(11_000)
    const paraB = 'b'.repeat(11_000)
    const paraC = 'c'.repeat(11_000)
    const failB = true
    const { ws, sentFrames, emit } = createSocket({
      // Refuse the proactive send of the second chunk.
      refuse: (frame) =>
        frame.cmd === 'aibot_send_msg' &&
        (frame.body?.['markdown'] as Record<string, unknown> | undefined)?.['content'] === paraB &&
        failB
          ? 'rate limited'
          : null,
    })
    const registry = new ChannelRegistry()
    const coordinator = new ChannelProgressCoordinator({
      registry,
      config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
    })
    registry.setProgressCoordinator(coordinator)
    registry.registerDescriptor(
      { id: 'wecom', displayName: 'WeCom', prefixes: ['wecom:'], requiresKnownParticipant: true },
      new WeComChannelManager({
        bots: { corp: { enabled: true, bot_id: 'b', secret: 's' } },
        createWebSocket: () => ws,
      }),
      { trustTier: 'builtin' },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: tmpDir('coworker-wecom-partial-'), workspaceRoot: '' }),
    )
    await registry.startAll(async () => {})
    const tick = () => new Promise((r) => setTimeout(r, 20))
    await tick()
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
    await tick()
    await coordinator.flush('wecom:corp:single:alice')
    const before = sentFrames.length
    const participant = 'wecom:corp:single:alice'
    const result = await registry.dispatch({
      participant_id: participant,
      message: `${paraA}\n\n${paraB}\n\n${paraC}`,
    })

    // The beginning of the reply went into the placeholder stream; the proactive
    // send of the second chunk was refused and the third was never attempted.
    const frames = sentFrames.slice(before)
    const streamFinishes = frames.filter((f) => f.cmd === 'aibot_respond_msg')
    expect(streamFinishes).toHaveLength(1)
    expect((streamFinishes[0]?.body?.['stream'] as Record<string, unknown>)['content']).toBe(paraA)
    const markdowns = frames.filter(
      (f) => f.cmd === 'aibot_send_msg' && f.body?.['msgtype'] === 'markdown',
    )
    expect(
      markdowns.map((f) => (f.body?.['markdown'] as Record<string, unknown>)['content']),
    ).toEqual([paraB])
    expect(result).toBe(
      trWeCom('tool_result.communicate.wecom_sent_partial', {
        participant,
        chunks_sent: 1,
        chunks_total: 3,
        attachments_sent: 0,
        attachments_total: 0,
        cut: tr('tool_result.communicate.cut_at_text', { preview: `${'b'.repeat(60)}…` }),
        error: 'WeCom ack error (code=1): rate limited',
      }),
    )
    expect(coordinator.livePlaceholders()).toHaveLength(0)
    await registry.stopAll()
  })
})

describe('Weixin', () => {
  function boot(sendmessage: () => Response) {
    const dir = tmpDir('coworker-wx-failed-')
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
        ],
      }),
    )
    return new WeixinChannelManager({
      dataDir: dir,
      enabled: true,
      fetchImpl: (async (input: string | URL) =>
        String(input).endsWith('/ilink/bot/sendmessage')
          ? sendmessage()
          : new Response(JSON.stringify({ ret: 0 }))) as typeof fetch,
    })
  }

  it('reports a failed send with weixin_failed and keeps the pre-checks as they are', async () => {
    const manager = boot(() => new Response('nope', { status: 503 }))
    await expect(manager.send({ participant_id: 'weixin:wx-bot-1', content: '' })).rejects.toThrow(
      tr('tool_result.communicate.message_empty'),
    )
    // The transport failure is reported in words, without a URL or a token.
    await expect(
      manager.send({ participant_id: 'weixin:wx-bot-1', content: 'hi' }),
    ).rejects.toThrow(failed('weixin', trWeixin('channel.weixin.delivery_failed')))
    await expect(manager.send({ participant_id: 'weixin:ghost', content: 'hi' })).rejects.toThrow(
      failed('weixin', trWeixin('channel.weixin.connection_missing', { instance: 'ghost' })),
    )
    const missing = path.join(tmpDir('coworker-wx-failed-att-'), 'missing.png')
    const detail = `${path.basename(missing)} (${trWeixin('channel.weixin.attachment_missing', { path: missing })})`
    // A send whose attachments were all refused is not wrapped a second time.
    await expect(
      manager.send({
        participant_id: 'weixin:wx-bot-1',
        content: '',
        attachments: [{ type: 'image', path: missing }],
      }),
    ).rejects.toThrow(failed('weixin', detail))
  })
})

describe('the placeholder coordinator', () => {
  it('passes on a send the channel already reported and retries only an unexpected one', async () => {
    const calls: string[] = []
    let sendFails = false
    const inbound: InboundChannelMessage = {
      channel: 'probe',
      participant_id: 'probe:1',
      conversation_id: null,
      content: 'hi',
    }
    const adapter: ContractChannelAdapter = {
      async start() {},
      async stop() {},
      async send(_message: OutboundChannelMessage) {
        calls.push('send')
        if (sendFails) throw new ChannelDeliveryError('already reported')
        return 'sent'
      },
      status() {
        return { name: 'probe', running: true, health: 'healthy' }
      },
      capabilitiesFor: () => ({
        conversation_id: false,
        attachments: false,
        extra: false,
        progress: true,
      }),
      progress: {
        open: async () => ({ channel: 'probe', participant_id: 'probe:1', state: {} }),
        overwrite: async () => {
          calls.push('overwrite')
          return { ok: false }
        },
        close: async () => {},
      },
    }
    const registry = new ChannelRegistry()
    const coordinator = new ChannelProgressCoordinator({
      registry,
      config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
    })
    registry.setProgressCoordinator(coordinator)
    registry.registerDescriptor(
      { id: 'probe', displayName: 'probe', prefixes: ['probe:'] },
      adapter,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, {
        dataDir: mkdtempSync(path.join(os.tmpdir(), 'coworker-ctx-')),
        workspaceRoot: '',
      }),
    )
    await registry.startAll(async () => {})

    // The channel could not use the placeholder: the reply is sent normally.
    await coordinator.onInbound(inbound)
    await coordinator.flush('probe:1')
    expect(await registry.dispatch({ participant_id: 'probe:1', message: 'x' })).toBe('sent')
    expect(calls).toEqual(['overwrite', 'send'])

    // A send the channel reported itself is passed on; nothing is sent twice.
    sendFails = true
    await coordinator.onInbound(inbound)
    await coordinator.flush('probe:1')
    await expect(registry.dispatch({ participant_id: 'probe:1', message: 'x' })).rejects.toThrow(
      'already reported',
    )
    expect(calls).toEqual(['overwrite', 'send', 'overwrite', 'send'])
    await registry.stopAll()
  })
})
