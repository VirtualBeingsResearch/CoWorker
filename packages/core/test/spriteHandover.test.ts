import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { withLocale } from '@coworker/i18n'
import { FileMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  BubbleManager,
  BubbleMiniLoop,
  BubbleStore,
  createBubbleMessageRouter,
  createBubbleTools,
  createSpriteInboundRouter,
  createSpriteTools,
  Identity,
  type IncomingEvent,
  InboxWatcher,
  MockLLMProvider,
  ShortTermMemory,
  SpriteError,
  SpriteManager,
  SystemPromptBuilder,
  ToolRegistry,
  tr,
  type LLMCompleteRequest,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-sprite-handover-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

interface Harness {
  root: string
  dataDir: string
  logsDir: string
  manager: SpriteManager
  store: BubbleStore
  mainInbox: InboxWatcher
  /** What the host channel bus was asked to send to external participants. */
  externalCalls: Array<{
    participant_id: string
    conversation_id?: string | null
    message: string
    extra?: Record<string, unknown>
  }>
  /** Every placeholder reword the host was asked for. */
  progressHandlers: Array<[string, string | null]>
  /** Participants with a live "thinking" placeholder. */
  livePlaceholders: Set<string>
  /** Tool registry with the bubble tools, wired like the main line's. */
  registry: ToolRegistry
}

async function harness(): Promise<Harness> {
  const root = tempDir('root')
  const dataDir = path.join(root, 'data')
  const logsDir = path.join(dataDir, 'logs')
  mkdirSync(logsDir, { recursive: true })
  const requests: LLMCompleteRequest[] = []
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(
    new MockLLMProvider('mock', 'm1', (request) => {
      requests.push(request)
      return 'Acknowledged.'
    }),
  )
  const memory = new MemoryEngine({
    store: new FileMemoryStore(path.join(dataDir, 'memory')),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(async () => memory.close())

  const mainInbox = new InboxWatcher()
  const externalCalls: Harness['externalCalls'] = []
  const progressHandlers: Harness['progressHandlers'] = []
  const livePlaceholders = new Set<string>()
  const store = new BubbleStore({ logsDir, workspaceRoot: root })
  const manager = new SpriteManager({
    dataDir,
    brain,
    memory,
    workspaceRoot: root,
    hostName: 'Aster',
    locale: 'en',
    maxActiveSprites: 10,
    startLoops: false,
    bubbleStore: store,
    // Bare runtimes resolve transparency through the descriptors; this test
    // simulates the wecom descriptor's `defaultHandoffTransparency` flag.
    channelMeta: {
      resolveSourceLabel: () => null,
      inferChannelFromParticipant: (participantId) =>
        participantId.startsWith('wecom:') ? 'wecom' : null,
      isControlParticipant: (participantId) => participantId.endsWith(':control'),
      hasDefaultHandoffTransparency: (participantId) => participantId.startsWith('wecom:'),
      listDescriptors: () => [],
    },
    messaging: {
      mainInbox,
      external: {
        send: async (request) => {
          externalCalls.push(request)
          return 'sent'
        },
        supportsMessageExtra: () => true,
      },
      setProgressHandler: async (participantId, text) => {
        progressHandlers.push([participantId, text])
        return livePlaceholders.has(participantId)
      },
    },
  })
  cleanups.push(async () => manager.stopAll())
  // The main line's inbox: the sprite router sits ahead of the bubble router.
  mainInbox.addInterceptor(createSpriteInboundRouter(() => manager))
  mainInbox.addInterceptor(createBubbleMessageRouter(store))

  const registry = new ToolRegistry()
  for (const tool of createBubbleTools({
    store,
    shortTerm: new ShortTermMemory(':memory:'),
    parentBrain: brain,
    fullRegistry: registry,
    systemPromptBuilder: new SystemPromptBuilder({
      identity: new Identity(path.join(root, 'identity')),
    }),
    inbox: mainInbox,
    logsDir,
    workspaceRoot: root,
    findParticipantOwner: (participantId, conversationId) => {
      const owner = manager.findConversationOwner(participantId, conversationId)
      return owner ? `sprite:${owner.id}` : null
    },
  })) {
    registry.register(tool)
  }
  return {
    root,
    dataDir,
    logsDir,
    manager,
    store,
    mainInbox,
    externalCalls,
    progressHandlers,
    livePlaceholders,
    registry,
  }
}

const ALICE = 'wecom:single:alice'
const REEF = 'reef-1'

function inbound(overrides: Partial<IncomingEvent> = {}): IncomingEvent {
  return {
    participant_id: ALICE,
    conversation_id: REEF,
    content: 'how is the reef?',
    source: 'wecom',
    ...overrides,
  }
}

/** What reached the sprite's own inbox, as "[source] content"; reading drains it. */
function spriteInbox(manager: SpriteManager, id: string): string[] {
  return (manager.get(id)?.runtime.inboxWatcher.getPending() ?? []).map(
    (event) => `[${event.source}] ${event.content}`,
  )
}

/** The operation is refused with the named reason, for an API client to localize. */
async function refusal(promise: Promise<unknown>, code: string, message: string): Promise<void> {
  const err = await promise.then(
    () => null,
    (error: unknown) => error,
  )
  expect(err).toBeInstanceOf(SpriteError)
  expect(err).toMatchObject({ code, message })
}

describe('handing a conversation to a sprite', () => {
  it('routes the conversation to the sprite, by conversation first, and leaves the rest to the main line', async () => {
    const h = await harness()
    const sprite = h.manager.create({
      name: 'Reef Watcher',
      role: 'Answers reef questions',
    }).manifest
    await h.manager.transferParticipant(
      sprite.id,
      { participant_id: ALICE, conversation_id: REEF },
      { announce: false },
    )
    // The sprite's prompt names the conversation it took over.
    expect(h.manager.get(sprite.id)!.runtime.systemPromptBuilder!.build()).toContain(
      withLocale('en', () => tr('sprite.prompt.bound', { conversations: `${ALICE} / ${REEF}` })),
    )

    // Reading the main line's inbox drains it, so sizes are checked along
    // the way and the whole backlog is read once at the end.
    h.mainInbox.push(inbound())
    expect(h.mainInbox.size).toBe(0)
    // The message keeps its channel source, so the sprite reads the same
    // "[from WeCom][wecom:single:alice]" header the main line would.
    expect(spriteInbox(h.manager, sprite.id)).toEqual(['[wecom] how is the reef?'])

    // Another conversation of the same participant is not handed over.
    h.mainInbox.push(inbound({ conversation_id: 'other' }))
    expect(h.mainInbox.size).toBe(1)

    // Internal events never carry a participant's message, whatever their ids.
    h.mainInbox.push(inbound({ source: 'task_reminder' }))
    expect(h.mainInbox.size).toBe(2)

    // The whole participant: now every conversation of Alice reaches the sprite.
    await h.manager.transferParticipant(sprite.id, { participant_id: ALICE }, { announce: false })
    h.mainInbox.push(inbound({ conversation_id: 'other' }))
    expect(h.mainInbox.size).toBe(2)
    expect(spriteInbox(h.manager, sprite.id)).toEqual(['[wecom] how is the reef?'])
    expect(h.manager.getManifest(sprite.id)!.bound_participants).toEqual([
      expect.objectContaining({ participant_id: ALICE, conversation_id: null }),
    ])

    // Taken back: the main line answers again.
    await h.manager.releaseParticipant(sprite.id, { participant_id: ALICE }, { announce: false })
    h.mainInbox.push(inbound())
    expect(h.mainInbox.size).toBe(3)
    expect(
      h.mainInbox.getPending().map((event) => `${event.source} ${event.conversation_id}`),
    ).toEqual(['wecom other', 'task_reminder reef-1', 'wecom reef-1'])
    expect(h.manager.findConversationOwner(ALICE, REEF)).toBeNull()
  })

  it('refuses what is not a conversation to hand over, and what someone else already owns', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Reef Watcher' }).manifest
    for (const address of ['openai:control', 'main', 'sprite:spr_x', 'bubble:bbl_x']) {
      await refusal(
        h.manager.transferParticipant(sprite.id, { participant_id: address }, { announce: false }),
        'sprite.transfer_forbidden_address',
        tr('sprite.transfer_forbidden_address', { participant: address }),
      )
    }
    await refusal(
      h.manager.transferParticipant(sprite.id, { participant_id: '  ' }, { announce: false }),
      'sprite.transfer_participant_required',
      tr('sprite.transfer_participant_required'),
    )

    // A bubble still handling the conversation keeps it.
    const bubble = h.store.create({
      goal: 'answer alice',
      forkedContext: [],
      maxCycles: 3,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof bubble === 'string') throw new Error(bubble)
    bubble.participant_id = ALICE
    bubble.conversation_id = REEF
    await refusal(
      h.manager.transferParticipant(sprite.id, { participant_id: ALICE, conversation_id: REEF }),
      'sprite.transfer_bubble_owns',
      tr('sprite.transfer_bubble_owns', { participant: ALICE, bubble: bubble.id }),
    )
    h.store.cancel(bubble.id)

    await h.manager.transferParticipant(
      sprite.id,
      { participant_id: ALICE, conversation_id: REEF },
      { announce: false },
    )
    // A second sprite cannot take the same conversation, whichever way it is asked for.
    const other = h.manager.create({ name: 'Lantern Keeper' }).manifest
    for (const ref of [
      { participant_id: ALICE, conversation_id: REEF },
      { participant_id: ALICE },
    ]) {
      await refusal(
        h.manager.transferParticipant(other.id, ref, { announce: false }),
        'sprite.transfer_other_sprite',
        tr('sprite.transfer_other_sprite', {
          participant: ALICE,
          sprite: `sprite:${sprite.id}`,
          name: 'Reef Watcher',
        }),
      )
    }
    // A different participant is fine, and the same request twice changes nothing.
    await h.manager.transferParticipant(
      other.id,
      { participant_id: 'tg:default:7', conversation_id: 'topic' },
      { announce: false },
    )
    const before = h.manager.getManifest(other.id)!.bound_participants
    await h.manager.transferParticipant(
      other.id,
      { participant_id: 'tg:default:7', conversation_id: 'topic' },
      { announce: false },
    )
    expect(h.manager.getManifest(other.id)!.bound_participants).toEqual(before)

    // An archived sprite cannot take anything over.
    await h.manager.archive(other.id)
    await expect(
      h.manager.transferParticipant(
        other.id,
        { participant_id: 'tg:default:8' },
        { announce: false },
      ),
    ).rejects.toThrow(tr('sprite.transfer_archived', { sprite: `sprite:${other.id}` }))
  })

  it('tells the participant who answers now: in the thinking placeholder when one is live', async () => {
    const h = await harness()
    const sprite = h.manager.create({
      name: 'Reef Watcher',
      role: 'Answers reef questions',
    }).manifest
    h.livePlaceholders.add(ALICE)

    await h.manager.transferParticipant(sprite.id, { participant_id: ALICE, conversation_id: REEF })
    // The placeholder is reworded in place; nothing else is sent.
    expect(h.progressHandlers).toEqual([
      [ALICE, tr('sprite.handoff.progress_thinking', { name: 'Reef Watcher' })],
    ])
    expect(h.externalCalls).toEqual([])

    // Without a live placeholder, a participant covered by the handoff rules
    // gets a notice naming the sprite; anyone else is told nothing.
    h.livePlaceholders.clear()
    await h.manager.transferParticipant(sprite.id, {
      participant_id: 'wecom:single:bob',
      conversation_id: 'bob-1',
    })
    expect(h.externalCalls).toEqual([
      {
        participant_id: 'wecom:single:bob',
        conversation_id: 'bob-1',
        message: tr('sprite.handoff.start', { host: 'Aster', name: 'Reef Watcher' }),
        extra: {
          sprite: {
            id: sprite.id,
            name: 'Reef Watcher',
            role: 'Answers reef questions',
            kind: 'handoff',
            phase: 'start',
          },
        },
        actor: 'main',
        actor_name: 'Aster',
      },
    ])
    await h.manager.transferParticipant(
      sprite.id,
      { participant_id: 'discord:single:carol' },
      { announce: true },
    )
    expect(h.externalCalls).toHaveLength(1)

    // Taking it back returns the ordinary placeholder and says the sprite is done.
    await h.manager.releaseParticipant(sprite.id, { participant_id: 'wecom:single:bob' })
    expect(h.progressHandlers.at(-1)).toEqual(['wecom:single:bob', null])
    expect(h.externalCalls.at(-1)).toMatchObject({
      participant_id: 'wecom:single:bob',
      conversation_id: 'bob-1',
      message: tr('sprite.handoff.end', { host: 'Aster', name: 'Reef Watcher' }),
      extra: { sprite: { kind: 'handoff', phase: 'end' } },
    })

    // Archiving gives every conversation the sprite still held back to the
    // main line: Bob, whose start and end notices went out before, and Alice,
    // whose placeholder was reworded at the start. Carol was never told
    // anything, so nothing is told on the way out either.
    const archived = await h.manager.archive(sprite.id)
    expect(archived.bound_participants).toEqual([])
    expect(
      h.externalCalls.map((call) => [
        call.participant_id,
        call.conversation_id,
        call.extra?.sprite && typeof call.extra.sprite === 'object'
          ? (call.extra.sprite as { phase: string }).phase
          : '',
      ]),
    ).toEqual([
      ['wecom:single:bob', 'bob-1', 'start'],
      ['wecom:single:bob', 'bob-1', 'end'],
      [ALICE, REEF, 'end'],
    ])
    expect(h.externalCalls.at(-1)?.message).toBe(
      tr('sprite.handoff.end', { host: 'Aster', name: 'Reef Watcher' }),
    )
    expect(h.manager.findConversationOwner('discord:single:carol')).toBeNull()
  })

  it('wakes the sprite with the handover note and lets it answer the participant', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Reef Watcher' }).manifest
    const handle = h.manager.get(sprite.id)!
    const communicate = handle.runtime.tools.get('communicate')!
    // Before the handover the participant is out of reach.
    await expect(
      communicate.execute({ participant_id: ALICE, message: 'not yet' }, {}),
    ).rejects.toThrow()

    await h.manager.transferParticipant(sprite.id, { participant_id: ALICE }, { announce: false })
    expect(h.manager.get(sprite.id)!.runtime.inboxWatcher.getPending()).toEqual([])
    await h.manager.transferParticipant(
      sprite.id,
      { participant_id: ALICE, conversation_id: REEF },
      { handoverNote: 'Alice asks whether the bleaching spread.' },
    )
    expect(spriteInbox(h.manager, sprite.id)).toEqual([
      `[main] ${tr('sprite.handoff.note', {
        host: 'Aster',
        participant: ALICE,
        note: 'Alice asks whether the bleaching spread.',
      })}`,
    ])

    // The conversation is the sprite's now: it answers without an allow-list entry,
    // still under its own signature.
    const delivered = await communicate.execute(
      { participant_id: ALICE, conversation_id: REEF, message: 'It did not.' },
      {},
    )
    expect(String(delivered)).not.toMatch(/not authorized/)
    const signature = tr('sprite.messaging.signature', { name: 'Reef Watcher' })
    expect(h.externalCalls.at(-1)).toMatchObject({
      participant_id: ALICE,
      conversation_id: REEF,
      message: `${signature}It did not.`,
    })
    // Host control channels stay closed, and other participants stay closed.
    await expect(
      communicate.execute({ participant_id: 'openai:control', message: 'x' }, {}),
    ).rejects.toThrow()
    await expect(
      communicate.execute({ participant_id: 'wecom:single:bob', message: 'x' }, {}),
    ).rejects.toThrow()
  })

  it('hands the conversation over for real when a bubble is promoted with it', async () => {
    const h = await harness()
    const bubble = h.store.create({
      goal: 'answer alice about the reef',
      forkedContext: [],
      maxCycles: 3,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof bubble === 'string') throw new Error(bubble)
    bubble.participant_id = ALICE
    bubble.conversation_id = REEF
    bubble.handoff_transparency = true
    // The participant was told the bubble took over and is waiting for an answer.
    bubble.handoff_notice_active = true
    // A bubble identity of its own, as every running bubble carries.
    bubble.inner_messages = [
      { role: 'system', content: '[BUBBLE MODE]\nmax 3 cycles', pin_id: 'bubble_identity' },
      { role: 'assistant', content: 'checked the sensors' },
    ]
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (request) => {
        if ((request.tools ?? []).length === 0)
          return {
            content: 'summary',
            toolCalls: [],
            stopReason: 'end_turn' as const,
            model: 'm1',
            provider: 'mock',
            usage: {},
            reasoningContent: null,
          }
        return new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        })
      }),
    )
    bubble.brain = brain.cloneForBubble({ thinking: false })
    const registry = h.registry
    const running = new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: h.store,
      inboxWatcher: h.mainInbox,
      logsDir: h.logsDir,
      workspaceRoot: h.root,
    }).run()
    await new Promise((resolve) => setTimeout(resolve, 20))
    // A message that arrives while the bubble is busy waits in its inbox.
    bubble.enqueueInbox({ kind: 'inbound_event', event: inbound({ content: 'and the fish?' }) })

    const tool = createSpriteTools({ manager: h.manager, bubbles: h.store })[0]!
    const message = await tool.execute(
      {
        action: 'promote',
        bubble_id: bubble.id,
        name: 'Reef Watcher',
        role: 'Answers reef questions',
        transfer_participant: true,
      },
      {},
    )
    await running
    expect(String(message)).toContain('Reef Watcher')
    expect(bubble.status).toBe('promoted')
    expect(bubble.participant_transferred).toBe(true)

    const promoted = h.manager
      .list()
      .find((manifest) => manifest.promoted_from_bubble_id === bubble.id)!
    expect(promoted.bound_participants).toEqual([
      expect.objectContaining({ participant_id: ALICE, conversation_id: REEF }),
    ])
    expect(promoted.authorized_participants).toEqual([ALICE])
    // The participant is told who answers now, not that the bubble's work ended.
    expect(h.externalCalls.map((call) => call.message)).toEqual([
      tr('sprite.handoff.start', { host: 'Aster', name: 'Reef Watcher' }),
    ])
    // The message the bubble never got to is the sprite's now, not the main line's.
    expect(h.mainInbox.getPending()).toEqual([])
    expect(spriteInbox(h.manager, promoted.id)).toEqual(['[wecom] and the fish?'])
    // The sprite starts from the bubble's work, without the bubble's identity.
    const seeded = h.manager
      .get(promoted.id)!
      .runtime.shortTerm.all()
      .map((item) => (typeof item.content === 'string' ? item.content : ''))
      .join('\n')
    expect(seeded).toContain('checked the sensors')
    expect(seeded).not.toContain('[BUBBLE MODE]')
    // From here on the conversation reaches the sprite directly.
    h.mainInbox.push(inbound())
    expect(spriteInbox(h.manager, promoted.id)).toEqual(['[wecom] how is the reef?'])
  })

  it('refuses to bind a bubble to a conversation a sprite owns', async () => {
    const h = await harness()
    const sprite = h.manager.create({ name: 'Reef Watcher' }).manifest
    await h.manager.transferParticipant(
      sprite.id,
      { participant_id: ALICE, conversation_id: REEF },
      { announce: false },
    )
    const spawn = h.registry.get('bubble_spawn')!
    await expect(
      spawn.execute({ goal: 'answer alice', participant_id: ALICE, conversation_id: REEF }, {}),
    ).rejects.toThrow(
      tr('tool_result.bubble.participant_owned_by_sprite', {
        participant: ALICE,
        sprite: `sprite:${sprite.id}`,
      }),
    )
    // Another conversation of the same participant is still free.
    const allowed = await spawn.execute(
      { goal: 'unrelated', participant_id: ALICE, conversation_id: 'other' },
      {},
    )
    expect(String(allowed)).toContain(ALICE)
    await h.store.cancel(h.store.listActive()[0]!.id)
  })
})

describe('conversation handover through the sprite tool', () => {
  it('transfers and releases with the sprite named, and lists what archive gave back', async () => {
    const h = await harness()
    const tool = createSpriteTools({ manager: h.manager, bubbles: h.store })[0]!
    const sprite = h.manager.create({ name: 'Reef Watcher', id: 'spr_reef' }).manifest
    await h.manager.transferParticipant(
      sprite.id,
      { participant_id: 'discord:single:carol', conversation_id: 'c-1' },
      { announce: false },
    )
    await h.manager.transferParticipant(
      sprite.id,
      { participant_id: 'discord:single:dan' },
      { announce: false },
    )

    const released = await tool.execute({ action: 'archive', sprite_id: sprite.id }, {})
    expect(String(released)).toBe(
      `${tr('tool_result.sprite.archive_success', { name: 'Reef Watcher', sprite: 'sprite:spr_reef' })}\n${tr('tool_result.sprite.archive_released', { participants: 'discord:single:carol / c-1, discord:single:dan' })}`,
    )
    expect(h.manager.getManifest(sprite.id)!.bound_participants).toEqual([])
  })

  it('names the conversation in the transfer and release results', async () => {
    const h = await harness()
    const tool = createSpriteTools({ manager: h.manager, bubbles: h.store })[0]!
    const sprite = h.manager.create({ name: 'Reef Watcher' }).manifest
    h.livePlaceholders.add(ALICE)
    const transferred = await tool.execute(
      { action: 'transfer', sprite_id: sprite.id, participant_id: ALICE, conversation_id: REEF },
      {},
    )
    expect(String(transferred)).toBe(
      tr('tool_result.sprite.transfer_success', {
        name: 'Reef Watcher',
        sprite: `sprite:${sprite.id}`,
        conversation: `${ALICE} / ${REEF}`,
      }),
    )
    expect(h.progressHandlers).toHaveLength(1)
    const released = await tool.execute(
      { action: 'release', sprite_id: sprite.id, participant_id: ALICE },
      {},
    )
    expect(String(released)).toBe(
      tr('tool_result.sprite.release_success', {
        name: 'Reef Watcher',
        sprite: `sprite:${sprite.id}`,
        conversation: ALICE,
      }),
    )
    await expect(tool.execute({ action: 'transfer', sprite_id: sprite.id }, {})).rejects.toThrow(
      tr('tool_result.sprite.participant_required'),
    )
  })
})

describe('the main line runtime routes handed-over conversations', () => {
  it('claims the message before any bubble or the main line sees it', async () => {
    const root = tempDir('runtime')
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const memory = new MemoryEngine({
      store: new FileMemoryStore(path.join(root, 'memory')),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(async () => memory.close())
    const bubbles = new BubbleManager({ logsDir: path.join(root, 'logs'), workspaceRoot: root })
    const runtime = new AgentRuntime({
      brain,
      memory,
      autoRecallEnabled: false,
      bubbles,
      passiveMode: true,
    })
    cleanups.push(() => runtime.close())
    const manager = new SpriteManager({
      dataDir: root,
      brain,
      memory,
      workspaceRoot: root,
      hostName: 'Aster',
      startLoops: false,
      // Simulates the wecom descriptor's `defaultHandoffTransparency` flag.
      channelMeta: {
        resolveSourceLabel: () => null,
        inferChannelFromParticipant: (participantId) =>
          participantId.startsWith('wecom:') ? 'wecom' : null,
        isControlParticipant: (participantId) => participantId.endsWith(':control'),
        hasDefaultHandoffTransparency: (participantId) => participantId.startsWith('wecom:'),
        listDescriptors: () => [],
      },
    })
    cleanups.push(async () => manager.stopAll())
    runtime.setSpriteInboundRouter(createSpriteInboundRouter(() => manager))
    const sprite = manager.create({ name: 'Reef Watcher' }).manifest
    await manager.transferParticipant(sprite.id, { participant_id: ALICE }, { announce: false })

    runtime.enqueue({ sender_id: ALICE, content: 'hello', source: 'wecom', conversation_id: null })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runtime.inboxWatcher.getPending()).toEqual([])
    expect(spriteInbox(manager, sprite.id)).toEqual(['[wecom] hello'])
    // With the router removed the main line answers again.
    runtime.setSpriteInboundRouter(null)
    runtime.enqueue({ sender_id: ALICE, content: 'again', source: 'wecom', conversation_id: null })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runtime.inboxWatcher.getPending().map((event) => event.content)).toEqual(['again'])
  })
})
