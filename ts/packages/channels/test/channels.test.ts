import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ChannelAccessDeniedError,
  ChannelAccessPolicy,
  ChannelRegistry,
  decryptWeixinMedia,
  encryptWeixinMedia,
  renderWeixinLoginQr,
  TelegramChannel,
  TelegramChannelManager,
  WeComChannel,
  WeixinChannel,
  type TelegramBotLike,
} from '../src/index.js'

describe('@coworker/channels', () => {
  it('enforces directional allowlist, denylist, and Python fnmatch glob policies', () => {
    const policy = new ChannelAccessPolicy({
      telegram: {
        inbound_allow: ['tg:*:1001', 'tg:vip:*'],
        inbound_deny: ['tg:vip:9999'],
        outbound_deny: ['tg:vip:muted'],
      },
    })
    expect(policy.allows('telegram', 'inbound', 'tg:default:1001')).toBe(true)
    expect(policy.allows('telegram', 'inbound', 'tg:vip:42')).toBe(true)
    expect(policy.allows('telegram', 'inbound', 'tg:vip:9999')).toBe(false)
    expect(policy.allows('telegram', 'inbound', 'tg:default:2002')).toBe(false)
    expect(policy.allows('telegram', 'outbound', 'tg:default:2002')).toBe(true)
    expect(policy.allows('telegram', 'outbound', 'tg:vip:muted')).toBe(false)
    expect(() => policy.assertAllowed('telegram', 'tg:vip:9999', 'inbound')).toThrow(
      ChannelAccessDeniedError,
    )
  })

  it('manages multiple Telegram bots and hot-reconfigures them in TelegramChannelManager', async () => {
    const sent: Array<{ instanceId: string; chatId: number | string; text: string }> = []
    const stopped: string[] = []
    const handlers = new Map<string, (ctx: { chat: { id: number }; from?: { id: number }; message: { text: string } }) => Promise<void> | void>()

    const manager = new TelegramChannelManager({
      bots: {
        alpha: { enabled: true, bot_token: 'tok-alpha' },
        beta: { enabled: false, bot_token: 'tok-beta' },
      },
      createBot: (_tok, instanceId): TelegramBotLike => ({
        on(_filter, h) {
          handlers.set(instanceId, h)
        },
        api: {
          async sendMessage(chatId, text) {
            sent.push({ instanceId, chatId, text })
          },
        },
        start() {},
        stop() {
          stopped.push(instanceId)
        },
      }),
    })

    const inbound: string[] = []
    const ac = new AbortController()
    await manager.start((m) => {
      inbound.push(`${m.participant_id}:${m.content}`)
    }, ac.signal)

    expect(manager.status().details).toMatchObject({ accounts: 2, active: 1, instances: ['alpha'] })
    await handlers.get('alpha')!({ chat: { id: 10 }, from: { id: 10 }, message: { text: 'hi a' } })
    expect(inbound).toEqual(['tg:alpha:10:hi a'])

    // Hot enable beta and disable alpha
    await manager.reconfigure({
      alpha: { enabled: false, bot_token: 'tok-alpha' },
      beta: { enabled: true, bot_token: 'tok-beta' },
    })
    expect(stopped).toContain('alpha')
    expect(manager.status().details).toMatchObject({ accounts: 2, active: 1, instances: ['beta'] })
    await manager.send({ participant_id: 'tg:beta:20', content: 'hello beta' })
    expect(sent).toEqual([{ instanceId: 'beta', chatId: '20', text: 'hello beta' }])
    await manager.stop()
  })

  it('wires TelegramChannel via grammy contract through ChannelRegistry', async () => {
    const sent: Array<{ chatId: number | string; text: string }> = []
    let handler:
      | ((ctx: {
          chat: { id: number }
          from?: { id: number }
          message: { text: string; message_thread_id?: number }
        }) => Promise<void> | void)
      | null = null

    const fakeBot: TelegramBotLike = {
      on(_filter, h) {
        handler = h
      },
      api: {
        async sendMessage(chatId, text) {
          sent.push({ chatId, text })
        },
      },
      start() {},
      stop() {},
    }

    const registry = new ChannelRegistry(
      new ChannelAccessPolicy({ telegram: { allowlist: ['tg:default:42'] } }),
    )
    registry.register(new TelegramChannel({ botToken: 'fake', createBot: () => fakeBot }))

    const received: string[] = []
    await registry.startAll(async (msg) => {
      received.push(`${msg.participant_id}:${msg.conversation_id ?? 'null'}:${msg.content}`)
    })

    await handler!({ chat: { id: 42 }, from: { id: 42 }, message: { text: 'hello tg' } })
    expect(received).toEqual(['tg:default:42:null:hello tg'])

    await expect(
      handler!({ chat: { id: 99 }, from: { id: 99 }, message: { text: 'blocked' } }),
    ).rejects.toThrow(ChannelAccessDeniedError)

    await registry.send('telegram', { participant_id: 'tg:default:42', content: 'reply tg' })
    expect(sent).toEqual([{ chatId: '42', text: 'reply tg' }])
    await registry.stopAll()
  })

  it('round-trips Weixin AES-128-ECB CDN media and renders scannable login QR PNG', async () => {
    const key = randomBytes(16)
    const plain = Buffer.from('hello weixin media payload', 'utf8')
    const enc = encryptWeixinMedia(plain, key)
    expect(enc.equals(plain)).toBe(false)
    expect(decryptWeixinMedia(enc, key).equals(plain)).toBe(true)

    const qr = await renderWeixinLoginQr('https://weixin.qq.com/x/demo')
    expect(qr.readUInt32BE(16)).toBe(256)
    expect(qr.readUInt32BE(20)).toBe(256)
  })

  it('runs WeComChannel and WeixinChannel pollOnce + send cleanly', async () => {
    const wecomSent: string[] = []
    let onWeComMsg: ((evt: { senderId: string; text: string }) => void) | null = null
    const wecom = new WeComChannel({
      createClient: () => ({
        connect(cb) {
          onWeComMsg = cb
        },
        disconnect() {},
        async sendText(target, text) {
          wecomSent.push(`${target}:${text}`)
        },
      }),
    })
    const ac = new AbortController()
    const wecomInbound: string[] = []
    await wecom.start((m) => {
      wecomInbound.push(`${m.participant_id}:${m.content}`)
    }, ac.signal)
    onWeComMsg!({ senderId: 'u1', text: 'hi wecom' })
    expect(wecomInbound).toEqual(['wecom:default:single:u1:hi wecom'])
    await wecom.send({ participant_id: 'wecom:default:single:u1', content: 'pong' })
    expect(wecomSent).toEqual(['u1:pong'])
    await wecom.stop()

    const weixinBodies: Array<Record<string, unknown>> = []
    const weixin = new WeixinChannel({
      baseUrl: 'https://ilink.local',
      botToken: 'wx-token',
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.endsWith('/getupdates')) {
          return new Response(
            JSON.stringify({
              get_updates_buf: 'cursor-2',
              msgs: [
                { from_user_id: 'wx-u1', content: 'hi weixin', context_token: 'ctx-tok-99' },
              ],
            }),
            { status: 200 },
          )
        }
        weixinBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    const wxInbound: string[] = []
    const count = await weixin.pollOnce((m) => {
      wxInbound.push(`${m.participant_id}:${m.content}`)
    })
    expect(count).toBe(1)
    expect(wxInbound).toEqual(['weixin:default:hi weixin'])
    await weixin.send({ participant_id: 'weixin:default', content: 'reply wx' })
    expect(weixinBodies).toEqual([
      { to_user_id: 'wx-u1', content: 'reply wx', context_token: 'ctx-tok-99' },
    ])
  })
})
