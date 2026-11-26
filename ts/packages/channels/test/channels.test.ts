import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ChannelAccessDeniedError,
  ChannelAccessPolicy,
  ChannelProgressCoordinator,
  ChannelRegistry,
  ChannelTrafficStore,
  decryptWeComFile,
  decryptWeixinMedia,
  encryptWeixinMedia,
  OpenAIChannel,
  parseContentDispositionFilename,
  renderWeixinLoginQr,
  resolveAttachmentMeta,
  sniffMediaFromBuffer,
  splitWeComMarkdown,
  TelegramChannel,
  TelegramChannelManager,
  WeComChannel,
  WeComChannelManager,
  WeixinChannel,
  WeixinChannelManager,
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

  it('supports ChannelProgressCoordinator placeholders, reminders, expiry, and fallback across Telegram and WeCom', async () => {
    // 1) Telegram progress lifecycle: open -> overwrite -> edit error fallback -> reminder & expiry
    const tgSent: Array<{ chatId: number | string; text: string }> = []
    const tgEdited: Array<{ chatId: number | string; messageId: number; text: string }> = []
    const tgDeleted: Array<{ chatId: number | string; messageId: number }> = []
    let nextMsgId = 100
    let failEdit = false
    let tgInboundHandler:
      | ((ctx: {
          chat: { id: number }
          from?: { id: number }
          message: { text: string; message_thread_id?: number }
        }) => Promise<void> | void)
      | null = null

    const tgBot: TelegramBotLike = {
      on(_filter, h) {
        tgInboundHandler = h
      },
      api: {
        async sendMessage(chatId, text) {
          tgSent.push({ chatId, text })
          nextMsgId += 1
          return { message_id: nextMsgId }
        },
        async editMessageText(chatId, messageId, text) {
          if (failEdit) throw new Error('edit failed')
          tgEdited.push({ chatId, messageId, text })
          return true
        },
        async deleteMessage(chatId, messageId) {
          tgDeleted.push({ chatId, messageId })
          return true
        },
      },
      start() {},
      stop() {},
    }

    let fakeNowMs = 1_000_000
    const notices: Array<{ channel: string; participant_id: string; content: string }> = []
    const registry = new ChannelRegistry()
    const coordinator = new ChannelProgressCoordinator({
      registry,
      config: { enabled: true, replyReminderSeconds: 10, timeoutSeconds: 30 },
      clock: () => fakeNowMs,
      onNotice: (evt) => {
        notices.push({
          channel: evt.channel,
          participant_id: evt.participant_id,
          content: evt.content,
        })
      },
    })
    registry.setProgressCoordinator(coordinator)

    const tgMgr = new TelegramChannelManager({
      bots: {
        default: {
          enabled: true,
          bot_token: 'tg-tok',
          api_base_url: 'https://tg-proxy.local',
          poll_timeout_seconds: 45,
          display_name: 'ProxyBot',
        },
      },
      createBot: () => tgBot,
    })
    registry.register(tgMgr)
    await registry.startAll(async () => {})
    expect(tgMgr.getInstanceConfig('default')).toMatchObject({
      apiBaseUrl: 'https://tg-proxy.local',
      pollTimeoutSeconds: 45,
      displayName: 'ProxyBot',
    })

    // Inbound opens placeholder (parallel to inbound handler; flush to inspect)
    await tgInboundHandler!({ chat: { id: 7 }, from: { id: 7 }, message: { text: 'ping 1' } })
    await coordinator.flush('tg:default:7')
    expect(tgSent).toHaveLength(1)
    expect(coordinator.livePlaceholders()).toHaveLength(1)

    // Outbound overwrites placeholder via editMessageText
    await registry.dispatch({ participant_id: 'tg:default:7', message: 'pong 1' })
    expect(tgEdited).toEqual([{ chatId: '7', messageId: 101, text: tgEdited[0]!.text }])
    expect(tgEdited[0]?.text).toBe('pong 1')
    expect(coordinator.livePlaceholders()).toHaveLength(0)

    // Second inbound + edit failure falls back to normal sendMessage & deletes placeholder
    await tgInboundHandler!({ chat: { id: 7 }, from: { id: 7 }, message: { text: 'ping 2' } })
    await coordinator.flush('tg:default:7')
    failEdit = true
    await registry.dispatch({ participant_id: 'tg:default:7', message: 'pong 2' })
    expect(tgDeleted).toContainEqual({ chatId: '7', messageId: 102 })
    expect(tgSent.at(-1)?.text).toBe('pong 2')
    failEdit = false

    // Third inbound triggers reply_reminder at +11s and expiry at +31s
    await tgInboundHandler!({ chat: { id: 7 }, from: { id: 7 }, message: { text: 'ping 3' } })
    await coordinator.flush('tg:default:7')
    fakeNowMs += 11_000
    await coordinator.maintain()
    expect(notices.some((n) => n.channel === 'progress_reminder')).toBe(true)

    fakeNowMs += 20_000
    await coordinator.maintain()
    expect(notices.some((n) => n.channel === 'progress_expired')).toBe(true)
    expect(coordinator.livePlaceholders()).toHaveLength(0)

    await registry.stopAll()
  })

  it('supports WeCom progress stream, Weixin reconfigure limits, and OpenAI tool_result_fold_chars', async () => {
    // 1) WeCom progress open -> overwrite
    class ProgressWS implements WeComWebSocketLike {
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
        this.emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }) })
      }
      close(): void {
        this.readyState = 3
      }
    }

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-chan-opts-'))
    try {
      let ws!: ProgressWS
      const wecom = new WeComChannelManager({
        dataDir: tmp,
        bots: { corp: { enabled: true, bot_id: 'b', secret: 's', upload_timeout_seconds: 12 } },
        createWebSocket: () => {
          ws = new ProgressWS()
          return ws
        },
      })
      const reg = new ChannelRegistry()
      const coord = new ChannelProgressCoordinator({
        registry: reg,
        config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
      })
      reg.setProgressCoordinator(coord)
      reg.register(wecom)
      await reg.startAll(async () => {})
      ws.emit('open', {})
      ws.emit('message', {
        data: JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'wc-req-1' },
          body: { msgid: 'm1', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'hi' } },
        }),
      })
      await new Promise((r) => setTimeout(r, 20))
      const openFrame = ws.sentFrames.find(
        (f) => f['cmd'] === 'aibot_respond_msg' && (f['body'] as { stream?: { finish?: boolean } })?.stream?.finish === false,
      )
      expect(openFrame).toBeDefined()

      await reg.dispatch({ participant_id: 'wecom:corp:single:u1', message: 'final answer' })
      const finishFrame = ws.sentFrames.at(-1)
      expect(finishFrame?.['cmd']).toBe('aibot_respond_msg')
      expect((finishFrame?.['body'] as { stream?: { finish?: boolean; content?: string } })?.stream).toMatchObject({
        finish: true,
        content: 'final answer',
      })
      await reg.stopAll()

      // 2) WeixinManager limits reconfigure
      const wxMgr = new WeixinChannelManager({
        dataDir: tmp,
        enabled: true,
        maxDownloadMb: 50,
        maxUploadMb: 60,
        uploadTimeoutSeconds: 90,
      })
      expect(wxMgr.status().details).toMatchObject({
        enabled: true,
        max_download_mb: 50,
        max_upload_mb: 60,
        upload_timeout_seconds: 90,
      })
      wxMgr.reconfigure({ enabled: false, maxDownloadMb: 120, uploadTimeoutSeconds: 150 })
      expect(wxMgr.status().details).toMatchObject({
        enabled: false,
        max_download_mb: 120,
        upload_timeout_seconds: 150,
      })

      // 3) OpenAIChannel toolResultFoldChars
      const inboundTexts: string[] = []
      const oa = new OpenAIChannel({
        timeoutMs: 2000,
        toolResultFoldChars: 20,
        detailsDir: path.join(tmp, 'oa_details'),
        onInbound: (m) => {
          inboundTexts.push(m.content)
        },
      })
      const turn = await oa.startUserTurn({
        participantId: 'openai:api',
        conversationId: 'c-fold',
        userText: 'run tool',
        catalog: new Map([['big_tool', { name: 'big_tool' }]]),
        stream: false,
      })
      const call = turn.registerClientCall('big_tool', {})
      turn.flushToolCalls()
      oa.settleTurn(turn, await turn.completion)

      await oa.startToolFollowup({
        participantId: 'openai:api',
        conversationId: 'c-fold',
        results: { [call.id]: 'X'.repeat(50) },
        stream: false,
      })
      expect(inboundTexts.at(-1)).toContain('20')
      expect(inboundTexts.at(-1)).toContain('tool-result-big_tool-')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('opens placeholders in parallel without blocking inbound and avoids overwrite races, while recording channel traffic', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-chan-parallel-'))
    try {
      const sent: Array<{ chatId: number | string; text: string }> = []
      const edited: Array<{ chatId: number | string; messageId: number; text: string }> = []
      let msgId = 200
      let tgHandler:
        | ((ctx: { chat: { id: number }; from?: { id: number }; message: { text: string } }) => Promise<void> | void)
        | null = null

      const slowBot: TelegramBotLike = {
        on(_filter, h) {
          tgHandler = h
        },
        api: {
          async sendMessage(chatId, text) {
            // Simulate slow Telegram placeholder call
            await new Promise((r) => setTimeout(r, 120))
            msgId += 1
            sent.push({ chatId, text })
            return { message_id: msgId }
          },
          async editMessageText(chatId, messageId, text) {
            edited.push({ chatId, messageId, text })
            return true
          },
        },
        start() {},
        stop() {},
      }

      const traffic = new ChannelTrafficStore(path.join(tmp, 'channel_traffic.jsonl'))
      const registry = new ChannelRegistry(
        new ChannelAccessPolicy({ telegram: { inbound_deny: ['tg:default:999'] } }),
        traffic,
      )
      const coordinator = new ChannelProgressCoordinator({
        registry,
        config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
      })
      registry.setProgressCoordinator(coordinator)
      registry.register(
        new TelegramChannelManager({
          bots: { default: { enabled: true, bot_token: 'tok' } },
          createBot: () => slowBot,
        }),
      )

      let deliveredAt = 0
      const startedAt = Date.now()
      await registry.startAll(async () => {
        deliveredAt = Date.now()
      })

      // Inbound enqueue must not block on the 120ms placeholder request
      await tgHandler!({ chat: { id: 55 }, from: { id: 55 }, message: { text: 'fast msg' } })
      expect(deliveredAt - startedAt).toBeLessThan(80)

      // Immediate dispatch while openProgress is still in flight serializes behind openProgress and overwrites it cleanly
      await registry.dispatch({ participant_id: 'tg:default:55', message: 'instant reply' })
      expect(sent).toHaveLength(1)
      expect(edited).toEqual([{ chatId: '55', messageId: 201, text: 'instant reply' }])
      expect(coordinator.livePlaceholders()).toHaveLength(0)

      // Denied inbound also recorded in ChannelTrafficStore
      await expect(
        tgHandler!({ chat: { id: 999 }, from: { id: 999 }, message: { text: 'blocked' } }),
      ).rejects.toThrow(ChannelAccessDeniedError)

      const entries = traffic.recent(10)
      expect(entries.some((e) => e.direction === 'inbound' && e.status === 'received' && e.participant_id === 'tg:default:55')).toBe(true)
      expect(entries.some((e) => e.direction === 'outbound' && e.status === 'sent' && e.participant_id === 'tg:default:55')).toBe(true)
      expect(entries.some((e) => e.direction === 'inbound' && e.status === 'denied' && e.reason === 'policy')).toBe(true)

      await registry.stopAll()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('uploads WeCom outbound media in chunks, caches by path/mtime/size, and delivers via reply/proactive/progress frames', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-wecom-media-'))
    try {
      const sentFrames: Array<{ cmd: string; headers?: { req_id?: string }; body?: Record<string, unknown> }> = []
      const listeners = new Map<string, Array<(evt: unknown) => void>>()
      const emit = (type: string, evt: unknown) => {
        for (const fn of listeners.get(type) ?? []) fn(evt)
      }
      let uploadSeq = 0

      const mockWs: WeComWebSocketLike = {
        readyState: 1,
        addEventListener(type: string, listener: (evt: unknown) => void) {
          const list = listeners.get(type) ?? []
          list.push(listener)
          listeners.set(type, list)
          if (type === 'open') {
            queueMicrotask(() => listener(undefined))
          }
        },
        send(raw: string) {
          const frame = JSON.parse(raw) as {
            cmd: string
            headers?: { req_id?: string }
            body?: Record<string, unknown>
          }
          sentFrames.push(frame)
          const reqId = frame.headers?.req_id ?? ''
          queueMicrotask(() => {
            if (frame.cmd === 'aibot_subscribe' || frame.cmd === 'aibot_respond_msg' || frame.cmd === 'aibot_send_msg') {
              emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }) })
            } else if (frame.cmd === 'aibot_upload_media_init') {
              uploadSeq += 1
              emit('message', {
                data: JSON.stringify({
                  headers: { req_id: reqId },
                  errcode: 0,
                  body: { upload_id: `up_${uploadSeq}` },
                }),
              })
            } else if (frame.cmd === 'aibot_upload_media_chunk') {
              emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }) })
            } else if (frame.cmd === 'aibot_upload_media_finish') {
              emit('message', {
                data: JSON.stringify({
                  headers: { req_id: reqId },
                  errcode: 0,
                  body: { type: 'image', media_id: `mid_${uploadSeq}`, created_at: '1700000000' },
                }),
              })
            }
          })
        },
        close() {
          emit('close', { code: 1000, reason: 'closed' })
        },
      }

      const mgr = new WeComChannelManager({
        dataDir: tmp,
        bots: { default: { enabled: true, bot_id: 'bot1', secret: 'sec1' } },
        ackTimeoutMs: 2000,
        createWebSocket: () => mockWs,
      })
      const ac = new AbortController()
      const inboundEvents: Array<{ participant_id: string; conversation_id: string | null; content: string }> = []
      await mgr.start(async (msg) => {
        inboundEvents.push(msg)
      }, ac.signal)
      await new Promise((r) => setTimeout(r, 20))

      // Inject an inbound callback frame to cache a fresh passive reply req_id
      emit('message', {
        data: JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'req_inbound_1' },
          body: {
            msgid: 'm1',
            chattype: 'single',
            from: { userid: 'alice' },
            msgtype: 'text',
            text: { content: 'send screenshot' },
          },
        }),
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(inboundEvents).toHaveLength(1)

      const imgPath = path.join(tmp, 'preview.png')
      writeFileSync(imgPath, Buffer.from('PNGDATA-IMAGE-PAYLOAD'))

      // First send uses fresh inbound frame for text, then proactive send_msg for uploaded image
      await mgr.send({
        participant_id: 'wecom:default:single:alice',
        conversation_id: null,
        content: 'Here is the file:',
        attachments: [{ path: imgPath }],
      })

      const initFrames = sentFrames.filter((f) => f.cmd === 'aibot_upload_media_init')
      const chunkFrames = sentFrames.filter((f) => f.cmd === 'aibot_upload_media_chunk')
      const finishFrames = sentFrames.filter((f) => f.cmd === 'aibot_upload_media_finish')
      expect(initFrames).toHaveLength(1)
      expect(initFrames[0]?.body?.['type']).toBe('image')
      expect(chunkFrames).toHaveLength(1)
      expect(finishFrames).toHaveLength(1)

      const mediaSend = sentFrames.find(
        (f) => f.cmd === 'aibot_send_msg' && f.body?.['msgtype'] === 'image',
      )
      expect(mediaSend?.body?.['image']).toEqual({ media_id: 'mid_1' })

      // Second send of unchanged file hits mtime/size cache (no second init upload!) and uses fresh frame if content is empty
      emit('message', {
        data: JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'req_inbound_2' },
          body: {
            msgid: 'm2',
            chattype: 'single',
            from: { userid: 'alice' },
            msgtype: 'text',
            text: { content: 'image only please' },
          },
        }),
      })
      await new Promise((r) => setTimeout(r, 20))

      await mgr.send({
        participant_id: 'wecom:default:single:alice',
        conversation_id: null,
        content: '',
        attachments: [{ path: imgPath }],
      })
      expect(sentFrames.filter((f) => f.cmd === 'aibot_upload_media_init')).toHaveLength(1)
      const passiveMediaReply = sentFrames.find(
        (f) => f.cmd === 'aibot_respond_msg' && f.body?.['msgtype'] === 'image',
      )
      expect(passiveMediaReply?.headers?.req_id).toBe('req_inbound_2')
      expect(passiveMediaReply?.body?.['image']).toEqual({ media_id: 'mid_1' })

      // Size limit enforcement for voice (> 2MB)
      const hugeAmr = path.join(tmp, 'huge.amr')
      writeFileSync(hugeAmr, Buffer.alloc(2 * 1024 * 1024 + 1))
      await expect(
        mgr.send({
          participant_id: 'wecom:default:single:alice',
          content: '',
          attachments: [{ path: hugeAmr }],
        }),
      ).rejects.toThrow(/exceeds WeCom voice limit/)

      ac.abort()
      await mgr.stop()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('preserves PDF/media extensions via Content-Disposition and magic-byte sniffing across WeCom, Weixin, and Telegram', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-inbound-media-'))
    try {
      // 1) Pure helper checks
      expect(
        parseContentDispositionFilename("attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95%E6%8A%A5%E5%91%8A.pdf"),
      ).toBe('测试报告.pdf')
      expect(parseContentDispositionFilename('inline; filename="quarterly report.pdf"')).toBe(
        'quarterly report.pdf',
      )

      const pdfBytes = Buffer.from('%PDF-1.4\n%fake-pdf\n')
      const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1])
      expect(sniffMediaFromBuffer(pdfBytes)).toEqual({ mime: 'application/pdf', ext: '.pdf' })
      expect(sniffMediaFromBuffer(pngBytes)).toEqual({ mime: 'image/png', ext: '.png' })

      const repaired = resolveAttachmentMeta({
        buffer: pdfBytes,
        preferredFilename: '1662214fd1fdbfa45df8bbe53f61d7dc.bin',
        fallbackBasename: 'msg1',
        fallbackExt: 'bin',
        fallbackMime: 'application/octet-stream',
      })
      expect(repaired).toEqual({
        filename: '1662214fd1fdbfa45df8bbe53f61d7dc.pdf',
        mediaType: 'application/pdf',
      })

      // 2) WeCom inbound PDF with UTF-8 Content-Disposition + headless PDF without filename
      const listeners = new Map<string, Array<(evt: unknown) => void>>()
      const emit = (type: string, evt: unknown) => {
        for (const fn of listeners.get(type) ?? []) fn(evt)
      }
      const wecomInbound: Array<{ attachments?: Array<{ filename: string; media_type: string; saved_path: string; data?: string | null }> }> = []
      const wecomMgr = new WeComChannelManager({
        dataDir: tmp,
        bots: { default: { enabled: true, bot_id: 'bot1', secret: 'sec1' } },
        createWebSocket: () => ({
          readyState: 1,
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? []
            list.push(listener)
            listeners.set(type, list)
            if (type === 'open') queueMicrotask(() => listener(undefined))
          },
          send(raw) {
            const f = JSON.parse(raw) as { headers?: { req_id?: string } }
            queueMicrotask(() => {
              emit('message', { data: JSON.stringify({ headers: { req_id: f.headers?.req_id }, errcode: 0 }) })
            })
          },
          close() {},
        }),
        fetchImpl: (async (url: string | URL) => {
          const u = String(url)
          if (u.includes('with-cd')) {
            return new Response(pdfBytes, {
              status: 200,
              headers: {
                'content-disposition': "attachment; filename*=UTF-8''%E5%90%88%E5%90%8C.pdf",
                'content-type': 'application/octet-stream',
              },
            })
          }
          return new Response(pdfBytes, {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          })
        }) as typeof fetch,
      })
      const ac = new AbortController()
      await wecomMgr.start(async (m) => {
        wecomInbound.push(m)
      }, ac.signal)
      await new Promise((r) => setTimeout(r, 20))

      emit('message', {
        data: JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'r1' },
          body: {
            msgid: 'msg_pdf_cd',
            chattype: 'single',
            from: { userid: 'u1' },
            msgtype: 'file',
            file: { url: 'https://wecom.invalid/with-cd' },
          },
        }),
      })
      emit('message', {
        data: JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'r2' },
          body: {
            msgid: 'msg_pdf_no_cd',
            chattype: 'single',
            from: { userid: 'u1' },
            msgtype: 'file',
            file: { url: 'https://wecom.invalid/no-cd' },
          },
        }),
      })
      await new Promise((r) => setTimeout(r, 40))

      expect(wecomInbound).toHaveLength(2)
      const att1 = wecomInbound[0]!.attachments![0]!
      expect(att1.filename).toBe('合同.pdf')
      expect(att1.media_type).toBe('application/pdf')
      expect(att1.saved_path.endsWith('_合同.pdf')).toBe(true)
      expect(att1.data).toBe(pdfBytes.toString('base64'))
      expect(existsSync(att1.saved_path)).toBe(true)

      const att2 = wecomInbound[1]!.attachments![0]!
      expect(att2.filename).toBe('msg_pdf_no_cd.pdf')
      expect(att2.media_type).toBe('application/pdf')
      expect(att2.saved_path.endsWith('.pdf')).toBe(true)

      // 3) Weixin encrypted CDN PDF & PNG download
      const memDir = path.join(tmp, 'memory')
      mkdirSync(memDir, { recursive: true })
      writeFileSync(
        path.join(memDir, 'weixin_connections.json'),
        JSON.stringify({
          connections: [
            {
              bot_instance_id: 'wx1',
              token: 'tok',
              base_url: 'https://ilink.invalid',
              weixin_user_id: 'wxuser',
              display_name: 'wx',
              enabled: true,
            },
          ],
        }),
      )
      const aesKey = randomBytes(16)
      const mediaAesKeyB64 = Buffer.from(aesKey.toString('hex'), 'ascii').toString('base64')
      const encPdf = encryptWeixinMedia(pdfBytes, aesKey)
      let pollCount = 0
      const wxInbound: Array<{ attachments?: Array<{ filename: string; media_type: string; saved_path: string }> }> = []
      const wxMgr = new WeixinChannelManager({
        dataDir: tmp,
        enabled: true,
        fetchImpl: (async (url: string | URL) => {
          const u = String(url)
          if (u.includes('/ilink/bot/getupdates')) {
            pollCount += 1
            if (pollCount === 1) {
              return new Response(
                JSON.stringify({
                  get_updates_buf: 'cur1',
                  msgs: [
                    {
                      message_id: 'wxm1',
                      message_type: 1,
                      from_user_id: 'wxuser',
                      context_token: 'ct1',
                      item_list: [
                        {
                          type: 4,
                          file_item: {
                            file_name: 'report.pdf',
                            media: {
                              encrypt_query_param: 'eqp_pdf',
                              aes_key: mediaAesKeyB64,
                            },
                          },
                        },
                      ],
                    },
                  ],
                }),
                { status: 200 },
              )
            }
            await new Promise((r) => setTimeout(r, 150))
            return new Response(JSON.stringify({ msgs: [] }), { status: 200 })
          }
          if (u.includes('encrypted_query_param=eqp_pdf')) {
            return new Response(encPdf, { status: 200 })
          }
          return new Response('', { status: 404 })
        }) as typeof fetch,
      })
      const wxAc = new AbortController()
      await wxMgr.start(async (m) => {
        wxInbound.push(m)
      }, wxAc.signal)
      await new Promise((r) => setTimeout(r, 50))
      wxAc.abort()
      await wxMgr.stop()

      expect(wxInbound).toHaveLength(1)
      expect(wxInbound[0]!.attachments![0]!.filename).toBe('report.pdf')
      expect(wxInbound[0]!.attachments![0]!.media_type).toBe('application/pdf')
      expect(readFileSync(wxInbound[0]!.attachments![0]!.saved_path)).toEqual(pdfBytes)

      // 4) Telegram inbound document PDF without .pdf suffix on remote path
      let tgHandler: ((ctx: unknown) => Promise<void> | void) | null = null
      const tgInbound: Array<{ attachments?: Array<{ filename: string; media_type: string; saved_path: string }> }> = []
      const tgMgr = new TelegramChannelManager({
        dataDir: tmp,
        bots: { default: { enabled: true, bot_token: 'tg_tok', api_base_url: 'https://tg.invalid' } },
        fetchImpl: (async () =>
          new Response(pdfBytes, {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          })) as typeof fetch,
        createBot: () => ({
          on(_filter, h) {
            tgHandler = h as (ctx: unknown) => Promise<void> | void
          },
          api: {
            async sendMessage() {
              return { message_id: 1 }
            },
            async getFile() {
              return { file_path: 'documents/file_42' }
            },
          },
          start() {},
          stop() {},
        }),
      })
      const tgAc = new AbortController()
      await tgMgr.start(async (m) => {
        tgInbound.push(m)
      }, tgAc.signal)
      await tgHandler!({
        chat: { id: 1001, type: 'private' },
        from: { id: 1001 },
        message: {
          caption: 'check pdf',
          document: {
            file_id: 'f1',
            file_unique_id: 'u_pdf',
            mime_type: 'application/pdf',
          },
        },
      })
      await tgMgr.stop()
      tgAc.abort()

      expect(tgInbound).toHaveLength(1)
      expect(tgInbound[0]!.attachments![0]!.filename).toBe('telegram-document-u_pdf.pdf')
      expect(tgInbound[0]!.attachments![0]!.media_type).toBe('application/pdf')
      expect(tgInbound[0]!.attachments![0]!.saved_path.endsWith('.pdf')).toBe(true)

      ac.abort()
      await wecomMgr.stop()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
