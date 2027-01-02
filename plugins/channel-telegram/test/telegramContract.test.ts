import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { InputFile } from 'grammy'
import { afterEach, describe, expect, it } from 'vitest'
import { resetLogging, tr } from '@coworker/core'
import {
  CHANNEL_UPLOAD_SOURCE,
  ChannelAccessPolicy,
  ChannelProgressCoordinator,
  ChannelRegistry,
  createInMemoryChannelContext,
} from '@coworker/channels'
import {
  TelegramChannel,
  TelegramChannelManager,
  trTelegram,
  type TelegramBotLike,
} from '../src/index.js'

const tmpDirs: string[] = []

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
  resetLogging()
})

// Every Telegram message now starts with the channel-owned chat header.
const privateHeader = () =>
  trTelegram('channel.telegram.chat_header', { type: trTelegram('channel.telegram.chat_private') })

describe('@coworker/plugin-channel-telegram', () => {
  it('wires TelegramChannel via grammy contract through ChannelRegistry', async () => {
    const sent: Array<{ chatId: number | string; text: string }> = []
    let handler:
      | ((ctx: {
          chat: { id: number; type?: string }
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
    registry.register(
      new TelegramChannel({
        context: createInMemoryChannelContext({ channelId: 'telegram' }),
        botToken: 'fake',
        createBot: () => fakeBot,
      }),
    )

    const received: string[] = []
    await registry.startAll(async (msg) => {
      received.push(`${msg.participant_id}:${msg.conversation_id ?? 'null'}:${msg.content}`)
    })

    await handler!({
      chat: { id: 42, type: 'private' },
      from: { id: 42 },
      message: { text: 'hello tg' },
    })
    expect(received).toEqual([`tg:default:42:null:${privateHeader()}hello tg`])

    // A policy-denied sender gets the localized notice instead of a rejected handler promise
    await handler!({
      chat: { id: 99, type: 'private' },
      from: { id: 99 },
      message: { text: 'blocked' },
    })

    await registry.send('telegram', { participant_id: 'tg:default:42', content: 'reply tg' })
    expect(sent).toEqual([
      { chatId: '99', text: tr('channel.access.inbound_denied_reply') },
      { chatId: '42', text: 'reply tg' },
    ])
    await registry.stopAll()
  })

  it('uploads Telegram outbound image, file, and mp4 video attachments via send and overwriteProgress with workspaceRoot resolution and background status notices', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-tg-outbound-'))
    try {
      const sendDir = path.join(tmp, '.coworker', 'scratch', 'send')
      mkdirSync(sendDir, { recursive: true })
      writeFileSync(path.join(sendDir, 'channel-test.png'), Buffer.from('PNG-BYTES'))
      writeFileSync(path.join(sendDir, 'channel-report.md'), Buffer.from('# report\nhello'))
      writeFileSync(path.join(sendDir, 'channel-test.mp4'), Buffer.from('MP4-BYTES'))
      writeFileSync(path.join(sendDir, 'oversize.bin'), Buffer.alloc(2 * 1024 * 1024 + 1))

      const messages: Array<{
        chatId: number | string
        text: string
        other?: Record<string, unknown>
      }> = []
      const edited: Array<{ chatId: number | string; messageId: number; text: string }> = []
      const photos: Array<{
        chatId: number | string
        file: InputFile | string
        other?: Record<string, unknown>
      }> = []
      const docs: Array<{
        chatId: number | string
        file: InputFile | string
        other?: Record<string, unknown>
      }> = []
      const videos: Array<{
        chatId: number | string
        file: InputFile | string
        other?: Record<string, unknown>
      }> = []
      let failNextDoc = false
      let msgSeq = 500
      let tgHandler: ((ctx: unknown) => Promise<void> | void) | null = null

      const fakeBot: TelegramBotLike = {
        on(_filter, h) {
          tgHandler = h as (ctx: unknown) => Promise<void> | void
        },
        api: {
          async sendMessage(chatId, text, other) {
            messages.push({ chatId, text, other })
            msgSeq += 1
            return { message_id: msgSeq }
          },
          async editMessageText(chatId, messageId, text) {
            edited.push({ chatId, messageId, text })
            return true
          },
          async deleteMessage() {
            return true
          },
          async sendPhoto(chatId, photo, other) {
            photos.push({ chatId, file: photo, other })
            return { message_id: ++msgSeq }
          },
          async sendDocument(chatId, doc, other) {
            if (failNextDoc) {
              failNextDoc = false
              throw new Error('https://api.telegram.org/botSECRET/sendDocument failed')
            }
            docs.push({ chatId, file: doc, other })
            return { message_id: ++msgSeq }
          },
          async sendVideo(chatId, video, other) {
            videos.push({ chatId, file: video, other })
            return { message_id: ++msgSeq }
          },
        },
        start() {},
        stop() {},
      }

      const registry = new ChannelRegistry()
      const coordinator = new ChannelProgressCoordinator({
        registry,
        config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
      })
      registry.setProgressCoordinator(coordinator)
      const tgMgr = new TelegramChannelManager({
        bots: {
          default: { enabled: true, bot_token: 'tg-tok', max_upload_mb: 1 },
        },
        createBot: () => fakeBot,
      })
      registry.setContextFactory((id) =>
        registry.createContext(id, { dataDir: tmp, stateDir: tmp, workspaceRoot: tmp }),
      )
      registry.registerDescriptor(
        {
          id: 'telegram',
          displayName: 'Telegram',
          prefixes: ['tg:'],
          requiresKnownParticipant: true,
        },
        tgMgr,
        {
          trustTier: 'builtin',
        },
      )

      const inboundEvents: Array<{ source?: string; participant_id: string; content: string }> = []
      await registry.startAll(async (msg) => {
        inboundEvents.push({
          source: msg.source,
          participant_id: msg.participant_id,
          content: msg.content,
        })
      })

      // 1) Active progress placeholder + text + 3 relative-path attachments (image + md + mp4)
      await tgHandler!({
        chat: { id: 8905877830, type: 'private' },
        from: { id: 8905877830 },
        message: { text: 'send all three' },
      })
      await coordinator.flush('tg:default:8905877830')
      console.log(
        'DEBUG placeholders',
        JSON.stringify(coordinator.livePlaceholders()),
        'messages',
        messages.length,
        'inbound',
        inboundEvents.length,
      )
      expect(coordinator.livePlaceholders()).toHaveLength(1)

      const overwriteResult = await registry.dispatch({
        participant_id: 'tg:default:8905877830',
        message: 'Three files attached',
        attachments: [
          {
            type: 'image',
            path: '.coworker/scratch/send/channel-test.png',
            filename: 'channel-test.png',
          },
          {
            type: 'file',
            path: '.coworker/scratch/send/channel-report.md',
            filename: 'channel-report.md',
          },
          {
            type: 'file',
            path: '.coworker/scratch/send/channel-test.mp4',
            filename: 'channel-test.mp4',
            media_type: 'video/mp4',
          },
        ],
      })
      expect(overwriteResult).toContain('Telegram')
      expect(overwriteResult).toContain('channel-test.png')
      expect(overwriteResult).toContain('channel-report.md')
      expect(overwriteResult).toContain('channel-test.mp4')
      await tgMgr.drainUploads()

      expect(edited).toHaveLength(1)
      expect(edited[0]?.text).toBe('Three files attached')
      expect(photos).toHaveLength(1)
      expect(photos[0]?.file).toBeInstanceOf(InputFile)
      expect((photos[0]?.file as InputFile).filename).toBe('channel-test.png')
      expect(docs).toHaveLength(1)
      expect((docs[0]?.file as InputFile).filename).toBe('channel-report.md')
      expect(videos).toHaveLength(1)
      expect((videos[0]?.file as InputFile).filename).toBe('channel-test.mp4')

      // Background upload status notices arrived with source='channel_upload' and did NOT open placeholders
      const uploadNotices = inboundEvents.filter((e) => e.source === CHANNEL_UPLOAD_SOURCE)
      expect(uploadNotices).toHaveLength(3)
      expect(uploadNotices.map((e) => e.content).join('\n')).toContain('channel-test.png')
      expect(uploadNotices.map((e) => e.content).join('\n')).toContain('channel-report.md')
      expect(uploadNotices.map((e) => e.content).join('\n')).toContain('channel-test.mp4')
      expect(coordinator.livePlaceholders()).toHaveLength(0)

      // 2) Attachment-only send (no text -> no empty sendMessage call), mixed valid + rejected
      const msgCountBefore = messages.length
      const partialRes = await registry.dispatch({
        participant_id: 'tg:default:8905877830',
        message: '',
        conversation_id: '42',
        attachments: [
          { type: 'file', path: '.coworker/scratch/send/channel-report.md' },
          { type: 'file', path: '.coworker/scratch/send/oversize.bin' },
          { type: 'file', path: '.coworker/scratch/send/missing.txt' },
        ],
      })
      await tgMgr.drainUploads()
      expect(messages.length).toBe(msgCountBefore)
      expect(partialRes).toContain('channel-report.md')
      expect(partialRes).toContain('oversize.bin')
      expect(partialRes).toContain('missing.txt')
      expect(docs).toHaveLength(2)
      expect(docs[1]?.other).toEqual({ message_thread_id: 42 })

      // 3) All-invalid attachments without text throws error
      await expect(
        registry.dispatch({
          participant_id: 'tg:default:8905877830',
          message: '',
          attachments: [{ type: 'voice', path: '.coworker/scratch/send/channel-report.md' }],
        }),
      ).rejects.toThrow(/voice/)

      // 4) Runtime upload error notifies chat and agent without leaking bot token/URL
      failNextDoc = true
      await registry.dispatch({
        participant_id: 'tg:default:8905877830',
        message: '',
        attachments: [{ type: 'file', path: '.coworker/scratch/send/channel-report.md' }],
      })
      await tgMgr.drainUploads()
      const failureChatMsg = messages.at(-1)?.text ?? ''
      expect(failureChatMsg).toContain('channel-report.md')
      expect(failureChatMsg).not.toContain('SECRET')
      expect(failureChatMsg).not.toContain('https://')

      // 5) localMode sends file:// URL string
      const localDocs: Array<InputFile | string> = []
      const localTg = new TelegramChannel({
        context: createInMemoryChannelContext({ channelId: 'telegram', workspaceRoot: tmp }),
        botToken: 'local-tok',
        localMode: true,
        createBot: () => ({
          on() {},
          api: {
            async sendMessage() {
              return { message_id: 1 }
            },
            async sendDocument(_chatId, doc) {
              localDocs.push(doc)
              return { message_id: 2 }
            },
          },
          start() {},
          stop() {},
        }),
      })
      const localAc = new AbortController()
      await localTg.start(async () => {}, localAc.signal)
      await localTg.send({
        participant_id: 'tg:default:100',
        content: '',
        attachments: [{ type: 'file', path: '.coworker/scratch/send/channel-report.md' }],
      })
      await localTg.drainUploads()
      expect(typeof localDocs[0]).toBe('string')
      expect(String(localDocs[0]).startsWith('file://')).toBe(true)
      await localTg.stop()

      await registry.stopAll()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
