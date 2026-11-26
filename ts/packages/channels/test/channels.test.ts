import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ChannelAccessDeniedError,
  ChannelAccessPolicy,
  ChannelRegistry,
  decryptWeComFile,
  decryptWeixinMedia,
  encryptWeixinMedia,
  renderWeixinLoginQr,
  splitWeComMarkdown,
  TelegramChannel,
  TelegramChannelManager,
  WeComChannel,
  WeComChannelManager,
  WeixinChannel,
  type TelegramBotLike,
  type WeComWebSocketLike,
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

  it('connects WeComChannelManager via native WebSocket protocol, replies via cached frame, falls back to proactive send, decrypts media, and reconfigures', async () => {
    // 1) Test AES-256-CBC decryption (with 32-byte key + PKCS#7 padding) & markdown chunking
    const aesKey = randomBytes(32)
    const aesKeyB64 = aesKey.toString('base64').replace(/=+$/, '')
    const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16))
    const encrypted = Buffer.concat([cipher.update(Buffer.from('wecom-media-payload')), cipher.final()])
    expect(decryptWeComFile(encrypted, aesKeyB64).toString('utf8')).toBe('wecom-media-payload')
    expect(splitWeComMarkdown('a'.repeat(30), 12)).toEqual(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aaaaaa'])

    // 2) Fake WebSocket server side for WeComChannelManager
    class FakeWS implements WeComWebSocketLike {
      readyState = 1
      sentFrames: Array<Record<string, unknown>> = []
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
        const frame = JSON.parse(data) as Record<string, unknown>
        this.sentFrames.push(frame)
        const headers = frame['headers'] as Record<string, unknown>
        const reqId = String(headers?.['req_id'] ?? '')
        const cmd = String(frame['cmd'] ?? '')
        if (cmd === 'aibot_subscribe' || cmd === 'aibot_respond_msg' || cmd === 'aibot_send_msg' || cmd === 'ping') {
          this.emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }) })
        }
      }
      close(code = 1000, reason = ''): void {
        this.readyState = 3
        this.emit('close', { code, reason })
      }
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-wecom-mgr-'))
    const sockets = new Map<string, FakeWS>()
    try {
      const mgr = new WeComChannelManager({
        dataDir: tmpDir,
        bots: {
          corp1: { enabled: true, bot_id: 'bot_a', secret: 'sec_a' },
        },
        createWebSocket: (_url, instanceId) => {
          const ws = new FakeWS()
          sockets.set(instanceId, ws)
          return ws
        },
      })

      const inbound: Array<{ pid: string; conv: string | null; text: string }> = []
      const ac = new AbortController()
      await mgr.start((msg) => {
        inbound.push({ pid: msg.participant_id, conv: msg.conversation_id ?? null, text: msg.content })
      }, ac.signal)

      const ws1 = sockets.get('corp1')!
      ws1.emit('open', {})
      expect(ws1.sentFrames[0]?.['cmd']).toBe('aibot_subscribe')
      expect(mgr.status().details).toMatchObject({ accounts: 1, active: 1, authenticated: 1, instances: ['corp1'] })

      // Simulate single inbound frame
      ws1.emit('message', {
        data: JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'req-inbound-1' },
          body: {
            msgid: 'm1',
            chattype: 'single',
            from: { userid: 'zhangsan' },
            msgtype: 'text',
            text: { content: '你好企微' },
          },
        }),
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(inbound).toEqual([{ pid: 'wecom:corp1:single:zhangsan', conv: null, text: '你好企微' }])

      // First reply consumes cached inbound frame -> aibot_respond_msg
      await mgr.send({ participant_id: 'wecom:corp1:single:zhangsan', content: '收到，你好！' })
      expect(ws1.sentFrames.at(-1)?.['cmd']).toBe('aibot_respond_msg')

      // Second reply with no cached frame -> proactive aibot_send_msg
      await mgr.send({ participant_id: 'wecom:corp1:single:zhangsan', content: '补充说明' })
      expect(ws1.sentFrames.at(-1)?.['cmd']).toBe('aibot_send_msg')

      // Hot reconfigure removes corp1 and starts corp2
      await mgr.reconfigure({ corp2: { enabled: true, bot_id: 'bot_b', secret: 'sec_b' } })
      expect(ws1.readyState).toBe(3)
      const ws2 = sockets.get('corp2')!
      ws2.emit('open', {})
      expect(mgr.status().details).toMatchObject({ accounts: 1, active: 1, authenticated: 1, instances: ['corp2'] })
      await mgr.stop()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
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
