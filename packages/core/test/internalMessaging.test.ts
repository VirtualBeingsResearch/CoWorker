import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Brain,
  BubbleMiniLoop,
  BubbleStore,
  createCommunicateTools,
  createMainCommunicateAdapter,
  formatEventText,
  InboxWatcher,
  MockLLMProvider,
  parseBubbleParticipantId,
  parseInternalAddress,
  ToolRegistry,
  tr,
  type AgentRuntime,
  type Bubble,
  type LLMCompleteRequest,
  type SpriteManifest,
  type SpriteMessagingRegistry,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-internal-messaging-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function reply(
  content: string,
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [],
) {
  return {
    content,
    toolCalls,
    stopReason: toolCalls.length > 0 ? ('tool_use' as const) : ('end_turn' as const),
    model: 'm1',
    provider: 'mock',
    usage: { input_tokens: 1, output_tokens: 1 },
    reasoningContent: null,
  }
}

function makeBrain(responder: ConstructorParameters<typeof MockLLMProvider>[2]): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder, { models: ['m1'] }))
  return brain
}

/** A bubble with the inherited `communicate` tool, run on a fresh store. */
async function runBubble(
  options: {
    calls: Array<Record<string, unknown>>
    ownerAddress?: string
    after?: (bubble: Bubble) => void
  },
  root: string,
) {
  let thinks = 0
  const requests: LLMCompleteRequest[] = []
  const brain = makeBrain((request) => {
    if ((request.tools ?? []).length === 0) return reply('SUMMARY')
    requests.push(request)
    thinks += 1
    if (thinks === 1) {
      return reply(
        '',
        options.calls.map((call, index) => ({
          id: `c${index + 1}`,
          name: 'communicate',
          arguments: call,
        })),
      )
    }
    return reply('', [{ id: 'd1', name: 'bubble_done', arguments: { result: 'finished' } }])
  })
  const inbox = new InboxWatcher()
  const store = new BubbleStore()
  const registry = new ToolRegistry()
  registry.registerMany(
    createCommunicateTools(
      createMainCommunicateAdapter({
        fallback: { send: async () => 'fallback', listConnections: () => [] },
        getRegistry: () => null,
        getBubbles: () => store,
      }),
    ),
  )
  const created = store.create({
    goal: 'report home',
    forkedContext: [],
    maxCycles: 3,
    provider: 'mock',
    model: 'm1',
    thinking: false,
  })
  if (typeof created === 'string') throw new Error(created)
  const bubble = created
  bubble.brain = brain.cloneForBubble({ thinking: false })
  await new BubbleMiniLoop({
    bubble,
    brain: bubble.brain,
    toolRegistry: registry,
    systemPrompt: 'SYS',
    bubbleStore: store,
    inboxWatcher: inbox,
    logsDir: root,
    ownerAddress: options.ownerAddress,
  }).run()
  const results = new Map(
    bubble.inner_messages
      .filter((message) => message.role === 'tool')
      .map((message) => [message.tool_call_id!, String(message.content)]),
  )
  return { bubble, inbox, requests, results }
}

const executionError = (error: string): string => tr('tools.framework.execution_error', { error })

describe('internal addresses', () => {
  it('parses main, sprite, and bubble addresses, and a bare bubble id', () => {
    expect(parseInternalAddress('main')).toEqual({ kind: 'main' })
    // The retired local direct-chat address is no longer internal.
    expect(parseInternalAddress(' admin:direct ')).toBeNull()
    expect(parseInternalAddress('sprite:spr_atlas')).toEqual({ kind: 'sprite', id: 'spr_atlas' })
    expect(parseInternalAddress('bubble:bbl_261201010900_2')).toEqual({
      kind: 'bubble',
      id: 'bbl_261201010900_2',
    })
    expect(parseInternalAddress('bbl_261201010900_2')).toEqual({
      kind: 'bubble',
      id: 'bbl_261201010900_2',
    })
    // External participants, control addresses, and malformed ids are not internal.
    expect(parseInternalAddress('wecom:single:alice')).toBeNull()
    expect(parseInternalAddress('openai:control')).toBeNull()
    expect(parseInternalAddress('sprite:not an id')).toBeNull()
    expect(parseBubbleParticipantId('bubble:')).toBeNull()
  })

  it('names the main line as the sender of a message a sprite receives', () => {
    expect(formatEventText({ participant_id: 'main', content: 'hello', source: 'main' })).toBe(
      tr('incoming.message', {
        source: tr('source.main'),
        participant: 'main',
        conversation: '',
        content: 'hello',
      }),
    )
    expect(tr('source.main')).not.toBe(tr('source.sprite'))
  })
})

describe('bubble communicate scoping', () => {
  it('lets an unbound bubble report to the main line and reach sprites through it', async () => {
    const root = tempDir('owner')
    const { bubble, inbox, requests, results } = await runBubble(
      {
        calls: [
          { participant_id: 'main', message: 'halfway there' },
          { participant_id: 'wecom:single:alice', message: 'not allowed' },
          { participant_id: 'sprite:spr_other', message: 'any sprite is reachable' },
        ],
      },
      root,
    )

    expect(bubble.status).toBe('done')
    // The report reaches the owning runtime under the bubble's address, which
    // the recipient copies into communicate to answer.
    const report = inbox.getPending().find((event) => event.content === 'halfway there')
    expect(report).toMatchObject({ participant_id: `bubble:${bubble.id}`, source: 'bubble' })
    expect(results.get('c1')).toBe(tr('bubble.sent_main', { owner: 'main' }))
    const allowed = tr('tool_result.communicate.bubble_allowed', { owner: 'main', participant: '' })
    expect(results.get('c2')).toBe(
      executionError(
        tr('tool_result.communicate.bubble_external_forbidden', {
          participant: 'wecom:single:alice',
          allowed,
        }),
      ),
    )
    // A sprite address dispatches through the inherited communicate tool; in
    // this harness no sprite registry exists, so the lookup itself fails.
    expect(results.get('c3')).toBe(
      executionError(tr('sprite.messaging.not_found', { sprite: 'sprite:spr_other' })),
    )
    // The identity names the address to copy.
    expect(JSON.stringify(requests[0]!.messages)).toContain("communicate(participant_id='main'")
  })

  it('carries bubble provenance when a bubble opens a conversation with a sprite', async () => {
    const sent: Array<Record<string, unknown>> = []
    const manifest = { id: 'spr_a', name: 'Atlas', status: 'active' } as SpriteManifest
    const registry: SpriteMessagingRegistry = {
      list: () => [manifest],
      getManifest: () => manifest,
      getRuntime: () =>
        ({
          enqueue: (event: Record<string, unknown>) => sent.push(event),
        }) as unknown as AgentRuntime,
    }
    const adapter = createMainCommunicateAdapter({
      fallback: { send: async () => 'fallback', listConnections: () => [] },
      getRegistry: () => registry,
    })
    await adapter.send({
      participant_id: 'sprite:spr_a',
      message: 'anyone there?',
      actor: 'bubble:bbl_261204180000',
    })
    expect(sent[0]).toMatchObject({ sender_id: 'bubble:bbl_261204180000', source: 'bubble' })
    await adapter.send({ participant_id: 'sprite:spr_a', message: 'from the main line' })
    expect(sent[1]).toMatchObject({ sender_id: 'main', source: 'main' })
  })

  it("routes a sprite's bubble to the sprite, and keeps it away from the main line", async () => {
    const root = tempDir('sprite-host')
    const { results, requests } = await runBubble(
      {
        ownerAddress: 'sprite:spr_host',
        calls: [
          { participant_id: 'sprite:spr_host', message: 'for my host' },
          { participant_id: 'main', message: 'bypassing the host' },
        ],
      },
      root,
    )

    const allowed = tr('tool_result.communicate.bubble_allowed', {
      owner: 'sprite:spr_host',
      participant: '',
    })
    expect(results.get('c1')).toBe(tr('bubble.sent_main', { owner: 'sprite:spr_host' }))
    expect(results.get('c2')).toBe(
      executionError(
        tr('tool_result.communicate.internal_forbidden', { participant: 'main', allowed }),
      ),
    )
    expect(JSON.stringify(requests[0]!.messages)).toContain(
      "communicate(participant_id='sprite:spr_host'",
    )
  })

  it('refuses a main-line instruction to a bubble that already ended, with the way forward', async () => {
    tempDir('terminal')
    const store = new BubbleStore()
    const finished = store.create({
      goal: 'already finished',
      forkedContext: [],
      maxCycles: 1,
      provider: 'mock',
      model: 'm1',
      thinking: false,
    })
    if (typeof finished === 'string') throw new Error(finished)
    finished.status = 'done'
    const promoted = store.create({
      goal: 'promoted away',
      forkedContext: [],
      maxCycles: 1,
      provider: 'mock',
      model: 'm1',
      thinking: false,
    })
    if (typeof promoted === 'string') throw new Error(promoted)
    promoted.status = 'promoted'
    promoted.promoted_sprite_id = 'spr_atlas'
    const communicate = createMainCommunicateAdapter({
      fallback: { send: async () => 'fallback', listConnections: () => [] },
      getRegistry: () => null,
      getBubbles: () => store,
    })

    await expect(
      communicate.send({ participant_id: `bubble:${finished.id}`, message: 'keep going' }),
    ).rejects.toThrow(
      tr('bubble.messaging.bubble_terminal', {
        target: `bubble:${finished.id}`,
        status: 'done',
        hint: tr('bubble.messaging.hint_resume', { id: finished.id }),
      }),
    )
    await expect(
      communicate.send({ participant_id: promoted.id, message: 'keep going' }),
    ).rejects.toThrow(tr('bubble.messaging.hint_promoted', { sprite: 'sprite:spr_atlas' }))
    await expect(
      communicate.send({ participant_id: 'bubble:bbl_missing', message: 'hello' }),
    ).rejects.toThrow('bubble:bbl_missing')
  })
})
