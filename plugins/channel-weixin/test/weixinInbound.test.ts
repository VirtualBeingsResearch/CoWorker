import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configureLogging, flushLogging, resetLogging } from '@coworker/core'
import { ChannelRegistry } from '@coworker/channels'
import { WeixinChannelManager, formatByteSize, trWeixin as tr } from '../src/index.js'

const tmpDirs: string[] = []

afterEach(async () => {
  // Let pending file-log writes settle before removing temporary directories.
  await flushLogging()
  resetLogging()
  vi.restoreAllMocks()
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

/**
 * The logger's console lines for one test, taken from the logger itself: every
 * level by default, or what the console shows from `consoleLevel` up.
 */
function captureLogs(options: { consoleLevel?: 'debug' | 'info'; filePath?: string } = {}) {
  const lines: string[] = []
  configureLogging({
    filePath: options.filePath,
    consoleLevel: options.consoleLevel ?? 'debug',
    colorize: false,
    writeConsole: (line) => lines.push(line),
  })
  return lines
}

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

interface PollResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  get_updates_buf?: string
  msgs?: Array<Record<string, unknown>>
}

const textMessage = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
  message_id: id,
  message_type: 1,
  from_user_id: 'wx-user',
  context_token: 'ctx-wx-user',
  item_list: [{ type: 1, text_item: { text } }],
  ...extra,
})

interface SavedState {
  connections: Record<string, { cursor: string; context_tokens: Record<string, string> }>
}

/** A Weixin account with a scripted long poll and a record of what the Bot sent. */
function boot(
  options: {
    /** Replies by the cursor the poller sends; unknown cursors get an empty batch. */
    polls?: Record<string, () => PollResponse | Response | Promise<PollResponse | Response>>
    maxDownloadMb?: number
    media?: (url: string) => Response | undefined
  } = {},
) {
  const dir = tmpDir('coworker-weixin-inbound-')
  mkdirSync(path.join(dir, 'memory'), { recursive: true })
  const statePath = path.join(dir, 'memory', 'weixin_state.json')
  writeFileSync(
    path.join(dir, 'memory', 'weixin_connections.json'),
    JSON.stringify({
      connections: [
        {
          bot_instance_id: 'wx-bot-1',
          token: 'tok-1',
          base_url: 'https://ilink.invalid',
          weixin_user_id: '',
          display_name: 'Main',
          enabled: true,
        },
      ],
    }),
  )
  const cursors: string[] = []
  const sentMessages: Array<Record<string, unknown>> = []
  const mediaRequests: string[] = []
  const pollScript = options.polls ?? {}
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/ilink/bot/getupdates')) {
      const cursor = String(
        (JSON.parse(String(init?.body ?? '{}')) as { get_updates_buf?: string }).get_updates_buf ??
          '',
      )
      cursors.push(cursor)
      await new Promise((r) => setTimeout(r, 5))
      const result = pollScript[cursor] ? await pollScript[cursor]!() : undefined
      return result instanceof Response
        ? result
        : new Response(JSON.stringify(result ?? { msgs: [] }))
    }
    if (url.endsWith('/ilink/bot/sendmessage')) {
      sentMessages.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ret: 0 }))
    }
    // CDN download
    mediaRequests.push(url)
    return options.media?.(url) ?? new Response('', { status: 404 })
  }) as typeof fetch
  const manager = new WeixinChannelManager({
    dataDir: dir,
    enabled: true,
    retrySeconds: 0.02,
    ...(options.maxDownloadMb !== undefined ? { maxDownloadMb: options.maxDownloadMb } : {}),
    fetchImpl,
  })
  const registry = new ChannelRegistry()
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
  const received: Array<{
    participant_id: string
    conversation_id: string | null
    content: string
    attachments?: Array<{ filename: string }>
  }> = []
  const start = (handler?: (content: string) => void) =>
    registry.startAll(async (msg) => {
      received.push({
        participant_id: msg.participant_id,
        conversation_id: msg.conversation_id,
        content: msg.content,
        attachments: msg.attachments,
      })
      handler?.(msg.content)
    })
  /** The persisted state file, empty until something was saved. */
  const state = (): SavedState =>
    existsSync(statePath)
      ? (JSON.parse(readFileSync(statePath, 'utf8')) as SavedState)
      : { connections: {} }
  const waitFor = async (predicate: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for condition')
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  const stop = () => registry.stopAll()
  return {
    manager,
    received,
    cursors,
    sentMessages,
    mediaRequests,
    start,
    state,
    waitFor,
    stop,
    dir,
  }
}

describe('Weixin inbound alignment', () => {
  it('renders byte counts for notes like Python', () => {
    expect(formatByteSize(20 * 1024 * 1024)).toBe('20 MB')
    expect(formatByteSize((200 * 1024 + 512) * 1024)).toBe('200.5 MB')
    expect(formatByteSize(1024 * 1024 * 1024)).toBe('1 GB')
    expect(formatByteSize((2 * 1024 + 100) * 1024 * 1024)).toBe('2.1 GB')
    expect(formatByteSize(1536 * 1024)).toBe('1.5 MB')
  })

  it('carries the 1:1 session id as the conversation id', async () => {
    const { start, received, waitFor, stop } = boot({
      polls: {
        '': () => ({
          get_updates_buf: 'cur-1',
          msgs: [
            textMessage('m1', 'first', { session_id: 'sess-abc' }),
            textMessage('m2', 'second without a session'),
            textMessage('m3', 'third', { session_id: '   ' }),
          ],
        }),
      },
    })
    await start()
    await waitFor(() => received.length === 3)
    expect(received.map((m) => [m.conversation_id, m.content])).toEqual([
      ['sess-abc', 'first'],
      [null, 'second without a session'],
      [null, 'third'],
    ])
    expect(received.every((m) => m.participant_id === 'weixin:wx-bot-1')).toBe(true)
    await stop()
  })

  it('moves the cursor only after the whole batch was delivered, so a failed batch is retried', async () => {
    let fail = true
    const { start, received, cursors, state, waitFor, stop } = boot({
      polls: {
        '': () => ({
          get_updates_buf: 'cur-1',
          msgs: [textMessage('m1', 'first'), textMessage('m2', 'second')],
        }),
      },
    })
    const lines = captureLogs()
    await start((content) => {
      if (content === 'first' && fail) {
        fail = false
        throw new Error('agent loop exploded')
      }
    })

    // The first attempt dies on the first message; the second one gets the whole batch.
    await waitFor(() => received.filter((m) => m.content === 'second').length === 1)
    expect(received.map((m) => m.content)).toEqual(['first', 'first', 'second'])
    // Both attempts polled with the same cursor; only then did it advance.
    expect(cursors.slice(0, 2)).toEqual(['', ''])
    expect(cursors[2]).toBe('cur-1')
    // The failure streak was logged once, as a warning that carries the reason.
    expect(
      lines.filter((line) => line.includes('| WARNING') && line.includes('agent loop exploded')),
    ).toHaveLength(1)
    await waitFor(() => state().connections['wx-bot-1']?.cursor === 'cur-1')
    expect(state().connections['wx-bot-1']).toEqual({
      cursor: 'cur-1',
      context_tokens: { 'wx-user': 'ctx-wx-user' },
    })
    await stop()
  })

  it('keeps the cursor through API errors and logs each failure streak once', async () => {
    let httpFailures = 2
    const { start, received, cursors, waitFor, stop } = boot({
      polls: {
        '': () => {
          // The API is unavailable twice, then answers.
          if (httpFailures > 0) {
            httpFailures -= 1
            return new Response('bad gateway', { status: 502 })
          }
          return { ret: 0, get_updates_buf: 'cur-1', msgs: [textMessage('m1', 'hello')] }
        },
      },
    })
    const lines = captureLogs()
    await start()
    await waitFor(() => received.length === 1)
    expect(received[0]?.content).toBe('hello')
    // The cursor only moved once the message was delivered.
    expect(cursors.slice(0, 3)).toEqual(['', '', ''])
    expect(cursors[3]).toBe('cur-1')
    // The first failure of the streak is the one warning ...
    expect(lines.filter((line) => line.includes('| WARNING') && line.includes('502'))).toHaveLength(
      1,
    )
    // ... the second failed poll repeats it at debug only (Python `_run_connection`).
    expect(lines.filter((line) => line.includes('| DEBUG') && line.includes('502'))).toHaveLength(1)
    // The recovery is noticed at info, naming the account.
    expect(lines.some((line) => line.includes('| INFO') && line.includes('wx-bot-1'))).toBe(true)
    await stop()

    // An error code in an otherwise successful response is a poll failure as well.
    const failing = boot({
      polls: { '': () => ({ ret: -14, errcode: 9, errmsg: 'invalid cursor' }) },
    })
    const failingLines = captureLogs()
    await failing.start()
    await failing.waitFor(() => failing.cursors.length >= 3)
    // Each failure streak is logged as a warning once.
    expect(
      failingLines.filter(
        (line) =>
          line.includes('| WARNING') && line.includes('ret=-14') && line.includes('invalid cursor'),
      ),
    ).toHaveLength(1)
    expect(failing.received).toEqual([])
    await failing.stop()
  })

  it('shows a recovery on the console at info, and the repeats of a failure only in the file', async () => {
    let httpFailures = 2
    const { start, received, waitFor, stop, dir } = boot({
      polls: {
        '': () => {
          // The API is unavailable twice, then answers.
          if (httpFailures > 0) {
            httpFailures -= 1
            return new Response('bad gateway', { status: 502 })
          }
          return { ret: 0, get_updates_buf: 'cur-1', msgs: [textMessage('m1', 'hello')] }
        },
      },
    })
    // What the console shows by default, and the file that keeps debug as well.
    const logFile = path.join(dir, 'runtime.log')
    const lines = captureLogs({ consoleLevel: 'info', filePath: logFile })
    await start()
    await waitFor(() => received.length === 1)
    // The recovery of the account is on the console at info, after one warning.
    expect(lines.filter((line) => line.includes('| WARNING'))).toHaveLength(1)
    expect(lines.filter((line) => line.includes('| INFO'))).toHaveLength(1)
    expect(lines.some((line) => line.includes('| DEBUG'))).toBe(false)
    // The second failed poll, which would repeat with every poll, is in the file only, at debug:
    // one entry, with the error and its stack on the lines below the message.
    await flushLogging()
    const debugEntries =
      readFileSync(logFile, 'utf8').match(/^[^\n]*\| DEBUG +\| [^\n]*(\n {4}[^\n]*)*/gm) ?? []
    expect(debugEntries).toHaveLength(1)
    expect(debugEntries[0]).toContain('| channels.weixinManager | ')
    expect(debugEntries[0]).toContain('502')
    await stop()
  })

  it('explains media that is too large or could not be downloaded instead of dropping it', async () => {
    const imageItem = (param: string) => ({
      type: 2,
      image_item: { media: { encrypt_query_param: param } },
    })
    /** A response that declares a size without sending the body. */
    const declared = (bytes: number) =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(bytes) }),
        arrayBuffer: async () => {
          throw new Error('the body of an oversized item must not be read')
        },
      }) as unknown as Response
    const mediaByParam: Record<string, () => Response> = {
      eqp_declared_huge: () => declared(21 * 1024 * 1024),
      eqp_actually_huge: () => new Response(Buffer.alloc(2 * 1024 * 1024, 1)),
      eqp_broken: () => new Response('nope', { status: 500 }),
    }
    const { start, received, mediaRequests, waitFor, stop } = boot({
      maxDownloadMb: 1,
      polls: {
        '': () => ({
          get_updates_buf: 'cur-1',
          msgs: [
            {
              message_id: 'm-media',
              message_type: 1,
              from_user_id: 'wx-user',
              context_token: 'ctx-wx-user',
              session_id: 'sess-1',
              item_list: [
                { type: 1, text_item: { text: 'two pictures' } },
                imageItem('eqp_declared_huge'),
                imageItem('eqp_actually_huge'),
                imageItem('eqp_broken'),
              ],
            },
          ],
        }),
      },
      media: (url) =>
        mediaByParam[new URL(url).searchParams.get('encrypted_query_param') ?? '']?.(),
    })
    const lines = captureLogs()
    await start()
    await waitFor(() => received.length === 1)
    const skipped = (size: string) =>
      tr('channel.weixin.attachment_skipped', {
        filename: 'weixin-image-m-media',
        size,
        limit: '1 MB',
      })
    // Every image item is already named in the text; the notices follow.
    const image = tr('channel.weixin.image')
    expect(received[0]?.content).toBe(
      [
        `two pictures\n${image}\n${image}\n${image}`,
        skipped('21 MB'),
        skipped('2 MB'),
        tr('channel.weixin.attachment_unavailable', { filename: 'weixin-image-m-media' }),
      ].join('\n'),
    )
    expect(received[0]?.attachments).toBeUndefined()
    expect(mediaRequests).toHaveLength(3)
    // Only the transport failure is a download error worth a log line.
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('| WARNING  | [channels.weixinManager] ')
    expect(lines[0]).toContain('500')
    await stop()
  })

  it('saves a media item that arrives within the limit, and skips non-user messages', async () => {
    const aesKey = randomBytes(16)
    const cipher = createCipheriv('aes-128-ecb', aesKey, null)
    const sealed = Buffer.concat([cipher.update(Buffer.from('%PDF-1.4 tiny')), cipher.final()])
    const mediaAesKeyB64 = Buffer.from(aesKey.toString('hex'), 'ascii').toString('base64')
    const { start, received, waitFor, stop } = boot({
      maxDownloadMb: 1,
      polls: {
        '': () => ({
          get_updates_buf: 'cur-1',
          msgs: [
            // Sent by the Bot itself, and by nobody: neither is an inbound message.
            { message_id: 'm-bot', message_type: 2, from_user_id: 'wx-user', item_list: [] },
            { message_id: 'm-nobody', message_type: 1, item_list: [] },
            {
              message_id: 'm-file',
              message_type: 1,
              from_user_id: 'wx-user',
              context_token: 'ctx-wx-user',
              item_list: [
                {
                  type: 4,
                  file_item: {
                    file_name: 'tiny.pdf',
                    media: { encrypt_query_param: 'eqp_ok', aes_key: mediaAesKeyB64 },
                  },
                },
              ],
            },
          ],
        }),
      },
      media: () => new Response(sealed),
    })
    await start()
    await waitFor(() => received.length === 1)
    expect(received[0]?.attachments).toMatchObject([
      { filename: 'tiny.pdf', media_type: 'application/pdf' },
    ])
    expect(received[0]?.content).not.toContain('attachment')
    await stop()
  })

  it('picks the one known user as recipient, but refuses when several are known', async () => {
    const first = boot({
      polls: {
        '': () => ({
          get_updates_buf: 'cur-1',
          msgs: [textMessage('m1', 'hi', { from_user_id: 'solo-user', context_token: 'ctx-solo' })],
        }),
      },
    })
    await first.start()
    await first.waitFor(
      () => Object.keys(first.state().connections['wx-bot-1']?.context_tokens ?? {}).length === 1,
    )
    await first.manager.send({ participant_id: 'weixin:wx-bot-1', content: 'hello back' })
    const msg = first.sentMessages[0]?.['msg'] as Record<string, unknown>
    expect(msg['to_user_id']).toBe('solo-user')
    expect(msg['context_token']).toBe('ctx-solo')
    await first.stop()

    // A configured recipient wins over what the account remembers.
    const dir = tmpDir('coworker-weixin-recipient-')
    mkdirSync(path.join(dir, 'memory'), { recursive: true })
    writeFileSync(
      path.join(dir, 'memory', 'weixin_connections.json'),
      JSON.stringify({
        connections: [
          {
            bot_instance_id: 'wx-bot-1',
            token: 'tok-1',
            base_url: 'https://ilink.invalid',
            weixin_user_id: 'owner',
            display_name: 'Main',
            enabled: true,
          },
        ],
      }),
    )
    const sent: Array<Record<string, unknown>> = []
    const manager = new WeixinChannelManager({
      dataDir: dir,
      enabled: true,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        if (String(input).endsWith('/ilink/bot/sendmessage')) {
          sent.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        }
        return new Response(JSON.stringify({ ret: 0 }))
      }) as typeof fetch,
    })
    await manager.send({ participant_id: 'weixin:wx-bot-1', content: 'for the owner' })
    expect((sent[0]?.['msg'] as Record<string, unknown>)['to_user_id']).toBe('owner')

    // Two remembered users and no configured recipient: ambiguous.
    const ambiguous = tmpDir('coworker-weixin-ambiguous-')
    mkdirSync(path.join(ambiguous, 'memory'), { recursive: true })
    writeFileSync(
      path.join(ambiguous, 'memory', 'weixin_connections.json'),
      JSON.stringify({
        connections: [
          {
            bot_instance_id: 'wx-bot-1',
            token: 'tok-1',
            base_url: 'https://ilink.invalid',
            weixin_user_id: '',
            display_name: 'Main',
            enabled: true,
          },
        ],
      }),
    )
    writeFileSync(
      path.join(ambiguous, 'memory', 'weixin_state.json'),
      JSON.stringify({
        connections: {
          'wx-bot-1': { cursor: 'cur-9', context_tokens: { 'user-a': 'ctx-a', 'user-b': 'ctx-b' } },
        },
      }),
    )
    const twoUsers = new WeixinChannelManager({
      dataDir: ambiguous,
      enabled: true,
      fetchImpl: (async () => new Response(JSON.stringify({ ret: 0 }))) as typeof fetch,
    })
    await expect(
      twoUsers.send({ participant_id: 'weixin:wx-bot-1', content: 'anyone?' }),
    ).rejects.toThrow('Weixin recipient is unavailable')
  })
})
