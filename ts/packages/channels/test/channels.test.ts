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
  type TelegramBotLike,
} from '../src/index.js'

describe('@coworker/channels', () => {
  it('enforces allowlist and denylist access policies', () => {
    const policy = new ChannelAccessPolicy({
      telegram: { allowlist: ['telegram:1001'], denylist: ['telegram:9999'] },
    })
    expect(policy.isAllowed('telegram', 'telegram:1001')).toBe(true)
    expect(policy.isAllowed('telegram', 'telegram:2002')).toBe(false)
    expect(() => policy.assertAllowed('telegram', 'telegram:9999')).toThrow(
      ChannelAccessDeniedError,
    )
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
      new ChannelAccessPolicy({ telegram: { allowlist: ['telegram:42'] } }),
    )
    registry.register(new TelegramChannel({ botToken: 'fake', createBot: () => fakeBot }))

    const received: string[] = []
    await registry.startAll(async (msg) => {
      received.push(`${msg.participant_id}:${msg.content}`)
    })

    await handler!({ chat: { id: 42 }, from: { id: 42 }, message: { text: 'hello tg' } })
    expect(received).toEqual(['telegram:42:hello tg'])

    await expect(
      handler!({ chat: { id: 99 }, from: { id: 99 }, message: { text: 'blocked' } }),
    ).rejects.toThrow(ChannelAccessDeniedError)

    await registry.send('telegram', { participant_id: 'telegram:42', content: 'reply tg' })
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
})
