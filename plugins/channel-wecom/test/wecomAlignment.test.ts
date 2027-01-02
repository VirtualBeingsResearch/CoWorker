import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tr as trCore } from '@coworker/core'
import {
  CHANNEL_UPLOAD_SOURCE,
  ChannelProgressCoordinator,
  ChannelRegistry,
  createInMemoryChannelContext,
} from '@coworker/channels'
import {
  WeComChannelManager,
  frameContent,
  quotePrefix,
  trWeCom as tr,
  type WeComBotEntry,
  type WeComWebSocketLike,
  type WeComWsFrame,
} from '../src/index.js'

const tmpDirs: string[] = []

afterEach(() => {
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

describe('WeCom inbound text (Python wecom/adapter.py)', () => {
  const body = (extra: Record<string, unknown>) => extra

  it('prefixes a reply with the quoted message and names who was quoted', () => {
    const aibotid = 'bot-me'
    const me = tr('channel.wecom.quote_self')
    const mePossessive = tr('channel.wecom.quote_self_possessive')
    const ada = tr('channel.wecom.quote_user', { user: 'ada' })
    const adaPossessive = tr('channel.wecom.quote_user_possessive', { user: 'ada' })
    const someone = tr('channel.wecom.quote')
    const someonePossessive = tr('channel.wecom.quote_possessive')

    // Text and voice quotes show the start of the quoted text.
    expect(
      quotePrefix(
        body({
          aibotid,
          msgquote: { msgtype: 'text', from_userid: 'ada', text: { content: 'Lunch?' } },
        }),
      ),
    ).toBe(tr('channel.wecom.quote_text', { prefix: ada, content: 'Lunch?' }))
    expect(
      quotePrefix(
        body({
          aibotid,
          msgquote: { msgtype: 'text', from_userid: aibotid, text: { content: 'Sure' } },
        }),
      ),
    ).toBe(tr('channel.wecom.quote_text', { prefix: me, content: 'Sure' }))
    expect(
      quotePrefix(body({ quote: { msgtype: 'voice', voice: { content: 'transcript' } } })),
    ).toBe(tr('channel.wecom.quote_text', { prefix: someone, content: 'transcript' }))
    // `quote` is read when `msgquote` is absent; a long quote is cut after 100 characters.
    expect(
      quotePrefix(
        body({
          quote: { msgtype: 'text', from_userid: 'ada', text: { content: 'x'.repeat(150) } },
        }),
      ),
    ).toBe(tr('channel.wecom.quote_text', { prefix: ada, content: `${'x'.repeat(100)}...` }))
    expect(
      quotePrefix(
        body({ msgquote: { msgtype: 'text', from_userid: 'ada', text: { content: '' } } }),
      ),
    ).toBe('')

    // Mixed quotes keep their text and count the images.
    expect(
      quotePrefix(
        body({
          msgquote: {
            msgtype: 'mixed',
            from_userid: 'ada',
            mixed: {
              msg_item: [
                { msgtype: 'text', text: { content: 'look' } },
                { msgtype: 'image', image: {} },
                { msgtype: 'text', text: { content: 'here' } },
                { msgtype: 'image', image: {} },
              ],
            },
          },
        }),
      ),
    ).toBe(
      tr('channel.wecom.quote_mixed', {
        prefix: ada,
        content: 'look\nhere',
        image_hint: tr('channel.wecom.image_count', { count: 2 }),
      }),
    )
    expect(
      quotePrefix(
        body({
          msgquote: { msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'image', image: {} }] } },
        }),
      ),
    ).toBe('')

    // Media quotes name the media instead of showing text.
    expect(
      quotePrefix(
        body({ msgquote: { msgtype: 'file', from_userid: 'ada', file: { name: 'report.pdf' } } }),
      ),
    ).toBe(
      tr('channel.wecom.quote_media', {
        possessive: adaPossessive,
        label: tr('channel.wecom.named_file', { name: 'report.pdf' }),
        suffix: '',
      }),
    )
    expect(
      quotePrefix(
        body({ aibotid, msgquote: { msgtype: 'image', from_userid: aibotid, image: {} } }),
      ),
    ).toBe(
      tr('channel.wecom.quote_media', {
        possessive: mePossessive,
        label: tr('channel.wecom.image'),
        suffix: '',
      }),
    )
    expect(quotePrefix(body({ msgquote: { msgtype: 'video', video: {} } }))).toBe(
      tr('channel.wecom.quote_media', {
        possessive: someonePossessive,
        label: tr('channel.wecom.video'),
        suffix: '',
      }),
    )
    // Any other type says it cannot be previewed.
    expect(quotePrefix(body({ msgquote: { msgtype: 'location', from_userid: 'ada' } }))).toBe(
      tr('channel.wecom.quote_unavailable', { possessive: adaPossessive, type: 'location' }),
    )
    expect(quotePrefix(body({ msgquote: { msgtype: '' } }))).toBe('')
    expect(quotePrefix(body({}))).toBe('')
  })

  it('names the group sender with the localized prefix and keeps single chats plain', () => {
    const from = { userid: 'zhangsan' }
    const prefix = tr('channel.wecom.group_sender', { userid: 'zhangsan' })
    expect(
      frameContent({ chattype: 'group', from, msgtype: 'text', text: { content: '你好' } }),
    ).toBe(`${prefix}你好`)
    expect(
      frameContent({ chattype: 'single', from, msgtype: 'text', text: { content: '你好' } }),
    ).toBe('你好')
    expect(frameContent({ from, msgtype: 'text', text: { content: 'hi' } })).toBe('hi')
    // Voice transcripts and the text parts of mixed messages are the body.
    expect(frameContent({ msgtype: 'voice', voice: { content: 'heard this' } })).toBe('heard this')
    expect(
      frameContent({
        msgtype: 'mixed',
        mixed: {
          msg_item: [
            { msgtype: 'image' },
            { msgtype: 'text', text: { content: 'a' } },
            { msgtype: 'text', text: { content: 'b' } },
          ],
        },
      }),
    ).toBe('a\nb')
    // A media-only message has no text beyond its quote and sender lines.
    const quote = quotePrefix({
      msgquote: { msgtype: 'text', from_userid: 'ada', text: { content: 'see attached' } },
    })
    expect(
      frameContent({
        chattype: 'group',
        from,
        msgtype: 'image',
        msgquote: { msgtype: 'text', from_userid: 'ada', text: { content: 'see attached' } },
      }),
    ).toBe(`${prefix}${quote}`)
  })
})

interface HarnessControls {
  /** Uploads whose `aibot_upload_media_init` is refused, counted from 1. */
  failUploadInit: Set<number>
  /** Let an empty stream finish be refused once. */
  failEmptyFinish: boolean
  /** Non-stream replies to these inbound request ids are refused. */
  failMediaReply: Set<string>
}

function createHarness(
  options: { fetchImpl?: typeof fetch; bots?: Record<string, WeComBotEntry> } = {},
) {
  const dir = tmpDir('coworker-wecom-align-')
  const sentFrames: Array<WeComWsFrame> = []
  const listeners = new Map<string, Array<(evt: unknown) => void>>()
  const controls: HarnessControls = {
    failUploadInit: new Set(),
    failEmptyFinish: false,
    failMediaReply: new Set(),
  }
  let uploadSeq = 0
  let lastUploadType = 'image'
  const emit = (type: string, evt: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(evt)
  }
  const ws: WeComWebSocketLike = {
    readyState: 1,
    addEventListener(type: string, listener: (ev: never) => void) {
      const handler = listener as (evt: unknown) => void
      const list = listeners.get(type) ?? []
      list.push(handler)
      listeners.set(type, list)
      if (type === 'open') queueMicrotask(() => handler(undefined))
    },
    send(raw: string) {
      const frame = JSON.parse(raw) as WeComWsFrame
      sentFrames.push(frame)
      const reqId = String(frame.headers?.req_id ?? '')
      const reply = (payload: Record<string, unknown>) =>
        emit('message', { data: JSON.stringify({ headers: { req_id: reqId }, ...payload }) })
      queueMicrotask(() => {
        if (frame.cmd === 'aibot_upload_media_init') {
          uploadSeq += 1
          lastUploadType = String(frame.body?.['type'] ?? 'image')
          if (controls.failUploadInit.has(uploadSeq)) {
            reply({ errcode: 1, errmsg: 'quota exceeded' })
          } else {
            reply({ errcode: 0, body: { upload_id: `up_${uploadSeq}` } })
          }
          return
        }
        if (frame.cmd === 'aibot_upload_media_finish') {
          reply({ errcode: 0, body: { type: lastUploadType, media_id: `mid_${uploadSeq}` } })
          return
        }
        if (frame.cmd === 'aibot_respond_msg') {
          const stream = frame.body?.['stream'] as
            { finish?: boolean; content?: string } | undefined
          if (stream?.finish === true && stream.content === '' && controls.failEmptyFinish) {
            controls.failEmptyFinish = false
            reply({ errcode: 1, errmsg: 'stream closed' })
            return
          }
          if (frame.body?.['msgtype'] !== 'stream' && controls.failMediaReply.has(reqId)) {
            reply({ errcode: 1, errmsg: 'reply expired' })
            return
          }
        }
        reply({ errcode: 0, errmsg: 'ok' })
      })
    },
    close() {
      emit('close', { code: 1000, reason: 'closed' })
    },
  }
  const manager = new WeComChannelManager({
    bots: options.bots ?? { corp: { enabled: true, bot_id: 'bot-me', secret: 'sec' } },
    createWebSocket: () => ws,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  })
  const inbound: Array<{ content: string; source?: string; attachments?: unknown[] }> = []
  const ac = new AbortController()
  const start = () => {
    manager.start(
      createInMemoryChannelContext({
        channelId: 'wecom',
        dataDir: dir,
        workspaceRoot: dir,
        onInbound: (msg) => {
          inbound.push({ content: msg.content, source: msg.source, attachments: msg.attachments })
        },
      }),
    )
    ac.signal.addEventListener('abort', () => void manager.stop(), { once: true })
  }
  /** Deliver one inbound frame to the Bot. */
  const receive = (reqId: string, body: Record<string, unknown>) =>
    emit('message', {
      data: JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: reqId },
        body: { msgid: reqId, ...body },
      }),
    })
  /** Deliver one event callback (`aibot_event_callback`) to the Bot. */
  const event = (reqId: string, body: Record<string, unknown>) =>
    emit('message', {
      data: JSON.stringify({
        cmd: 'aibot_event_callback',
        headers: { req_id: reqId },
        body: { msgid: reqId, ...body },
      }),
    })
  const settle = () => new Promise((r) => setTimeout(r, 25))
  const frames = (cmd: string) => sentFrames.filter((f) => f.cmd === cmd)
  const markdownNotices = () =>
    frames('aibot_send_msg')
      .filter((f) => f.body?.['msgtype'] === 'markdown')
      .map((f) => String((f.body?.['markdown'] as Record<string, unknown>)['content']))
  const stop = async () => {
    ac.abort()
    await manager.stop()
  }
  return {
    manager,
    inbound,
    controls,
    start,
    receive,
    event,
    settle,
    frames,
    markdownNotices,
    stop,
    dir,
  }
}

describe('WeCom channel alignment', () => {
  it('does not turn a WeCom event callback into an empty message', async () => {
    const { manager, start, receive, event, settle, inbound, frames, stop } = createHarness()
    await start()
    await settle()

    // WeCom pushes events over the same socket as messages: entering the chat,
    // clicking a template card, or rating a reply all arrive as
    // `aibot_event_callback` with `msgtype: "event"` and no message content.
    event('req-enter', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'event',
      event: { eventtype: 'enter_chat' },
    })
    event('req-feedback', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'event',
      event: { eventtype: 'feedback_event' },
    })
    await settle()
    expect(inbound).toEqual([])

    // An event is not an unanswered message either: a reply goes out on its own
    // request id instead of streaming onto the event's.
    await manager.send({ participant_id: 'wecom:corp:single:alice', content: 'hello' })
    expect(frames('aibot_respond_msg')).toHaveLength(0)
    expect(frames('aibot_send_msg')).toHaveLength(1)

    // The user's next real message still arrives.
    receive('req-text', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'hi' },
    })
    await settle()
    expect(inbound.map((msg) => msg.content)).toEqual(['hi'])
    await stop()
  })

  it('drops a message callback that says nothing to the agent', async () => {
    const { start, receive, settle, inbound, stop } = createHarness()
    await start()
    await settle()

    // A message type the Agent has no reading for, and a text message with no
    // text: neither may reach the model as an empty message.
    receive('req-link', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'link',
      link: { url: 'https://wecom.invalid/doc' },
    })
    receive('req-blank', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: '   ' },
    })
    await settle()
    expect(inbound).toEqual([])
    await stop()
  })

  it('adds the quote line to the text and downloads attachments of the quoted message', async () => {
    const pdf = Buffer.from('%PDF-1.4 quoted')
    const { start, receive, settle, inbound, stop } = createHarness({
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('quoted-pdf')) return new Response(pdf, { status: 200 })
        return new Response(pdf, { status: 200 })
      }) as typeof fetch,
    })
    await start()
    await settle()

    receive('req-quote', {
      chattype: 'single',
      from: { userid: 'zhangsan' },
      aibotid: 'bot-me',
      msgtype: 'text',
      text: { content: 'thanks' },
      // `msgquote` is the field WeCom sends today; `quote` is the older name.
      msgquote: {
        msgtype: 'file',
        from_userid: 'bot-me',
        file: { url: 'https://wecom.invalid/quoted-pdf', name: 'report.pdf' },
      },
    })
    await settle()
    expect(inbound).toHaveLength(1)
    expect(inbound[0]?.content).toBe(
      `${tr('channel.wecom.quote_media', {
        possessive: tr('channel.wecom.quote_self_possessive'),
        label: tr('channel.wecom.named_file', { name: 'report.pdf' }),
        suffix: '',
      })}thanks`,
    )
    expect(inbound[0]?.attachments).toMatchObject([
      { filename: 'report.pdf', media_type: 'application/pdf' },
    ])
    await stop()
  })

  it('reports attachments that could not be downloaded instead of dropping them silently', async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0])
    const { start, receive, settle, inbound, stop } = createHarness({
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('ok-image')) return new Response(png, { status: 200 })
        return new Response('nope', { status: 500 })
      }) as typeof fetch,
    })
    await start()
    await settle()

    // A file whose download fails, with its text.
    receive('req-file', {
      chattype: 'single',
      from: { userid: 'zhangsan' },
      msgtype: 'file',
      file: { url: 'https://wecom.invalid/broken', name: 'contract.docx' },
    })
    // A file without any URL.
    receive('req-nourl', {
      chattype: 'single',
      from: { userid: 'zhangsan' },
      msgtype: 'file',
      file: { name: 'no-address.bin' },
    })
    // A video without a URL: named by its type.
    receive('req-video', {
      chattype: 'single',
      from: { userid: 'zhangsan' },
      msgtype: 'video',
      video: {},
    })
    // A mixed message: one image downloads, one fails, one has no address.
    receive('req-mixed', {
      chattype: 'single',
      from: { userid: 'zhangsan' },
      msgtype: 'mixed',
      mixed: {
        msg_item: [
          { msgtype: 'image', image: { url: 'https://wecom.invalid/ok-image' } },
          { msgtype: 'text', text: { content: 'two shots' } },
          { msgtype: 'image', image: { url: 'https://wecom.invalid/broken-image' } },
          { msgtype: 'image', image: {} },
        ],
      },
    })
    // A quoted attachment that fails is announced as quoted.
    receive('req-quoted', {
      chattype: 'single',
      from: { userid: 'zhangsan' },
      msgtype: 'text',
      text: { content: 'and this?' },
      quote: { msgtype: 'image', image: { url: 'https://wecom.invalid/broken-image' } },
    })
    await settle()

    const failed = (label: string) =>
      tr('channel.wecom.attachment_download_failed', { attachment: label })
    const failedQuoted = (label: string) =>
      tr('channel.wecom.quote_attachment_download_failed', { attachment: label })
    // Frames are handled as they arrive, so the order of these five is not fixed.
    expect([...inbound.map((m) => m.content)].sort()).toEqual(
      [
        failed(tr('channel.wecom.named_file', { name: 'contract.docx' })),
        failed(tr('channel.wecom.named_file', { name: 'no-address.bin' })),
        failed(tr('channel.wecom.video')),
        `two shots\n${failed(tr('channel.wecom.numbered_image', { index: 2 }))}\n${failed(tr('channel.wecom.numbered_image', { index: 3 }))}`,
        `${quotePrefix({ quote: { msgtype: 'image', image: { url: 'https://wecom.invalid/broken-image' } } })}and this?\n${failedQuoted(tr('channel.wecom.image'))}`,
      ].sort(),
    )
    expect(inbound.map((m) => m.attachments?.length ?? 0).sort()).toEqual([0, 0, 0, 0, 1])
    expect(inbound.find((m) => m.content.startsWith('two shots'))?.attachments).toMatchObject([
      { filename: 'req-mixed_0.png', media_type: 'image/png' },
    ])
    // A group message keeps its sender line above the notices.
    receive('req-group', {
      chattype: 'group',
      chatid: 'team',
      from: { userid: 'zhangsan' },
      msgtype: 'file',
      file: { url: 'https://wecom.invalid/broken', name: 'plan.pdf' },
    })
    await settle()
    expect(inbound.at(-1)?.content).toBe(
      `${tr('channel.wecom.group_sender', { userid: 'zhangsan' })}\n${failed(tr('channel.wecom.named_file', { name: 'plan.pdf' }))}`,
    )
    await stop()
  })

  it('marks a chat active only while its latest message can still be answered by stream', async () => {
    const { start, receive, settle, manager, stop } = createHarness()
    await start()
    await settle()
    const alice = () =>
      manager.listConnections().find((c) => c.participant_id === 'wecom:corp:single:alice')

    // A connected Bot with no recent inbound message has no active chat.
    expect(alice()).toBeUndefined()
    receive('req-1', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'hi' },
    })
    await settle()
    expect(alice()?.active).toBe(true)
    expect(alice()?.last_received_at).toBeTruthy()

    // Answering by stream consumes the inbound frame.
    await manager.send({ participant_id: 'wecom:corp:single:alice', content: 'hello' })
    expect(alice()?.active).toBe(false)
    expect(alice()?.last_sent_at).toBeTruthy()

    // A new message makes the chat answerable again until the frame expires.
    receive('req-2', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'again' },
    })
    await settle()
    expect(alice()?.active).toBe(true)
    const realNow = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 11 * 60 * 1000)
    expect(alice()?.active).toBe(false)
    clock.mockRestore()
    // Sending to a chat that was never heard from does not make it a contact.
    await manager.send({ participant_id: 'wecom:corp:single:nobody', content: 'psst' })
    expect(manager.listConnections().map((c) => c.participant_id)).toEqual([
      'wecom:corp:single:alice',
    ])
    await stop()
  })

  it('returns as soon as the text is out and uploads attachments in the background, one failure at a time', async () => {
    const dir = tmpDir('coworker-wecom-outbound-')
    const files = ['one.png', 'two.png', 'three.png'].map((name) => {
      const file = path.join(dir, name)
      writeFileSync(file, Buffer.from(`image-bytes-${name}`))
      return file
    })
    const { start, receive, settle, manager, inbound, controls, frames, markdownNotices, stop } =
      createHarness()
    controls.failUploadInit.add(1)
    await start()
    await settle()
    receive('req-a', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'send three' },
    })
    await settle()
    const uploadsBefore = frames('aibot_upload_media_init').length

    const result = await manager.send({
      participant_id: 'wecom:corp:single:alice',
      content: 'Here you go',
      attachments: files.map((file) => ({ type: 'image', path: file })),
    })
    // The text went out through the inbound stream and the call did not wait for the uploads.
    expect(frames('aibot_respond_msg').at(-1)?.body?.['stream']).toMatchObject({
      content: 'Here you go',
      finish: true,
    })
    expect(frames('aibot_upload_media_init').length - uploadsBefore).toBeLessThan(3)
    expect(result).toContain(
      tr('tool_result.communicate.wecom_sent', { participant: 'wecom:corp:single:alice' }),
    )
    expect(result).toContain(
      trCore('tool_result.communicate.upload_started', {
        participant: 'wecom:corp:single:alice',
        filenames: 'one.png, two.png, three.png',
      }),
    )

    await manager.drainUploads()
    // The failed upload was announced in the chat; the other two were still delivered.
    expect(frames('aibot_upload_media_init')).toHaveLength(3)
    expect(frames('aibot_send_msg').filter((f) => f.body?.['msgtype'] === 'image')).toHaveLength(2)
    expect(markdownNotices()).toEqual([
      trCore('channel.upload.failed_notice', {
        filename: 'one.png',
        error: trCore('channel.upload.failed'),
      }),
    ])
    // The agent learned how each file ended, as upload notices rather than messages.
    const notices = inbound.filter((m) => m.source === CHANNEL_UPLOAD_SOURCE)
    expect(notices.map((m) => m.content)).toEqual([
      trCore('channel.upload.status', {
        label: tr('channel.upload.label_wecom'),
        notice: trCore('channel.upload.failed_notice', {
          filename: 'one.png',
          error: trCore('channel.upload.failed'),
        }),
      }),
      trCore('channel.upload.status', {
        label: tr('channel.upload.label_wecom'),
        notice: trCore('channel.upload.succeeded_notice', { filename: 'two.png' }),
      }),
      trCore('channel.upload.status', {
        label: tr('channel.upload.label_wecom'),
        notice: trCore('channel.upload.succeeded_notice', { filename: 'three.png' }),
      }),
    ])
    await stop()
  })

  it('reports attachments refused up front and fails only when nothing could be sent', async () => {
    const dir = tmpDir('coworker-wecom-rejected-')
    const good = path.join(dir, 'good.txt')
    writeFileSync(good, Buffer.from('plain text file'))
    writeFileSync(path.join(dir, 'tiny.txt'), Buffer.from('abc'))
    const huge = path.join(dir, 'huge.amr')
    writeFileSync(huge, Buffer.alloc(2 * 1024 * 1024 + 1))
    const { start, settle, receive, manager, frames, stop } = createHarness()
    await start()
    await settle()
    receive('req-r', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'x' },
    })
    await settle()
    const attachments = [
      { type: 'file', path: good },
      { type: 'file', path: path.join(dir, 'missing.txt') },
      { type: 'file', path: path.join(dir, 'tiny.txt') },
      { type: 'voice', path: huge },
      { type: 'hologram', path: good },
      'not an object',
    ]
    const partial = await manager.send({
      participant_id: 'wecom:corp:single:alice',
      content: '',
      attachments: attachments as Array<Record<string, unknown>>,
    })
    expect(partial).toContain(
      trCore('tool_result.communicate.upload_started', {
        participant: 'wecom:corp:single:alice',
        filenames: 'good.txt',
      }),
    )
    expect(partial).toContain(
      trCore('tool_result.communicate.upload_rejected', {
        details: [
          `missing.txt (Attachment not found: ${path.join(dir, 'missing.txt')})`,
          `tiny.txt (attachment too small (<5 bytes): tiny.txt)`,
          `huge.amr (Attachment "huge.amr" (2097153 bytes) exceeds WeCom voice limit (2097152 bytes))`,
          `good.txt (unsupported attachment type: "hologram")`,
          `attachment (${trCore('channel.upload.failed')})`,
        ].join('; '),
      }),
    )
    await manager.drainUploads()
    expect(frames('aibot_upload_media_init')).toHaveLength(1)

    // Nothing usable at all: the result is an error naming every rejected file.
    await expect(
      manager.send({
        participant_id: 'wecom:corp:single:alice',
        content: '',
        attachments: [{ type: 'file', path: path.join(dir, 'missing.txt') }],
      }),
    ).rejects.toThrow(
      tr('tool_result.communicate.wecom_failed', {
        error: `missing.txt (Attachment not found: ${path.join(dir, 'missing.txt')})`,
      }),
    )
    // Text that went out is not turned into a failure by a rejected file.
    const withText = await manager.send({
      participant_id: 'wecom:corp:single:alice',
      content: 'see attached',
      attachments: [{ type: 'file', path: path.join(dir, 'missing.txt') }],
    })
    expect(withText).toContain(
      tr('tool_result.communicate.wecom_sent', { participant: 'wecom:corp:single:alice' }),
    )
    await stop()
  })

  it('finishes an attachments-only placeholder reply without the "already replied" note', async () => {
    const dir = tmpDir('coworker-wecom-progress-')
    const image = path.join(dir, 'shot.png')
    writeFileSync(image, Buffer.from('png-image-bytes'))
    const registry = new ChannelRegistry()
    const coordinator = new ChannelProgressCoordinator({
      registry,
      config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
    })
    registry.setProgressCoordinator(coordinator)
    const { manager, receive, settle, frames, controls, stop } = createHarness()
    registry.registerDescriptor(
      { id: 'wecom', displayName: 'WeCom', prefixes: ['wecom:'], requiresKnownParticipant: true },
      manager,
      {
        trustTier: 'builtin',
      },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, { dataDir: dir, workspaceRoot: dir }),
    )
    await registry.startAll(async () => {})
    await settle()

    receive('req-p', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'a screenshot please' },
    })
    await settle()
    await coordinator.flush('wecom:corp:single:alice')
    const open = frames('aibot_respond_msg').find(
      (f) => (f.body?.['stream'] as { finish?: boolean })?.finish === false,
    )
    expect(open).toBeDefined()
    const streamId = (open?.body?.['stream'] as { id: string }).id

    // Only attachments: the placeholder stream is closed with empty content...
    const result = await registry.dispatch({
      participant_id: 'wecom:corp:single:alice',
      message: '',
      attachments: [{ type: 'image', path: image }],
    })
    const closed = frames('aibot_respond_msg').find(
      (f) =>
        (f.body?.['stream'] as { id?: string })?.id === streamId &&
        (f.body?.['stream'] as { finish?: boolean })?.finish === true,
    )
    expect(closed?.body?.['stream']).toEqual({ id: streamId, finish: true, content: '' })
    expect(result).toContain(
      trCore('tool_result.communicate.upload_started', {
        participant: 'wecom:corp:single:alice',
        filenames: 'shot.png',
      }),
    )
    await manager.drainUploads()
    expect(frames('aibot_send_msg').filter((f) => f.body?.['msgtype'] === 'image')).toHaveLength(1)
    expect(coordinator.livePlaceholders()).toHaveLength(0)

    // When even the empty close is refused, the "already replied" note ends the stream.
    receive('req-q', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'again' },
    })
    await settle()
    await coordinator.flush('wecom:corp:single:alice')
    controls.failEmptyFinish = true
    await registry.dispatch({
      participant_id: 'wecom:corp:single:alice',
      message: '',
      attachments: [{ type: 'image', path: image }],
    })
    const lastStream = frames('aibot_respond_msg').at(-1)?.body?.['stream']
    expect(lastStream).toMatchObject({
      finish: true,
      content: trCore('channel.progress.superseded'),
    })
    await manager.drainUploads()

    // Nothing to send at all: the placeholder is released by the same empty finish.
    receive('req-s', {
      chattype: 'single',
      from: { userid: 'alice' },
      msgtype: 'text',
      text: { content: 'third' },
    })
    await settle()
    await coordinator.flush('wecom:corp:single:alice')
    const before = frames('aibot_respond_msg').length
    await expect(
      registry.dispatch({ participant_id: 'wecom:corp:single:alice', message: '' }),
    ).rejects.toThrow(trCore('tool_result.communicate.message_empty'))
    expect(coordinator.livePlaceholders()).toHaveLength(0)
    expect(frames('aibot_respond_msg').slice(before).at(-1)?.body?.['stream']).toMatchObject({
      finish: true,
      content: '',
    })
    coordinator.stop()
    await registry.stopAll()
    await stop()
  })
})
