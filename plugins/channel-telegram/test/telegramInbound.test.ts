import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createInMemoryChannelContext } from '@coworker/channels'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureLogging, resetLogging } from '@coworker/core'
import {
  TelegramChannel,
  TelegramUpdateFormatError,
  contactFor,
  conversationIdFor,
  mediaFor,
  messageContent,
  trTelegram as tr,
  type TelegramMessageLike,
  type TelegramUpdateLike,
  type TelegramBotLike,
} from '../src/index.js'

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

/** The warnings the Telegram channel wrote to the console. */
const telegramWarnings = (lines: string[]) =>
  lines.filter((line) => line.includes('| WARNING  | [channels.telegram] '))

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

type Sender = Record<string, unknown>
const senderFields = (sender: Sender) => ({
  name:
    String(sender['title'] ?? '') ||
    [String(sender['first_name'] ?? ''), String(sender['last_name'] ?? '')].join(' ').trim() ||
    '-',
  sender: typeof sender['id'] === 'number' ? sender['id'] : '?',
  username: sender['username'] ? `@${sender['username']}` : '-',
})
const header = (kind: 'private' | 'group' | 'channel') =>
  tr('channel.telegram.chat_header', { type: tr(`channel.telegram.chat_${kind}`) })
const identity = (sender: Sender) => tr('channel.telegram.sender_identity', senderFields(sender))
const groupSender = (sender: Sender) => tr('channel.telegram.group_sender', senderFields(sender))
const forwardedFrom = (sender: string) => tr('channel.telegram.forwarded_from', { sender })
const replyBlock = (sender: string, content: string) =>
  tr('channel.telegram.reply', { sender, content })
const unknownSender = () => tr('channel.telegram.sender_unknown')
const summary = (labelKey: string, filename: string, mediaType: string) =>
  tr('channel.telegram.media_summary', { kind: tr(labelKey), filename, media_type: mediaType })

const privateChat = { id: 100, type: 'private', first_name: 'Ada', last_name: 'Lovelace' }
const groupChat = { id: -20, type: 'supergroup', title: 'The Group' }

describe('Telegram inbound text (Python telegram/adapter.py)', () => {
  it('prefixes every message with the chat header', () => {
    expect(messageContent({ chat: privateChat, text: 'hello' })).toBe(`${header('private')}hello`)
    expect(messageContent({ chat: groupChat, text: 'hi all' })).toBe(`${header('group')}hi all`)
    expect(messageContent({ chat: { id: -3, type: 'channel' }, text: 'announcement' })).toBe(
      `${header('channel')}announcement`,
    )
    // The caption of a media message is the text, used verbatim.
    expect(messageContent({ chat: privateChat, caption: '  spaced  ' })).toBe(
      `${header('private')}  spaced  `,
    )
  })

  it('names the group sender, preferring sender_chat over from', () => {
    const from = { id: 7, first_name: 'Bob', username: 'bob' }
    expect(messageContent({ chat: groupChat, from, text: 'hi' })).toBe(
      `${header('group')}${groupSender(from)}hi`,
    )
    // A message posted on behalf of another chat names that chat.
    const news = { id: 30, title: 'News', username: 'news' }
    expect(messageContent({ chat: groupChat, from, sender_chat: news, text: 'hi' })).toBe(
      `${header('group')}${groupSender(news)}hi`,
    )
    // Private chats carry no sender line; a group message without a sender neither.
    expect(messageContent({ chat: privateChat, from, text: 'dm' })).toBe(`${header('private')}dm`)
    expect(messageContent({ chat: groupChat, text: 'anonymous' })).toBe(
      `${header('group')}anonymous`,
    )
    // A sender without a name or id is still identified.
    expect(messageContent({ chat: groupChat, from: {}, text: 'x' })).toBe(
      `${header('group')}${tr('channel.telegram.group_sender', {
        name: '-',
        sender: '?',
        username: '-',
      })}x`,
    )
  })

  it('describes a forwarded message by its origin', () => {
    const forwarded = (forward_origin: Record<string, unknown>) =>
      messageContent({ chat: privateChat, forward_origin, text: 'look' })
    const user = { id: 5, first_name: 'Eve', last_name: 'E.', username: 'eve' }
    expect(forwarded({ type: 'user', sender_user: user })).toBe(
      `${header('private')}${forwardedFrom(identity(user))}look`,
    )
    // A hidden user is named by the display name Telegram reports.
    expect(forwarded({ type: 'hidden_user', sender_user_name: 'Someone' })).toBe(
      `${header('private')}${forwardedFrom('Someone')}look`,
    )
    // A channel or chat origin is described like a sender.
    const channel = { id: -9, title: 'Source', type: 'channel' }
    expect(forwarded({ type: 'chat', sender_chat: channel })).toBe(
      `${header('private')}${forwardedFrom(identity(channel))}look`,
    )
    expect(forwarded({ type: 'channel', chat: channel })).toContain(
      forwardedFrom(identity(channel)),
    )
    // An origin without a usable payload falls back to "unknown sender".
    expect(forwarded({ type: 'other' })).toBe(
      `${header('private')}${forwardedFrom(unknownSender())}look`,
    )
    // Automatic forwards from the channel's discussion group are not marked.
    expect(
      messageContent({
        chat: groupChat,
        forward_origin: { type: 'chat', sender_chat: channel },
        is_automatic_forward: true,
        text: 'auto',
      }),
    ).toBe(`${header('group')}auto`)
  })

  it('quotes the referenced message of a reply', () => {
    const cyd = { id: 8, first_name: 'Cyd' }
    expect(
      messageContent({
        chat: privateChat,
        reply_to_message: { chat: privateChat, from: cyd, text: 'first line\nsecond line' },
        text: 'answering',
      }),
    ).toBe(
      `${header('private')}${replyBlock(identity(cyd), '> first line\n> second line')}answering`,
    )
    // A reply to media previews the media and its caption.
    expect(
      messageContent({
        chat: privateChat,
        reply_to_message: {
          chat: privateChat,
          from: cyd,
          caption: 'see this',
          photo: [{ file_id: 'p', file_unique_id: 'u1' }],
        },
        text: 'nice',
      }),
    ).toBe(
      `${header('private')}${replyBlock(
        identity(cyd),
        `> ${summary('channel.telegram.image', 'telegram-photo-u1.jpg', 'image/jpeg')} see this`,
      )}nice`,
    )
    // An explicit quote of the referenced text wins over the message preview.
    const quoted = messageContent({
      chat: privateChat,
      reply_to_message: { chat: privateChat, from: cyd, text: 'whole message' },
      quote: { text: 'just this part' },
      text: 'agreed',
    })
    expect(quoted).toContain('> just this part')
    expect(quoted).not.toContain('whole message')
    // A quote without a replied message still shows the quoted text.
    expect(messageContent({ chat: privateChat, quote: { text: 'loose quote' }, text: 'hm' })).toBe(
      `${header('private')}${replyBlock(unknownSender(), '> loose quote')}hm`,
    )
  })

  it('truncates long references and describes external replies and story replies', () => {
    const reply = messageContent({
      chat: privateChat,
      reply_to_message: { chat: privateChat, from: { id: 1 }, text: 'x'.repeat(1500) },
      text: 'late',
    })
    // header, reference title, quoted preview, then the reply itself
    const lines = reply.split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[2]).toBe(`> ${'x'.repeat(999)}…`)
    expect(lines[3]).toBe('late')
    // Windows and bare-Mac line endings in the reference are normalized.
    const crlf = messageContent({
      chat: privateChat,
      reply_to_message: { chat: privateChat, from: { id: 1 }, text: 'a\r\nb\rc' },
      text: 'ok',
    })
    expect(crlf).toContain('> a\n> b\n> c')

    const elsewhere = { id: -40, title: 'Elsewhere', type: 'channel' }
    expect(
      messageContent({
        chat: privateChat,
        external_reply: {
          origin: { type: 'chat', sender_chat: elsewhere },
          text: 'from elsewhere',
        },
        text: 'fwd?',
      }),
    ).toBe(
      `${header('private')}${tr('channel.telegram.external_reply', {
        sender: identity(elsewhere),
        content: '> from elsewhere',
      })}fwd?`,
    )
    // An external reply whose origin cannot be read names an unknown sender.
    expect(
      messageContent({ chat: privateChat, external_reply: { text: 'mystery' }, text: 'who' }),
    ).toContain(
      tr('channel.telegram.external_reply', { sender: unknownSender(), content: '> mystery' }),
    )
    // A reply to a story references the story.
    expect(messageContent({ chat: privateChat, reply_to_story: { id: 1 }, text: 'lol' })).toBe(
      `${header('private')}${replyBlock(unknownSender(), `> ${tr('channel.telegram.story')}`)}lol`,
    )
  })

  it('summarizes media before its caption and never drops a media message without text', () => {
    // The largest photo of the set, always JPEG.
    const photo: TelegramMessageLike = {
      chat: privateChat,
      photo: [
        { file_id: 'small', file_unique_id: 's' },
        { file_id: 'big', file_unique_id: 'b', file_size: 2048 },
      ],
    }
    expect(mediaFor(photo)).toEqual({
      fileId: 'big',
      kind: 'photo',
      filename: 'telegram-photo-b.jpg',
      mediaType: 'image/jpeg',
      labelKey: 'channel.telegram.image',
      fileSize: 2048,
    })
    expect(messageContent(photo)).toBe(
      `${header('private')}${summary('channel.telegram.image', 'telegram-photo-b.jpg', 'image/jpeg')}`,
    )
    expect(messageContent({ ...photo, caption: 'a photo' })).toBe(
      `${header('private')}${summary('channel.telegram.image', 'telegram-photo-b.jpg', 'image/jpeg')}\na photo`,
    )

    // A document keeps the sender's name and declared type.
    expect(
      mediaFor({
        chat: privateChat,
        document: {
          file_id: 'd',
          file_unique_id: 'du',
          file_name: '/etc/../report v2.pdf',
          mime_type: 'application/pdf',
        },
      }),
    ).toMatchObject({
      kind: 'document',
      filename: 'report v2.pdf',
      declaredName: 'report v2.pdf',
      mediaType: 'application/pdf',
    })
    // Animation is more specific than the document compatibility field.
    expect(
      mediaFor({
        chat: privateChat,
        animation: { file_id: 'a', file_unique_id: 'au' },
        document: { file_id: 'd2' },
        voice: { file_id: 'v', file_unique_id: 'vu' },
      }),
    ).toMatchObject({
      kind: 'animation',
      fileId: 'a',
      filename: 'telegram-animation-au.mp4',
      mediaType: 'video/mp4',
    })
    expect(mediaFor({ chat: privateChat, voice: { file_id: 'v', file_unique_id: 'vu' } })).toEqual({
      fileId: 'v',
      kind: 'voice',
      filename: 'telegram-voice-vu.ogg',
      mediaType: 'audio/ogg',
      labelKey: 'channel.telegram.voice',
    })
    expect(mediaFor({ chat: privateChat })).toBeNull()
    // The summary shown for a saved file can use the name it was saved under.
    expect(
      messageContent(photo, mediaFor(photo), {
        filename: 'photo.png',
        media_type: 'image/png',
      }),
    ).toBe(`${header('private')}${summary('channel.telegram.image', 'photo.png', 'image/png')}`)
  })

  it('turns sticker, contact, venue, location, poll, dice, and story messages into text', () => {
    const content = (message: Record<string, unknown>) =>
      messageContent({ chat: privateChat, ...(message as TelegramMessageLike) })
    expect(content({ sticker: { emoji: '😀' } })).toBe(
      `${header('private')}${tr('channel.telegram.sticker', { emoji: ' 😀' })}`,
    )
    expect(content({ sticker: {} })).toBe(
      `${header('private')}${tr('channel.telegram.sticker', { emoji: '' })}`,
    )
    expect(
      content({
        contact: { first_name: 'Tim', last_name: 'Cook', phone_number: '+1 555', user_id: 42 },
      }),
    ).toBe(
      `${header('private')}${tr('channel.telegram.contact', {
        name: 'Tim Cook',
        phone: '+1 555',
        user: 42,
      })}`,
    )
    // Missing contact details are shown as dashes.
    expect(content({ contact: { first_name: 'X', user_id: 'abc' } })).toBe(
      `${header('private')}${tr('channel.telegram.contact', {
        name: 'X',
        phone: '-',
        user: '-',
      })}`,
    )
    expect(
      content({
        venue: {
          title: 'Central',
          address: '1 Main St',
          location: { latitude: 1.5, longitude: 2.5 },
        },
      }),
    ).toBe(
      `${header('private')}${tr('channel.telegram.venue', {
        title: 'Central',
        address: '1 Main St',
        latitude: 1.5,
        longitude: 2.5,
      })}`,
    )
    expect(content({ venue: { title: 'Nowhere', location: { latitude: 'x' } } })).toBe(
      `${header('private')}${tr('channel.telegram.venue', {
        title: 'Nowhere',
        address: '-',
        latitude: '-',
        longitude: '-',
      })}`,
    )
    expect(content({ location: { latitude: -33.9, longitude: 151.2 } })).toBe(
      `${header('private')}${tr('channel.telegram.location', { latitude: -33.9, longitude: 151.2 })}`,
    )
    expect(
      content({
        poll: { question: 'Lunch?', options: [{ text: 'Noodles' }, { text: '' }, 'junk'] },
      }),
    ).toBe(
      `${header('private')}${tr('channel.telegram.poll', { question: 'Lunch?', options: 'Noodles' })}`,
    )
    expect(content({ poll: { options: 'nope' } })).toBe(
      `${header('private')}${tr('channel.telegram.poll', { question: '-', options: '-' })}`,
    )
    expect(content({ dice: { emoji: '🎰', value: 5 } })).toBe(
      `${header('private')}${tr('channel.telegram.dice', { emoji: '🎰', value: 5 })}`,
    )
    expect(content({ dice: {} })).toBe(
      `${header('private')}${tr('channel.telegram.dice', { emoji: '🎲', value: '-' })}`,
    )
    expect(content({ story: { id: 9 } })).toBe(
      `${header('private')}${tr('channel.telegram.story')}`,
    )
    // Anything else Telegram may send is reported instead of silently dropped.
    expect(messageContent({ chat: privateChat })).toBe(
      `${header('private')}${tr('channel.telegram.unsupported')}`,
    )
  })

  it('identifies chats and topics, and refuses updates that cannot become an event', () => {
    expect(contactFor({ chat: privateChat })).toEqual({
      chatId: 100,
      kind: 'private',
      displayName: 'Ada Lovelace',
      username: '',
    })
    expect(contactFor({ chat: { id: 5, type: 'private', username: 'sam' } }).displayName).toBe(
      '@sam',
    )
    expect(contactFor({ chat: groupChat })).toEqual({
      chatId: -20,
      kind: 'group',
      displayName: 'The Group',
      username: '',
    })
    expect(contactFor({ chat: { id: -1, type: 'group', title: 'Team' } }).kind).toBe('group')
    expect(() => contactFor({ chat: { id: 1 } })).toThrow(TelegramUpdateFormatError)
    expect(() => contactFor({ chat: { id: 1, type: 'sender' } })).toThrow(
      tr('channel.telegram.chat_type_invalid', { type: 'sender' }),
    )
    expect(() => contactFor({} as TelegramMessageLike)).toThrow(tr('channel.telegram.chat_invalid'))
    expect(conversationIdFor({ message_thread_id: 12 })).toBe('12')
    expect(
      conversationIdFor({ message_thread_id: '12' } as unknown as TelegramMessageLike),
    ).toBeNull()
    expect(conversationIdFor({} as TelegramMessageLike)).toBeNull()
  })
})

describe('Telegram inbound media and malformed updates through the channel', () => {
  function createBot() {
    const received: Array<{ content: string; attachments?: Array<{ filename: string }> }> = []
    const state = {
      fileInfo: {
        file_path: 'photos/big_1.jpg' as string | undefined,
        file_size: undefined as number | undefined,
      },
      fetchStatus: 200,
      fetched: [] as string[],
      getFileCalls: 0,
    }
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0])
    let handler: ((ctx: unknown) => Promise<void> | void) | null = null
    const bot: TelegramBotLike = {
      on(_filter, h) {
        handler = h as (ctx: unknown) => Promise<void> | void
      },
      api: {
        async sendMessage() {
          return { message_id: 1 }
        },
        async getFile() {
          state.getFileCalls += 1
          return { file_path: state.fileInfo.file_path, file_size: state.fileInfo.file_size }
        },
      },
      start() {},
      stop() {},
    }
    const dir = tmpDir('coworker-tg-inbound-')
    const channel = new TelegramChannel({
      context: createInMemoryChannelContext({ channelId: 'telegram', dataDir: dir }),
      botToken: 'tok',
      maxDownloadMb: 1,
      createBot: () => bot,
      fetchImpl: (async (input: string | URL) => {
        state.fetched.push(String(input))
        return state.fetchStatus === 200
          ? new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
          : new Response('nope', { status: state.fetchStatus })
      }) as typeof fetch,
    })
    const deliver = (message: Record<string, unknown>) =>
      handler!({ chat: privateChat, from: { id: 100 }, message })
    const start = () =>
      channel.start(async (msg) => {
        received.push({ content: msg.content, attachments: msg.attachments })
      }, new AbortController().signal)
    return { channel, received, state, dir, deliver, start, png }
  }

  const photoMessage = { photo: [{ file_id: 'p1', file_unique_id: 'u1' }] }
  const photoSummary = summary('channel.telegram.image', 'telegram-photo-u1.jpg', 'image/jpeg')
  const skipped = (filename: string) => tr('channel.telegram.attachment_skipped', { filename })
  const unavailable = (filename: string) =>
    tr('channel.telegram.attachment_unavailable', { filename })

  it('delivers a photo without a caption with its summary and the saved file', async () => {
    const { channel, received, deliver, state, start } = createBot()
    await start()

    await deliver(photoMessage)
    expect(received).toHaveLength(1)
    expect(received[0]?.content).toBe(`${header('private')}${photoSummary}`)
    expect(received[0]?.attachments?.[0]?.filename).toBe('telegram-photo-u1.jpg')
    expect(state.fetched[0]).toBe('https://api.telegram.org/file/bottok/photos/big_1.jpg')
    // The sender is remembered only once its message was accepted.
    expect(channel.listConnections()).toMatchObject([
      { participant_id: 'tg:default:100', kind: 'telegram:private', display_name: 'Ada Lovelace' },
    ])
    expect(channel.knownParticipantIds()).toEqual(['tg:default:100'])
    await channel.stop()
  })

  it('keeps the message and explains why a media item was not downloaded', async () => {
    const lines = captureLogs()
    const { channel, received, deliver, state, start } = createBot()
    await start()

    // Declared too large: nothing is fetched and the caption still arrives.
    await deliver({
      ...photoMessage,
      caption: 'too big',
      photo: [{ file_id: 'p1', file_unique_id: 'u1', file_size: 2 * 1024 * 1024 }],
    })
    expect(received.at(-1)?.content).toBe(
      `${header('private')}${photoSummary}\ntoo big\n${skipped('telegram-photo-u1.jpg')}`,
    )
    expect(state.getFileCalls).toBe(0)
    expect(received.at(-1)?.attachments).toBeUndefined()

    // Too large according to getFile.
    state.fileInfo = { file_path: 'documents/big.pdf', file_size: 3 * 1024 * 1024 }
    await deliver({ document: { file_id: 'd1', file_unique_id: 'du1', file_name: 'big.pdf' } })
    expect(received.at(-1)?.content).toContain(skipped('big.pdf'))
    expect(state.fetched).toHaveLength(0)

    // An HTTP failure and a missing path are logged and explained in the text.
    state.fileInfo = { file_path: 'documents/x.pdf', file_size: undefined }
    state.fetchStatus = 404
    await deliver({ document: { file_id: 'd1', file_unique_id: 'du1', file_name: 'x.pdf' } })
    expect(received.at(-1)?.content).toContain(unavailable('x.pdf'))
    // An HTTP failure is a warning that carries the status.
    expect(telegramWarnings(lines).some((w) => w.includes(String(404)))).toBe(true)

    state.fileInfo = { file_path: undefined, file_size: undefined }
    await deliver({ document: { file_id: 'd1', file_unique_id: 'du1', file_name: 'x.pdf' } })
    expect(received.at(-1)?.content).toContain(unavailable('x.pdf'))
    expect(
      telegramWarnings(lines).some((w) => w.includes(tr('channel.telegram.file_path_missing'))),
    ).toBe(true)
    expect(received.at(-1)?.attachments).toBeUndefined()

    // Everything back to normal: the file arrives.
    state.fileInfo = { file_path: 'photos/big_1.jpg', file_size: undefined }
    state.fetchStatus = 200
    await deliver(photoMessage)
    expect(received.at(-1)?.attachments?.[0]?.filename).toBe('telegram-photo-u1.jpg')
    await channel.stop()
  })

  it('copies a local Bot API file instead of downloading it', async () => {
    const { channel, received, deliver, state, dir, start, png } = createBot()
    // A local Bot API Server stores the file where this process can read it.
    const localPath = path.join(dir, 'local-store', 'file_7.jpg')
    mkdirSync(path.dirname(localPath), { recursive: true })
    writeFileSync(localPath, png)
    state.fileInfo = { file_path: localPath, file_size: undefined }
    await start()

    await deliver(photoMessage)
    expect(state.fetched).toHaveLength(0)
    expect(received[0]?.attachments?.[0]?.filename).toBe('telegram-photo-u1.jpg')
    expect(received[0]?.content).toBe(`${header('private')}${photoSummary}`)
    expect(existsSync(localPath)).toBe(true)
    await channel.stop()
  })

  it('drops an update whose chat cannot be used instead of retrying it forever', async () => {
    const lines = captureLogs()
    const updates: TelegramUpdateLike[][] = [
      // Unsupported chat type: can never become an event.
      [{ update_id: 1, message: { chat: { id: 1, type: 'sender' }, text: 'x' } }],
      // No chat at all.
      [{ update_id: 2, message: { text: 'no chat' } }],
      // A channel post is delivered like a message.
      [{ update_id: 3, channel_post: { chat: { id: -3, type: 'channel' }, text: 'post' } }],
    ]
    const offsets: number[] = []
    const bot: TelegramBotLike = {
      on() {},
      api: {
        async sendMessage() {
          return { message_id: 1 }
        },
        async getMe() {
          return { id: 1 }
        },
        async getUpdates(args, signal) {
          offsets.push(args.offset)
          const batch = updates.shift()
          if (batch) return batch
          return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        },
      },
      start() {},
      stop() {},
    }
    const channel = new TelegramChannel({
      context: createInMemoryChannelContext({
        channelId: 'telegram',
        dataDir: tmpDir('coworker-tg-drop-'),
      }),
      botToken: 'tok',
      retrySeconds: 0.02,
      createBot: () => bot,
    })
    const received: string[] = []
    const ac = new AbortController()
    await channel.start(async (msg) => {
      received.push(msg.content)
    }, ac.signal)
    // Both malformed updates were skipped over: the offset moved past each of
    // them instead of fetching them again.
    await expect.poll(() => offsets).toEqual([0, 2, 3, 4])
    expect(received).toEqual([`${header('channel')}post`])
    const warnings = telegramWarnings(lines)
    expect(
      warnings.filter((w) =>
        w.includes(tr('channel.telegram.chat_type_invalid', { type: 'sender' })),
      ),
    ).toHaveLength(1)
    expect(warnings.filter((w) => w.includes(tr('channel.telegram.chat_invalid')))).toHaveLength(1)
    ac.abort()
    await channel.stop()
  })

  it('polls a grammy-style Api instance whose getUpdates reads this.raw', async () => {
    // grammY's `Bot.api` is an `Api` class: pulling `getUpdates` off it and
    // calling it detached loses `this`, which failed every poll attempt with
    // "Cannot read properties of undefined (reading 'raw')".
    const offsets: number[] = []
    class Api {
      raw = {
        getUpdates: (args: { offset: number }, signal?: AbortSignal) => {
          offsets.push(args.offset)
          // Park the poll like the real long poll does, so the loop idles
          // instead of spinning; the abort resolves it on shutdown.
          return new Promise<TelegramUpdateLike[]>((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        },
      }
      async getMe() {
        return { id: 1 }
      }
      getUpdates(args: { offset: number }, signal?: AbortSignal) {
        return this.raw.getUpdates({ ...args }, signal)
      }
    }
    const api = new Api()
    const bot: TelegramBotLike = {
      on() {},
      api: api as unknown as TelegramBotLike['api'],
      start() {},
      stop() {},
    }
    const channel = new TelegramChannel({
      context: createInMemoryChannelContext({
        channelId: 'telegram',
        dataDir: tmpDir('coworker-tg-receiver-'),
      }),
      botToken: 'tok',
      retrySeconds: 0.02,
      createBot: () => bot,
    })
    const ac = new AbortController()
    await channel.start(async () => {}, ac.signal)
    await expect.poll(() => offsets.length).toBeGreaterThan(0)
    expect(offsets[0]).toBe(0)
    ac.abort()
    await channel.stop()
  })

  it('rejects an unusable conversation_id on the way out and reports an unavailable Bot', async () => {
    const { channel, deliver, start } = createBot()
    await expect(channel.send({ participant_id: 'tg:default:100', content: 'hi' })).rejects.toThrow(
      tr('channel.telegram.bot_unavailable', { instance: 'default' }),
    )
    await expect(
      channel.openProgress(
        {
          channel: 'telegram',
          participant_id: 'tg:default:100',
          conversation_id: null,
          content: '',
        },
        'x',
      ),
    ).resolves.toBeNull()

    await start()
    // Placeholders are offered in private chats only: by the known contact's
    // kind, or by Telegram's ID convention for a chat not yet seen.
    expect(channel.capabilitiesFor('tg:default:100')).toMatchObject({ progress: true })
    expect(channel.capabilitiesFor('tg:default:-20')).toMatchObject({ progress: false })
    await deliver(photoMessage)
    expect(channel.capabilitiesFor('tg:default:100')).toMatchObject({ progress: true })
    expect(channel.capabilitiesFor('tg:default:999')).toMatchObject({ progress: true })
    expect(channel.capabilitiesFor('tg:default:-999')).toMatchObject({ progress: false })

    for (const conversation of ['abc', '0', '-5', '12.5']) {
      await expect(
        channel.send({
          participant_id: 'tg:default:100',
          content: 'x',
          conversation_id: conversation,
        }),
      ).rejects.toThrow(tr('channel.telegram.conversation_invalid', { conversation }))
    }
    await channel.stop()
    await expect(channel.send({ participant_id: 'tg:default:100', content: 'hi' })).rejects.toThrow(
      tr('channel.telegram.bot_unavailable', { instance: 'default' }),
    )
  })
})
