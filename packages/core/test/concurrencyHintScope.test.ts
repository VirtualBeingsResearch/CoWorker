import { describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  BubbleManager,
  BubbleStore,
  ConcurrencyHintTracker,
  MockLLMProvider,
  type Bubble,
} from '../src/index.js'

function event(participantId: string, conversationId: string | null, source = 'telegram') {
  return { participant_id: participantId, content: 'hi', source, conversation_id: conversationId }
}

/** A tracker whose clock never moves, so only the rules under test decide. */
function tracker(): ConcurrencyHintTracker {
  return new ConcurrencyHintTracker({ threshold: 2, cooldownSeconds: 0, clock: () => 1000 })
}

/**
 * An active bubble bound to a participant, and to one conversation of it when
 * one is given: it has taken that conversation over.
 */
function bind(store: BubbleStore, participantId: string, conversationId = ''): Bubble {
  const bubble = store.create({ goal: `answer ${participantId}`, forkedContext: [], maxCycles: 3 })
  if (typeof bubble === 'string') throw new Error(bubble)
  bubble.participant_id = participantId
  bubble.conversation_id = conversationId
  return bubble
}

describe('what counts as a concurrent conversation', () => {
  it('includes channel progress reminders, as every channel source does', () => {
    for (const source of ['progress_reminder', 'progress_expired']) {
      const hints = tracker()
      expect(hints.observe([event('tg:1', 'c1')]), source).toBeNull()

      expect(hints.observe([event('wx:1', 'c2', source)]), source).toEqual({ count: 2 })
    }
  })

  it('excludes internal producers including attention notices and internal participants', () => {
    const hints = tracker()
    expect(
      hints.observe([
        event('system', null, 'alarm'),
        event('tg:1', 'c1', 'task_reminder'),
        event('tg:2', 'c2', 'tick'),
        event('attention:feedback', null, 'attention_feedback'),
        event('attention:digest', null, 'attention_digest'),
        event('attention:tray', null, 'attention_tray'),
        event('sprite:spr_1', null, 'sprite'),
      ]),
    ).toBeNull()

    // One real IM room plus attention:feedback must NOT look like 2 concurrent conversations.
    expect(
      hints.observe([
        event('room:abc@im_host', null, 'im'),
        event('attention:feedback', null, 'attention_feedback'),
      ]),
    ).toBeNull()
  })
})

describe('conversations an active bubble has taken over', () => {
  it('are not counted', () => {
    const store = new BubbleStore()
    const hints = tracker()
    bind(store, 'tg:1', 'c1')
    // Bound to the participant alone: it takes over every conversation of it.
    bind(store, 'tg:2')

    expect(hints.observe([event('tg:1', 'c1'), event('tg:2', 'c2')], store)).toBeNull()
    expect(hints.observe([event('tg:2', 'c9')], store)).toBeNull()
    // The bubble of tg:1 is bound to c1 only: another conversation still counts.
    expect(hints.observe([event('tg:1', 'c9')], store)).toBeNull()
    expect(hints.observe([event('tg:3', 'c3')], store)).toEqual({ count: 2 })
  })

  it('are counted again once nothing tracks the bubbles', () => {
    const hints = tracker()

    expect(hints.observe([event('tg:1', 'c1')])).toBeNull()
    expect(hints.observe([event('tg:2', 'c2')])).toEqual({ count: 2 })
  })
})

describe('bubbles at capacity', () => {
  it('hold the hint back until there is room for another one', () => {
    const store = new BubbleStore({ maxConcurrent: 1 })
    const hints = tracker()
    const blocker = bind(store, 'other', 'c0')

    expect(hints.observe([event('a', 'ca')], store)).toBeNull()
    // Two conversations, but the hint could only ask for a bubble that cannot start.
    expect(hints.observe([event('b', 'cb')], store)).toBeNull()

    // The bubble finished and gave its slot back.
    store.markDone(blocker)

    // The edge starts over: the next conversation raises it again.
    expect(hints.observe([event('c', 'cc')], store)).toEqual({ count: 3 })
  })

  it('do not constrain the hint when no bubble store is given', () => {
    expect(tracker().observe([event('a', 'ca'), event('b', 'cb')])).toEqual({ count: 2 })
  })
})

describe('the hint the runtime injects', () => {
  async function step(takenOver: number): Promise<string[]> {
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({
      brain,
      memory,
      bubbles: new BubbleManager({ maxConcurrent: 4 }),
      concurrencyHint: { threshold: 2, cooldownSeconds: 0, windowSeconds: 60 },
    })
    const store = runtime.bubbles!.store
    const conversations: Array<[string, string]> = [
      ['u1', 'c1'],
      ['u2', 'c2'],
      ['u3', 'c3'],
    ]
    for (const [participant, conversation] of conversations.slice(0, takenOver)) {
      bind(store, participant, conversation)
    }
    for (const [participant, conversation] of conversations) {
      runtime.enqueue({
        sender_id: participant,
        content: `hello from ${participant}`,
        conversation_id: conversation,
        source: 'telegram',
      })
    }
    await runtime.stepOnce()
    const hints = runtime.shortTerm
      .all()
      .filter((m) => m.source === 'concurrency_hint')
      .map((m) => String(m.content))
    await runtime.close()
    return hints
  }

  it('is injected when two conversations are left to the main loop', async () => {
    const hints = await step(1)

    expect(hints).toHaveLength(1)
  })

  it('is not injected while bubbles have taken over all but one', async () => {
    expect(await step(2)).toEqual([])
  })
})
