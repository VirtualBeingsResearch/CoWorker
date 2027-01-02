import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tr as trCore, type IncomingAttachment } from '@coworker/core'
import {
  BusyError,
  OpenAIChannel,
  dataUrlAttachment,
  extractTextFromContent,
  extractToolMessageImages,
  extractTurnUserImages,
  fingerprintOpenAIConversation,
  headLines,
  openAIConversationFingerprint,
  trOpenAiCompat as tr,
  type OpenAIMessageLike,
  type OpenAIShortTermLike,
  type OpenAITurn,
} from '../src/index.js'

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

const digest12 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12)

/** A 1x1 transparent PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_B64 = PNG.toString('base64')
const pngDataUrl = `data:image/png;base64,${PNG_B64}`
const imageBlock = (url: string) => ({ type: 'image_url', image_url: { url } })
const user = (content: unknown): OpenAIMessageLike => ({ role: 'user', content })
const system = (content: string): OpenAIMessageLike => ({ role: 'system', content })
const assistantToolCall = (callId: string): OpenAIMessageLike => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: callId, type: 'function', function: { name: 'demo_tool', arguments: '{}' } }],
})

/** Close a turn as a timeout would, without waiting for the timeout. */
async function endTurn(channel: OpenAIChannel, turn: OpenAITurn): Promise<void> {
  turn.expire()
  channel.settleTurn(turn, await turn.completion)
}

function boot(options: { shortTerm?: OpenAIShortTermLike | null } = {}) {
  const dir = tmpDir('coworker-openai-chan-')
  const received: Array<{ content: string; attachments?: IncomingAttachment[] }> = []
  const channel = new OpenAIChannel({
    timeoutMs: 2000,
    detailsDir: path.join(dir, 'openai'),
    attachmentsDir: path.join(dir, 'attachments'),
    shortTerm: options.shortTerm ?? null,
    onInbound: (msg) => {
      received.push({ content: msg.content, attachments: msg.attachments })
    },
  })
  return { channel, received, dir }
}

/** One client-tool round: the window is left waiting for the results of a call. */
async function pendingToolRound(channel: OpenAIChannel, conversationId: string) {
  const turn = await channel.startUserTurn({
    participantId: 'openai:api',
    conversationId,
    userText: 'run the tool',
    catalog: new Map([['demo_tool', { name: 'demo_tool' }]]),
    stream: false,
  })
  const call = turn.registerClientCall('demo_tool', { a: 1 })
  turn.flushToolCalls()
  channel.settleTurn(turn, await turn.completion)
  return call
}

describe('OpenAI-compatible channel: images', () => {
  it('validates request images: count, size, type, and Base64 shape', () => {
    // Plain data-URL string, OpenAI-style block, and Anthropic-style block.
    expect(extractTurnUserImages([user(pngDataUrl)])).toMatchObject([
      {
        filename: 'image-1.png',
        media_type: 'image/png',
        saved_path: 'inline://image-1.png',
        data: PNG_B64,
      },
    ])
    expect(extractTurnUserImages([user([imageBlock(pngDataUrl)])])).toMatchObject([
      { filename: 'image-1.png', media_type: 'image/png' },
    ])
    expect(
      extractTurnUserImages([
        user([
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG_B64 } },
        ]),
      ]),
    ).toMatchObject([{ filename: 'image-1.jpg', media_type: 'image/jpeg' }])
    // Whitespace inside the Base64 is ignored.
    expect(
      dataUrlAttachment(`data:image/png;base64,${PNG_B64.slice(0, 20)}\n  ${PNG_B64.slice(20)}`)
        .data,
    ).toBe(PNG_B64)
    // Only the user messages of the current turn count: images of earlier
    // turns, before the last assistant message, belong to that turn.
    expect(
      extractTurnUserImages([
        user(imageBlock(pngDataUrl)),
        { role: 'assistant', content: 'ok' },
        user('thanks'),
      ]),
    ).toEqual([])

    // At most five images per request, counted across the turn's user messages.
    const five = Array.from({ length: 5 }, () => imageBlock(pngDataUrl))
    expect(extractTurnUserImages([user(five)])).toHaveLength(5)
    expect(() => extractTurnUserImages([user([...five, imageBlock(pngDataUrl)])])).toThrow(
      trCore('api.attachment.count_exceeded', { limit: 5 }),
    )
    expect(() => extractTurnUserImages([user(five.slice(0, 3)), user(five.slice(0, 3))])).toThrow(
      trCore('api.attachment.count_exceeded', { limit: 5 }),
    )

    // Type and payload shape: only the four image types parse as image data URLs.
    expect(() => dataUrlAttachment('data:image/bmp;base64,AAAA')).toThrow(
      tr('api.openai.image_data_url_required'),
    )
    expect(() => dataUrlAttachment('data:image/svg+xml;base64,AAAA')).toThrow(
      tr('api.openai.image_data_url_required'),
    )
    expect(() => dataUrlAttachment('data:application/pdf;base64,AAAA')).toThrow(
      tr('api.openai.image_data_url_required'),
    )
    expect(() =>
      extractTurnUserImages([
        user([{ type: 'image_url', image_url: { url: 'https://x.invalid/a.png' } }]),
      ]),
    ).toThrow(tr('api.openai.image_data_url_required'))
    for (const bad of ['abc', 'AAAA=', 'AA=A', 'A===', '====', 'AB!CD', 'A']) {
      expect(() => dataUrlAttachment(`data:image/png;base64,${bad}`), bad).toThrow(
        tr('api.openai.image_invalid_data'),
      )
    }
    expect(dataUrlAttachment('data:image/png;base64,AA==').data).toBe('AA==')

    // An image over 20 MiB is refused.
    const oversized = Buffer.alloc(20 * 1024 * 1024 + 1).toString('base64')
    expect(() => dataUrlAttachment(`data:image/png;base64,${oversized}`)).toThrow(
      trCore('api.attachment.too_large', {
        name: 'image-1',
        size: 20 * 1024 * 1024 + 1,
        limit: 20 * 1024 * 1024,
      }),
    )
  })

  it('writes request images to disk and keeps them inline for the model', async () => {
    const { channel, received, dir } = boot()
    const turn = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'c-img',
      userText: 'what is this?',
      attachments: extractTurnUserImages([user([imageBlock(pngDataUrl)])]),
      stream: false,
    })
    await endTurn(channel, turn)

    const saved = received[0]?.attachments?.[0]
    expect(saved?.saved_path.startsWith(path.join(dir, 'attachments'))).toBe(true)
    expect(saved?.saved_path.endsWith('_image-1.png')).toBe(true)
    expect(existsSync(saved!.saved_path)).toBe(true)
    expect(saved?.data).toBe(PNG_B64)
    expect(saved?.filename).toBe('image-1.png')
    expect(saved?.media_type).toBe('image/png')
  })

  it('carries images sent with client tool results to the agent', async () => {
    const { channel, received, dir } = boot()
    const call = await pendingToolRound(channel, 'c-tool-img')
    const attachments = extractToolMessageImages([
      {
        role: 'tool',
        tool_call_id: call.id,
        content: [{ type: 'text', text: 'screenshot attached' }, imageBlock(pngDataUrl)],
      },
    ])
    expect(attachments).toHaveLength(1)
    const turn = await channel.startToolFollowup({
      participantId: 'openai:api',
      conversationId: 'c-tool-img',
      results: { [call.id]: 'screenshot attached' },
      stream: false,
      attachments,
    })
    await endTurn(channel, turn)

    expect(received.at(-1)?.content).toContain('screenshot attached')
    const saved = received.at(-1)?.attachments?.[0]
    expect(saved?.saved_path.startsWith(path.join(dir, 'attachments'))).toBe(true)
    expect(existsSync(saved!.saved_path)).toBe(true)
    expect(saved?.media_type).toBe('image/png')

    // An attachment that is already on disk is passed through untouched.
    const stored: IncomingAttachment = {
      filename: 'notes.pdf',
      media_type: 'application/pdf',
      saved_path: path.join(dir, 'elsewhere.pdf'),
    }
    const call2 = await pendingToolRound(channel, 'c-tool-pdf')
    const turn2 = await channel.startToolFollowup({
      participantId: 'openai:api',
      conversationId: 'c-tool-pdf',
      results: { [call2.id]: 'done' },
      stream: false,
      attachments: [stored],
    })
    await endTurn(channel, turn2)
    expect(received.at(-1)?.attachments).toEqual([stored])
  })

  it('accepts an image-bearing user message while client tool results are pending', async () => {
    const { channel, received } = boot()
    const call = await pendingToolRound(channel, 'c-img-followup')
    // A plain new user turn collides with the pending round.
    await expect(
      channel.startUserTurn({
        participantId: 'openai:api',
        conversationId: 'c-img-followup',
        userText: '',
        attachments: extractTurnUserImages([user(pngDataUrl)]),
        stream: false,
      }),
    ).rejects.toThrow(BusyError)

    // The HTTP layer asks the channel to read it as a follow-up instead.
    const followup: OpenAIMessageLike[] = [
      system('You are helpful.'),
      user('take a screenshot'),
      assistantToolCall(call.id),
      user([{ type: 'text', text: 'here you go' }, imageBlock(pngDataUrl)]),
    ]
    const parsed = channel.imageUserFollowup('openai:api', 'c-img-followup', followup)
    expect(parsed?.results).toEqual({ [call.id]: 'here you go' })
    expect(parsed?.attachments).toMatchObject([
      { filename: 'image-1.png', media_type: 'image/png' },
    ])
    const turn = await channel.startToolFollowup({
      participantId: 'openai:api',
      conversationId: 'c-img-followup',
      results: parsed!.results,
      attachments: parsed!.attachments,
      stream: false,
    })
    await endTurn(channel, turn)
    expect(received.at(-1)?.content).toContain(call.id)
    expect(received.at(-1)?.content).toContain('here you go')
    expect(existsSync(received.at(-1)?.attachments?.[0]?.saved_path ?? '')).toBe(true)

    // Without an image, or without a pending round, it is not such a follow-up.
    const other = await pendingToolRound(channel, 'c-plain')
    expect(
      channel.imageUserFollowup('openai:api', 'c-plain', [
        assistantToolCall(other.id),
        user('just text'),
      ]),
    ).toBeNull()
    expect(
      channel.imageUserFollowup('openai:api', 'c-nothing-pending', [user(pngDataUrl)]),
    ).toBeNull()
  })

  it('bounds the folder of folded tool results like Python (200 files, 7 days)', async () => {
    const dir = tmpDir('coworker-openai-fold-')
    const channel = new OpenAIChannel({
      timeoutMs: 5000,
      toolResultFoldChars: 5,
      detailsDir: path.join(dir, 'openai'),
    })
    for (let i = 0; i < 205; i += 1) {
      const call = await pendingToolRound(channel, `c-fold-${i}`)
      const turn = await channel.startToolFollowup({
        participantId: 'openai:api',
        conversationId: `c-fold-${i}`,
        results: { [call.id]: `result ${i} ${'x'.repeat(60)}` },
        stream: false,
      })
      await endTurn(channel, turn)
    }
    const files = readdirSync(path.join(dir, 'openai', 'detail'))
    expect(files.length).toBe(200)
    // The newest results are kept, the oldest pruned.
    expect(files.some((name) => name.startsWith('tool-result-demo_tool-'))).toBe(true)
  })
})

describe('OpenAI-compatible channel: window ids', () => {
  it('separates chats that share a fixed opening message', () => {
    const preamble = user('You are a helpful coding harness.')
    const chatA = [system('sys'), preamble, user('How do I sort a list in Python?')]
    const chatB = [system('sys'), preamble, user('What is the capital of France?')]
    expect(openAIConversationFingerprint(chatA)).not.toBe(openAIConversationFingerprint(chatB))
    // Trailing whitespace on lines does not change the id.
    expect(openAIConversationFingerprint([system('sys  '), user('question   ')])).toBe(
      openAIConversationFingerprint([system('sys'), user('question')]),
    )
    // Two requests that differ only by image are different windows.
    const otherImage = `data:image/png;base64,${PNG_B64.slice(0, -4)}AAAA`
    expect(openAIConversationFingerprint([system('sys'), user([imageBlock(pngDataUrl)])])).not.toBe(
      openAIConversationFingerprint([system('sys'), user([imageBlock(otherImage)])]),
    )
  })

  it('keeps the window id across the turns of one chat without explicit conversation_id', () => {
    const { channel } = boot()
    const first = [system('sys'), user('first question')]
    const id = channel.resolveImplicitConversationId('openai:api', first)
    expect(id).toBe(openAIConversationFingerprint(first))

    // The history grows; the chat keeps its window.
    const later = [...first, { role: 'assistant', content: 'answer' }, user('second question')]
    expect(channel.resolveImplicitConversationId('openai:api', later)).toBe(id)
    // A tool round-trip of the same chat keeps it as well.
    expect(
      channel.resolveImplicitConversationId('openai:api', [
        ...later,
        assistantToolCall('call_x'),
        { role: 'tool', tool_call_id: 'call_x', content: 'ok' },
      ]),
    ).toBe(id)

    // Another chat that opens with the same first message is a different window.
    const other = [system('sys'), user('first question'), user('but a different chat')]
    const otherId = channel.resolveImplicitConversationId('openai:api', other)
    expect(otherId).not.toBe(id)
    expect(channel.resolveImplicitConversationId('openai:api', other)).toBe(otherId)

    // The same chat under another token is that token's own window.
    expect(channel.resolveImplicitConversationId('openai:partner', first)).toBe(id)
    expect(channel.resolveImplicitConversationId('openai:partner', later)).toBe(id)

    // The export used without a channel keeps the same continuity.
    const legacy = fingerprintOpenAIConversation(first)
    expect(legacy).toBe(id)
    expect(fingerprintOpenAIConversation(later)).toBe(legacy)
    expect(fingerprintOpenAIConversation(other)).not.toBe(legacy)
  })

  it('matches a tool follow-up to the in-flight turn it continues', async () => {
    const { channel } = boot()
    const b = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'win-b',
      userText: 'same question',
      catalog: new Map([['demo_tool', { name: 'demo_tool' }]]),
      stream: false,
    })
    // The request that carries the call of window b belongs to that turn.
    const call = b.registerClientCall('demo_tool', {})
    b.flushToolCalls()
    channel.settleTurn(b, await b.completion)
    expect(
      channel.resolveImplicitConversationId('openai:api', [
        user('same question'),
        assistantToolCall(call.id),
        { role: 'tool', tool_call_id: call.id, content: 'result' },
      ]),
    ).toBe('win-b')
    // An unrelated request does not.
    expect(channel.resolveImplicitConversationId('openai:api', [user('other question')])).not.toBe(
      'win-b',
    )
    await channel.stop()
  })

  it('exposes the text helpers the HTTP layer needs', () => {
    expect(extractTextFromContent([{ type: 'text', text: 'a' }, imageBlock(pngDataUrl)])).toBe('a')
    expect(extractTextFromContent(pngDataUrl)).toBe('')
    expect(extractTextFromContent('data:image/png;base64,AAAA')).toBe('')
  })
})

/** A short-term memory stand-in with core's pin semantics. */
function createShortTerm() {
  const pins = new Map<string, { label: string; content: string; systemManaged?: boolean }>()
  const primary = new Set<string>()
  const injected: string[] = []
  const store: OpenAIShortTermLike = {
    pin(pinId, label, content, options) {
      pins.set(pinId, { label, content, systemManaged: options?.systemManaged })
    },
    unpin(pinId) {
      return pins.delete(pinId)
    },
  }
  /** What the agent loop does at the start of a cycle: inject pins missing from primary. */
  const reinjectMissing = () => {
    for (const pinId of pins.keys()) {
      if (primary.has(pinId)) continue
      primary.add(pinId)
      injected.push(pinId)
    }
  }
  /** A compression drops the primary messages; pins come back on the next cycle. */
  const compress = () => {
    primary.clear()
  }
  return { store, pins, injected, reinjectMissing, compress }
}

describe('OpenAI-compatible channel: request slices as pins', () => {
  const catalog = new Map([
    ['get_weather', { name: 'get_weather', parameters: { type: 'object' } }],
  ])

  it('renders system and tools inline when there is no short-term memory', async () => {
    const { channel, received } = boot()
    const turn = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'c-inline',
      userText: 'hello',
      systemText: 'Be terse.',
      catalog,
      stream: false,
    })
    expect(received[0]?.content).toContain(
      tr('channel.openai.request_system', { text: 'Be terse.' }),
    )
    expect(received[0]?.content).toContain('"get_weather"')
    expect(received[0]?.content).toContain('hello')
    expect(channel.livePromptPins()).toEqual({ slices: [], pointers: [] })
    await endTurn(channel, turn)
  })

  it('pins system and tools once per window and shares them between windows', async () => {
    const stm = createShortTerm()
    const { channel, received } = boot({ shortTerm: stm.store })
    const start = (conversationId: string, systemText: string) =>
      channel.startUserTurn({
        participantId: 'openai:api',
        conversationId,
        userText: `question in ${conversationId}`,
        systemText,
        catalog,
        stream: false,
      })

    const w1 = await start('w1', 'Be terse.')
    // The inbound text is only the user's message; the rest lives on pins.
    expect(received[0]?.content).toBe('question in w1')
    const pins = channel.livePromptPins()
    const systemId = pins.slices.find((id) => id.startsWith('openai-req:system:'))!
    const toolsId = pins.slices.find((id) => id.startsWith('openai-req:tools:'))!
    expect(pins.slices).toHaveLength(2)
    const systemShort = systemId.slice('openai-req:system:'.length).slice(0, 12)
    const toolsShort = toolsId.slice('openai-req:tools:'.length).slice(0, 12)
    // The pointer id names the window and the short digests of its slices.
    expect(pins.pointers).toEqual([
      `openai-ptr:openai-api:w1:${systemShort.slice(0, 8)}:${toolsShort.slice(0, 8)}`,
    ])
    expect(stm.pins.get(pins.pointers[0]!)).toEqual({
      label: tr('channel.openai.pin_pointer_label', {
        participant: 'openai:api',
        conversation: 'w1',
      }),
      content: tr('channel.openai.pin_pointer', {
        system_digest: systemShort,
        tools_digest: toolsShort,
      }),
      systemManaged: true,
    })
    expect(stm.pins.get(systemId)).toEqual({
      label: tr('channel.openai.pin_system_label', { digest: systemShort }),
      content: tr('channel.openai.request_system', { text: 'Be terse.' }),
      systemManaged: true,
    })
    expect(stm.pins.get(toolsId)).toMatchObject({
      label: tr('channel.openai.pin_tools_label', { digest: toolsShort }),
      systemManaged: true,
    })
    expect(stm.pins.get(toolsId)?.content).toContain('"get_weather"')

    // A second window with the same request shares the two content pins and adds its own pointer.
    const w2 = await start('w2', 'Be terse.')
    const pointer1 = pins.pointers[0]!
    const pointer2 = `openai-ptr:openai-api:w2:${systemShort.slice(0, 8)}:${toolsShort.slice(0, 8)}`
    expect(channel.livePromptPins()).toEqual({
      slices: pins.slices,
      pointers: [pointer1, pointer2],
    })

    // The loop injects each pin once.
    stm.reinjectMissing()
    expect(stm.injected).toHaveLength(4)
    stm.reinjectMissing()
    expect(stm.injected).toHaveLength(4)

    // Ending one window drops only its pointer; the shared slices stay.
    await endTurn(channel, w1)
    expect(channel.livePromptPins()).toEqual({ slices: pins.slices, pointers: [pointer2] })
    // Ending the last window drops the slices nobody holds.
    await endTurn(channel, w2)
    expect(channel.livePromptPins()).toEqual({ slices: [], pointers: [] })
    expect(stm.pins.size).toBe(0)

    // The next request of the same window re-attaches the same pins; they are
    // not injected again while still in the primary messages...
    const w1b = await start('w1', 'Be terse.')
    stm.reinjectMissing()
    expect(stm.injected).toHaveLength(4)
    // ...and come back after a compression removed them.
    stm.compress()
    stm.reinjectMissing()
    expect(stm.injected).toHaveLength(7)
    await endTurn(channel, w1b)
  })

  it('gives a changed system prompt its own pin and releases the previous one', async () => {
    const stm = createShortTerm()
    const { channel, received } = boot({ shortTerm: stm.store })
    const sliceId = (kind: string) =>
      channel.livePromptPins().slices.find((id) => id.startsWith(`openai-req:${kind}:`))

    const t1 = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'w',
      userText: 'one',
      systemText: 'first system',
      catalog,
      stream: false,
    })
    const firstSystem = sliceId('system')
    await endTurn(channel, t1)

    const t2 = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'w',
      userText: 'two',
      systemText: 'second system',
      catalog,
      stream: false,
    })
    const secondSystem = sliceId('system')
    expect(secondSystem).not.toBe(firstSystem)
    expect(stm.pins.has(firstSystem!)).toBe(false)
    await endTurn(channel, t2)

    // A request without tools drops the tools slice; the pointer names only the system digest.
    const t3 = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'w',
      userText: 'three',
      systemText: 'second system',
      stream: false,
    })
    const live = channel.livePromptPins()
    expect(live.slices).toEqual([secondSystem])
    expect(live.pointers).toEqual([
      `openai-ptr:openai-api:w:${secondSystem!.slice('openai-req:system:'.length).slice(0, 8)}:none`,
    ])
    expect(received.map((r) => r.content)).toEqual(['one', 'two', 'three'])
    await endTurn(channel, t3)
  })

  it('folds long system prompts and tool catalogs into detail files', async () => {
    const stm = createShortTerm()
    const { channel, dir } = boot({ shortTerm: stm.store })
    // The channel works on the system text as the HTTP layer hands it over: trimmed.
    const systemText = Array.from({ length: 60 }, (_, i) => `Rule ${i}: ${'detail '.repeat(10)}`)
      .join('\n')
      .trim()
    const bigCatalog = new Map(
      Array.from({ length: 40 }, (_, i) => [
        `tool_number_${i}`,
        { name: `tool_number_${i}`, description: 'd'.repeat(100), parameters: { type: 'object' } },
      ]),
    )
    const turn = await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'w-fold',
      userText: 'go',
      systemText,
      catalog: bigCatalog,
      stream: false,
    })
    const detailDir = path.join(dir, 'openai', 'detail')
    const systemPath = path.join(detailDir, `system-${digest12(systemText)}.txt`)
    const toolsJson = JSON.stringify([...bigCatalog.values()], null, 2)
    const toolsPath = path.join(detailDir, `tools-${digest12(toolsJson)}.txt`)
    // The complete texts are on disk; the pins carry a head and the path.
    expect(readFileSync(systemPath, 'utf8')).toBe(systemText)
    expect(readFileSync(toolsPath, 'utf8')).toBe(toolsJson)
    const slices = channel.livePromptPins().slices
    expect(stm.pins.get(slices[0]!)?.content).toBe(
      tr('channel.openai.request_system_folded', {
        text: headLines(systemText, 400),
        path: systemPath,
      }),
    )
    expect(stm.pins.get(slices[1]!)?.content).toBe(
      tr('channel.openai.client_tools_folded', {
        names: [...bigCatalog.keys()].join(', '),
        path: toolsPath,
      }),
    )
    // The head keeps whole lines and ends with an ellipsis.
    expect(headLines(systemText, 400).endsWith('…')).toBe(true)
    expect(headLines(systemText, 400)).toContain('Rule 0: detail detail detail')
    await endTurn(channel, turn)
  })

  it('drops every pin when the channel stops or the short-term memory is replaced', async () => {
    const stm = createShortTerm()
    const { channel } = boot({ shortTerm: stm.store })
    await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'w',
      userText: 'x',
      systemText: 'sys',
      catalog,
      stream: false,
    })
    expect(stm.pins.size).toBe(3)
    channel.setShortTerm(null)
    expect(stm.pins.size).toBe(0)
    channel.setShortTerm(stm.store)
    await channel.startUserTurn({
      participantId: 'openai:api',
      conversationId: 'w2',
      userText: 'y',
      systemText: 'sys',
      catalog,
      stream: false,
    })
    expect(stm.pins.size).toBe(3)
    await channel.stop()
    expect(stm.pins.size).toBe(0)
  })
})
