import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import {
  Brain,
  BubbleMiniLoop,
  BubbleStore,
  InboxWatcher,
  MockLLMProvider,
  ToolRegistry,
  type Bubble,
  type BubbleLifecycleEvent,
  type LLMCompleteRequest,
} from '../src/index.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-bubble-events-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function forkedMessages(): WireMessage[] {
  return [{ role: 'user', content: 'main thread message', source: 'rest' }]
}

function makeBrain(responder: ConstructorParameters<typeof MockLLMProvider>[2]): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder, { models: ['m1'] }))
  return brain
}

function usage(input: number, output: number): Record<string, number> {
  return { input_tokens: input, output_tokens: output }
}

function reply(
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [],
  responseUsage = usage(3, 2),
) {
  return {
    content: '',
    toolCalls,
    stopReason: toolCalls.length > 0 ? ('tool_use' as const) : ('end_turn' as const),
    model: 'm1',
    provider: 'mock',
    usage: responseUsage,
    reasoningContent: null,
  }
}

function createBubble(
  store: BubbleStore,
  options: {
    goal?: string
    parent?: Bubble | null
    mode?: string
    maxCycles?: number
  } = {},
): Bubble {
  const created = store.create({
    goal: options.goal ?? 'lifecycle bubble',
    forkedContext: forkedMessages(),
    maxCycles: options.maxCycles ?? 5,
    provider: 'mock',
    model: 'm1',
    thinking: false,
    mode: options.mode,
    parent: options.parent ?? null,
  })
  if (typeof created === 'string') throw new Error(created)
  return created
}

function runBubble(
  bubble: Bubble,
  store: BubbleStore,
  brain: Brain,
  logsDir: string,
  inbox = new InboxWatcher(),
): Promise<void> {
  bubble.brain = brain.cloneForBubble({ thinking: false })
  return new BubbleMiniLoop({
    bubble,
    brain,
    toolRegistry: new ToolRegistry(),
    systemPrompt: 'SYS',
    bubbleStore: store,
    inboxWatcher: inbox,
    logsDir,
  }).run()
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  if (!condition()) throw new Error('condition was not reached before the timeout')
}

function kindsOf(events: BubbleLifecycleEvent[]): string[] {
  return events.map((event) => event.kind)
}

describe('bubble lifecycle event stream', () => {
  it('emits spawned/activity/checkpoint/waiting/resumed/done in order and isolates listener faults', async () => {
    const root = tempDir('lifecycle')
    const store = new BubbleStore()
    const events: BubbleLifecycleEvent[] = []
    // A broken observer must never change bubble execution or hide later events.
    store.subscribe(() => {
      throw new Error('observer is down')
    })
    let bubble: Bubble | null = null
    store.subscribe((event) => {
      events.push(event)
      if (event.kind === 'waiting') {
        bubble?.enqueueInbox({
          kind: 'bubble_message',
          sender_id: 'main',
          message: 'continue',
        })
      }
    })

    bubble = createBubble(store)
    let turn = 0
    const brain = makeBrain(() => {
      turn += 1
      if (turn === 1) {
        return reply([
          { id: 'cp1', name: 'bubble_done', arguments: { checkpoint: true, result: 'partial' } },
        ])
      }
      if (turn === 2) {
        return reply([
          {
            id: 'wait1',
            name: 'bubble_wait_input',
            arguments: { reason: 'need input', timeout_seconds: 5 },
          },
        ])
      }
      return reply([{ id: 'done1', name: 'bubble_done', arguments: { result: 'finished' } }])
    })

    await runBubble(bubble, store, brain, path.join(root, 'logs'))

    expect(bubble.status).toBe('done')
    expect(bubble.result).toBe('finished')
    const kinds = kindsOf(events)
    expect(kinds[0]).toBe('spawned')
    expect(kinds[1]).toBe('spawned')
    expect(kinds).toContain('activity')
    expect(kinds).toContain('checkpoint')
    expect(kinds).toContain('waiting')
    expect(kinds).toContain('resumed')
    expect(kinds.filter((kind) => kind === 'done')).toHaveLength(1)
    expect(kinds.at(-1)).toBe('done')

    expect(kinds.indexOf('checkpoint')).toBeGreaterThan(kinds.indexOf('activity'))
    expect(kinds.indexOf('waiting')).toBeGreaterThan(kinds.indexOf('checkpoint'))
    expect(kinds.indexOf('resumed')).toBeGreaterThan(kinds.indexOf('waiting'))
    expect(kinds.indexOf('done')).toBeGreaterThan(kinds.indexOf('resumed'))

    const spawned = events[1]!
    expect(spawned.detail).toEqual({ phase: 'started' })
    expect(spawned.scope).toBe('bubbles')
    expect(spawned.bubble).toMatchObject({
      id: bubble.id,
      status: 'running',
      parent_id: null,
      root_id: bubble.id,
      depth: 1,
      cycles_used: 0,
      max_cycles: 5,
      token_usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 },
    })

    const checkpoint = events.find((event) => event.kind === 'checkpoint')!
    expect(checkpoint.detail).toEqual({ checkpoint_count: 1 })
    expect(checkpoint.bubble['activity']).toBe('tool:bubble_done')

    const active = events.find(
      (event) =>
        event.kind === 'activity' &&
        (event.bubble['token_usage'] as { input_tokens?: number }).input_tokens === 3,
    )!
    expect(active.bubble).toMatchObject({
      id: bubble.id,
      cycles_used: 1,
      token_usage: { input_tokens: 3, output_tokens: 2 },
    })
    expect(active.bubble['activity']).toBe('thinking')

    const waiting = events.find((event) => event.kind === 'waiting')!
    expect(waiting.bubble['status']).toBe('waiting')
    expect(waiting.detail).toMatchObject({ reason: 'need input' })

    const resumed = events.find((event) => event.kind === 'resumed')!
    expect(resumed.detail).toEqual({ reason: 'input' })
    expect(resumed.bubble['status']).toBe('running')

    const done = events.find((event) => event.kind === 'done')!
    expect(done.bubble['status']).toBe('done')
    expect(done.bubble['result']).toBe('finished')
  })

  it('publishes parent/root/depth and scope, and does not repeat identical activities', () => {
    const store = new BubbleStore()
    const parent = createBubble(store, { goal: 'parent' })
    const events: BubbleLifecycleEvent[] = []
    store.subscribe((event) => events.push(event))

    const child = createBubble(store, { goal: 'child', parent })
    child.token_usage.input_tokens = 12
    child.setActivity('thinking')
    child.setActivity('thinking')
    child.recordTokenUsage({ input_tokens: 0, output_tokens: 0 })

    const spawned = events.find((event) => event.kind === 'spawned')!
    expect(spawned.bubble).toMatchObject({
      id: child.id,
      parent_id: parent.id,
      root_id: parent.id,
      depth: 2,
      workspace_mode: 'shared',
    })
    expect(events.filter((event) => event.kind === 'activity')).toHaveLength(1)
    expect(events.find((event) => event.kind === 'activity')!.bubble['token_usage']).toMatchObject({
      input_tokens: 12,
    })

    const subconscious = createBubble(store, { goal: 'silent', mode: 'explore' })
    const scoped = events.find(
      (event) => event.kind === 'spawned' && event.bubble['id'] === subconscious.id,
    )!
    expect(scoped.scope).toBe('subconscious')
    expect(scoped.bubble['mode']).toBe('explore')
  })

  it('emits exactly one error terminal event when a run throws', async () => {
    const root = tempDir('error')
    const store = new BubbleStore()
    const events: BubbleLifecycleEvent[] = []
    store.subscribe((event) => events.push(event))
    const bubble = createBubble(store)
    const brain = makeBrain(() => {
      throw new Error('provider exploded')
    })

    await runBubble(bubble, store, brain, path.join(root, 'logs'))

    expect(bubble.status).toBe('error')
    expect(bubble.error).toContain('provider exploded')
    expect(events.filter((event) => event.kind === 'error')).toHaveLength(1)
    expect(kindsOf(events).at(-1)).toBe('error')
    expect(events.at(-1)!.bubble['error']).toContain('provider exploded')
  })

  it('emits exactly one cancelled terminal event and keeps it last', async () => {
    const root = tempDir('cancelled')
    const store = new BubbleStore()
    const events: BubbleLifecycleEvent[] = []
    store.subscribe((event) => events.push(event))
    const bubble = createBubble(store)

    const request = (_req: LLMCompleteRequest) =>
      new Promise<never>((_resolve, reject) => {
        // The in-flight model call is aborted by the bubble's controller.
        _req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    const brain = makeBrain(request)

    const running = runBubble(bubble, store, brain, path.join(root, 'logs'))
    await waitFor(() => bubble.activity === 'thinking')
    expect(store.cancel(bubble.id)).toBe(true)
    await running

    expect(bubble.status).toBe('cancelled')
    expect(events.filter((event) => event.kind === 'cancelled')).toHaveLength(1)
    expect(kindsOf(events).at(-1)).toBe('cancelled')
  })

  it('emits interrupted when a restart recovers a running snapshot', () => {
    const root = tempDir('interrupted')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const original = createBubble(writer)

    const reader = new BubbleStore({ stateDir })
    const events: BubbleLifecycleEvent[] = []
    reader.subscribe((event) => events.push(event))
    const recovered = reader.recoverInterruptedOnStartup()

    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.id).toBe(original.id)
    expect(kindsOf(events)).toEqual(['interrupted'])
    expect(events[0]!.bubble).toMatchObject({
      id: original.id,
      status: 'interrupted',
      root_id: original.id,
      depth: 1,
    })
  })

  it('unsubscribes cleanly and tolerates listeners removed during a broadcast', () => {
    const store = new BubbleStore()
    const bubble = createBubble(store)
    const seen: string[] = []
    const unsubscribe = store.subscribe((event) => {
      seen.push(event.kind)
      unsubscribe()
    })
    store.emitEvent('activity', bubble)
    expect(seen).toEqual(['activity'])
    expect(store.listenerCount).toBe(0)
    unsubscribe()
    expect(store.listenerCount).toBe(0)
  })
})
