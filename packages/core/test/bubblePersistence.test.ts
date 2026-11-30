import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import { withLocale } from '@coworker/i18n'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  BUBBLE_SNAPSHOT_VERSION,
  Brain,
  BubbleManager,
  BubbleMiniLoop,
  BubbleStore,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  ShortTermMemory,
  SystemPromptBuilder,
  ToolRegistry,
  createBubbleTools,
  emptyBubbleTokenUsage,
  tr,
  type LLMCompleteRequest,
  type MemoryTreeNode,
  type Tool,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  vi.restoreAllMocks()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-bubble-persistence-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function usage(input: number, output: number): Record<string, number> {
  return { input_tokens: input, output_tokens: output }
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
    usage: usage(1, 1),
    reasoningContent: null,
  }
}

function done(result: string) {
  return reply('', [
    {
      id: `done_${Math.random().toString(16).slice(2)}`,
      name: 'bubble_done',
      arguments: { result },
    },
  ])
}

function toolResponse(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  responseUsage = usage(1, 1),
) {
  return {
    ...reply('', [{ id, name, arguments: args }]),
    usage: responseUsage,
  }
}

function probeTool(result: string): Tool {
  return {
    definition: {
      name: 'probe',
      description: 'Returns a fixed probe result.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      return result
    },
  }
}

function makeBrain(
  responder: ConstructorParameters<typeof MockLLMProvider>[2],
  models: string[] = ['m1'],
): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder, { models }))
  return brain
}

async function makeMemory(): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new SqliteMemoryStore(':memory:'),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  return memory
}

function makeRuntime(
  bubbles: BubbleManager,
  options: { passiveMode?: boolean; setupMode?: boolean } = {},
): Promise<AgentRuntime> {
  return makeMemory().then((memory) => {
    const brain = makeBrain(() => reply('ok'))
    const runtime = new AgentRuntime({
      brain,
      memory,
      autoRecallEnabled: false,
      bubbles,
      passiveMode: options.passiveMode,
      setupMode: options.setupMode,
    })
    cleanups.push(() => runtime.close())
    return runtime
  })
}

function snapshotPath(stateDir: string, bubbleId: string): string {
  return path.join(stateDir, `${bubbleId}.state.json`)
}

function readSnapshot(stateDir: string, bubbleId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(snapshotPath(stateDir, bubbleId), 'utf8')) as Record<
    string,
    unknown
  >
}

function snapshotFiles(stateDir: string): string[] {
  if (!existsSync(stateDir)) return []
  return readdirSync(stateDir).filter((name) => name.endsWith('.state.json'))
}

function forkedMessages(count: number): WireMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    role: 'user' as const,
    content: `main thread message ${index}`,
    source: 'rest',
    timestamp: new Date().toISOString(),
  }))
}

function toolCallMessage(id: string, name: string, returned: boolean): WireMessage[] {
  const messages: WireMessage[] = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify({}) },
        },
      ],
    },
  ]
  if (returned) {
    messages.push({ role: 'tool', content: `${name} result`, tool_call_id: id })
  }
  return messages
}

function bubbleTools(
  store: BubbleStore,
  parentBrain: Brain,
  inbox: InboxWatcher,
  root: string,
  shortTerm = new ShortTermMemory(':memory:'),
) {
  const registry = new ToolRegistry()
  registry.register(probeTool('probe result'))
  const builder = new SystemPromptBuilder({ identity: new Identity(root) })
  registry.registerMany(
    createBubbleTools({
      store,
      shortTerm,
      parentBrain,
      fullRegistry: registry,
      systemPromptBuilder: builder,
      inbox,
      logsDir: root,
      workspaceRoot: root,
    }),
  )
  return { registry, shortTerm, builder }
}

describe('bubble snapshot persistence and restart recovery', () => {
  it('writes a versioned snapshot at creation, after every cycle, and at the terminal state', async () => {
    const root = tempDir('cycle')
    const stateDir = path.join(root, 'logs', 'bubbles', 'state')
    const store = new BubbleStore({ stateDir })
    const created = store.create({
      goal: 'persist every cycle',
      forkedContext: forkedMessages(1),
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
      thinking: false,
    })
    if (typeof created === 'string') throw new Error(created)
    const bubble = created

    // Creation is persisted before the first model call and records the
    // thinking configuration that a restart needs to rebuild the brain.
    const initial = readSnapshot(stateDir, bubble.id)
    expect(initial).toMatchObject({
      version: BUBBLE_SNAPSHOT_VERSION,
      id: bubble.id,
      goal: 'persist every cycle',
      provider: 'mock',
      model: 'm1',
      thinking: false,
      status: 'running',
      cycles_used: 0,
      max_cycles: 2,
      initial_max_cycles: 2,
      token_usage: emptyBubbleTokenUsage(),
      stm_compressed: false,
      compressed_context: null,
    })
    for (const key of [
      'mode',
      'fresh_start',
      'participant_id',
      'conversation_id',
      'handoff_transparency',
      'palaces',
      'palace_tags',
      'created_at',
      'finished_at',
      'partial_results',
      'checkpoint_count',
      'resume_count',
      'last_resumed_at',
      'result',
      'error',
      'activity',
      'last_activity',
      'forked_context',
      'forked_tree',
      'inner_messages',
      'pinned_items',
    ]) {
      expect(initial).toHaveProperty(key)
    }

    let sawRunningSnapshot = false
    const brain = makeBrain((request: LLMCompleteRequest) => {
      if ((request.tools ?? []).length === 0) return reply('summary')
      const persisted = readSnapshot(stateDir, bubble.id)
      if (persisted['status'] === 'running' && persisted['cycles_used'] === 1) {
        // The first cycle has ended and its snapshot is already on disk before
        // the second request starts.
        sawRunningSnapshot = true
        expect(persisted['inner_messages']).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ role: 'assistant' }),
            expect.objectContaining({ role: 'tool', content: 'probe result' }),
          ]),
        )
        return done('persisted and continued')
      }
      return toolResponse('c1', 'probe')
    })
    bubble.brain = brain.cloneForBubble({ thinking: false })

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: (() => {
        const registry = new ToolRegistry()
        registry.register(probeTool('probe result'))
        return registry
      })(),
      systemPrompt: 'SYS',
      bubbleStore: store,
      inboxWatcher: new InboxWatcher(),
      logsDir: path.join(root, 'logs'),
    }).run()

    expect(sawRunningSnapshot).toBe(true)
    expect(bubble.status).toBe('done')
    const final = readSnapshot(stateDir, bubble.id)
    expect(final).toMatchObject({
      version: BUBBLE_SNAPSHOT_VERSION,
      id: bubble.id,
      status: 'done',
      cycles_used: 2,
      result: 'persisted and continued',
      stm_compressed: false,
    })
    expect(final['finished_at']).toEqual(expect.any(String))
    expect(readdirSync(stateDir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('hydrates a bubble older than the in-memory history cap and resumes it', async () => {
    const root = tempDir('history')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const ids: string[] = []
    for (let i = 0; i < 25; i += 1) {
      const created = writer.create({
        goal: `history bubble ${i}`,
        forkedContext: forkedMessages(1),
        maxCycles: 2,
        provider: 'mock',
        model: 'm1',
      })
      if (typeof created === 'string') throw new Error(created)
      created.cycles_used = 1
      created.status = 'done'
      created.result = `result ${i}`
      created.finished_at = new Date(Date.UTC(2024, 0, 1, 0, 0, i))
      writer.markDone(created)
      ids.push(created.id)
    }
    expect(snapshotFiles(stateDir)).toHaveLength(25)

    const reader = new BubbleStore({ stateDir })
    const oldest = reader.get(ids[0]!)
    expect(oldest).toBeDefined()
    expect(oldest!.goal).toBe('history bubble 0')
    expect(oldest!.result).toBe('result 0')
    expect(oldest!.brain).toBeNull()
    // All snapshots are visible through the disk-backed history, not just 20.
    expect(reader.listHistory()).toHaveLength(25)
    expect(reader.listHistory().some((item) => item.id === ids[0]!)).toBe(true)

    const resumed = reader.resume(ids[0]!, { additionalCycles: 2, maxCyclesCap: 50 })
    expect(typeof resumed).not.toBe('string')
    if (typeof resumed === 'string') return
    expect(resumed.status).toBe('running')
    expect(resumed.cycles_used).toBe(1)
    expect(resumed.max_cycles).toBe(4)
    expect(resumed.resume_count).toBe(1)

    const brain = makeBrain(() => done('continued after hydration'))
    resumed.brain = brain.cloneForBubble({ provider: resumed.provider, model: resumed.model })
    await new BubbleMiniLoop({
      bubble: resumed,
      brain: resumed.brain,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'SYS',
      bubbleStore: reader,
      inboxWatcher: new InboxWatcher(),
      logsDir: path.join(root, 'logs'),
    }).run()
    expect(resumed.status).toBe('done')
    expect(readSnapshot(stateDir, resumed.id)['status']).toBe('done')
  })

  it('prunes the oldest finished snapshots above maxPersistedSnapshots and keeps running ones', () => {
    const root = tempDir('prune')
    const stateDir = path.join(root, 'state')
    const store = new BubbleStore({ stateDir, maxPersistedSnapshots: 3 })
    const finishedIds: string[] = []
    for (let i = 0; i < 5; i += 1) {
      const created = store.create({
        goal: `prunable ${i}`,
        forkedContext: [],
        maxCycles: 2,
        provider: 'mock',
        model: 'm1',
      })
      if (typeof created === 'string') throw new Error(created)
      created.created_at = new Date(Date.UTC(2024, 0, 1, 0, 0, i))
      created.cycles_used = 1
      created.status = 'done'
      created.result = `result ${i}`
      created.finished_at = new Date(Date.UTC(2024, 0, 1, 0, 1, i))
      store.markDone(created)
      finishedIds.push(created.id)
    }
    // Creating a live bubble triggers one more prune; it must never be removed.
    const running = store.create({
      goal: 'still running',
      forkedContext: [],
      maxCycles: 5,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof running === 'string') throw new Error(running)

    const files = snapshotFiles(stateDir)
    expect(files).toHaveLength(3)
    expect(files).toContain(`${running.id}.state.json`)
    expect(files).toContain(`${finishedIds[4]}.state.json`)
    expect(files).toContain(`${finishedIds[3]}.state.json`)
    expect(files).not.toContain(`${finishedIds[0]}.state.json`)
    expect(files).not.toContain(`${finishedIds[1]}.state.json`)
  })

  it('recovers running snapshots as interrupted, cleans dangling tool calls, and skips subconscious bubbles', () => {
    const root = tempDir('recover')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const created = writer.create({
      goal: 'survive a restart',
      forkedContext: forkedMessages(1),
      maxCycles: 4,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    created.participant_id = 'telegram:alice'
    created.cycles_used = 2
    created.last_activity = 'tool:read_file'
    created.activity = 'tool:read_file'
    created.inner_messages = [
      ...toolCallMessage('complete', 'probe', true),
      ...toolCallMessage('dangling', 'probe', false),
    ]
    writer.saveSnapshot(created)

    const subconscious = writer.create({
      goal: 'subconscious reflection',
      forkedContext: [],
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
      mode: 'explore',
    })
    if (typeof subconscious === 'string') throw new Error(subconscious)
    expect(existsSync(snapshotPath(stateDir, subconscious.id))).toBe(false)
    writer.saveSnapshot(subconscious)
    expect(existsSync(snapshotPath(stateDir, subconscious.id))).toBe(false)

    const reader = new BubbleStore({ stateDir })
    const now = new Date('2024-05-01T12:00:00.000Z')
    const recovered = reader.recoverInterruptedOnStartup(now)
    expect(recovered).toHaveLength(1)
    const bubble = recovered[0]!
    expect(bubble.id).toBe(created.id)
    expect(bubble.status).toBe('interrupted')
    expect(bubble.isTerminal()).toBe(true)
    expect(bubble.activity).toBe('idle')
    expect(bubble.last_activity).toBe('tool:read_file')
    expect(bubble.finished_at?.toISOString()).toBe(now.toISOString())
    // Only the complete assistant/tool pair survives; the dangling call is deleted.
    expect(bubble.inner_messages).toHaveLength(2)
    expect(bubble.inner_messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'complete' })
    expect(
      bubble.inner_messages.some((message) =>
        (message.tool_calls ?? []).some((call) => call['id'] === 'dangling'),
      ),
    ).toBe(false)

    const onDisk = readSnapshot(stateDir, created.id)
    expect(onDisk['status']).toBe('interrupted')
    expect(onDisk['activity']).toBe('idle')
    expect(onDisk['finished_at']).toBe(now.toISOString())
    expect(
      (onDisk['inner_messages'] as WireMessage[]).some((m) => m.tool_call_id === 'dangling'),
    ).toBe(false)
    // Recovery is idempotent: the snapshot is no longer running.
    expect(reader.recoverInterruptedOnStartup(new Date())).toEqual([])
    expect(reader.get(created.id)?.status).toBe('interrupted')
    expect(existsSync(snapshotPath(stateDir, subconscious.id))).toBe(false)

    // A lookup before recovery hydrates a `running` copy; recovery must replace
    // it so subsequent lookups see the interrupted state.
    const late = writer.create({
      goal: 'hydrated before recovery',
      forkedContext: [],
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof late === 'string') throw new Error(late)
    expect(reader.get(late.id)?.status).toBe('running')
    expect(reader.recoverInterruptedOnStartup(new Date()).map((item) => item.id)).toEqual([late.id])
    expect(reader.get(late.id)?.status).toBe('interrupted')

    // Assigning a mode after creation removes any snapshot that was written.
    const lateMode = writer.create({
      goal: 'became subconscious later',
      forkedContext: [],
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof lateMode === 'string') throw new Error(lateMode)
    expect(existsSync(snapshotPath(stateDir, lateMode.id))).toBe(true)
    lateMode.mode = 'explore'
    writer.saveSnapshot(lateMode)
    expect(existsSync(snapshotPath(stateDir, lateMode.id))).toBe(false)
  })

  it('notifies the main line in both locales and honors passive and setup modes', async () => {
    const outputs: Record<string, { notice: string; woke: boolean }> = {}
    for (const locale of ['zh-CN', 'en'] as const) {
      await withLocale(locale, async () => {
        const root = tempDir(`notice-${locale}`)
        const stateDir = path.join(root, 'state')
        const writer = new BubbleStore({ stateDir })
        const created = writer.create({
          goal: `interrupted ${locale}`,
          forkedContext: [],
          maxCycles: 5,
          provider: 'mock',
          model: 'm1',
        })
        if (typeof created === 'string') throw new Error(created)
        created.participant_id = 'telegram:alice'
        created.cycles_used = 2
        created.last_activity = 'tool:search_web'
        // The participant was already told the bubble took over.
        created.handoff_notice_active = true
        writer.saveSnapshot(created)

        const runtime = await makeRuntime(new BubbleManager({ stateDir }), { passiveMode: true })
        const push = vi.spyOn(runtime.inboxWatcher, 'push')
        const recovered = runtime.recoverInterruptedBubbles()
        expect(recovered).toHaveLength(1)
        const call = push.mock.calls.at(-1)!
        expect(call[1]).toEqual({ wake: false })
        outputs[locale] = { notice: String(call[0].content), woke: false }
        // The takeover flag survives the snapshot, so a resumed run still
        // owes the participant its end notice.
        expect(recovered[0]!.handoff_notice_active).toBe(true)

        const pending = runtime.inboxWatcher.getPending()
        expect(pending).toHaveLength(1)
        const notice = pending[0]!.content
        expect(notice).toContain(created.id)
        expect(notice).toContain(`interrupted ${locale}`)
        expect(notice).toContain('2/5')
        expect(notice).toContain('telegram:alice')
        expect(notice).toContain('tool:search_web')
        expect(notice).toContain(
          tr('bubble.interrupted_notice_waiting', { participant: 'telegram:alice' }),
        )
        expect(notice).toContain(`bubble_spawn(bubble_id='${created.id}'`)
        outputs[locale]!.notice = notice
      })
    }
    expect(outputs['zh-CN']!.notice).not.toBe(outputs['en']!.notice)
    expect(outputs['zh-CN']!.notice).toContain('进程重启')
    expect(outputs['en']!.notice).toContain('process restarted')

    // Setup mode marks the bubble but does not queue a notice the model cannot use.
    await withLocale('en', async () => {
      const root = tempDir('notice-setup')
      const stateDir = path.join(root, 'state')
      const writer = new BubbleStore({ stateDir })
      const created = writer.create({
        goal: 'setup mode bubble',
        forkedContext: [],
        maxCycles: 2,
        provider: 'mock',
        model: 'm1',
      })
      if (typeof created === 'string') throw new Error(created)
      const runtime = await makeRuntime(new BubbleManager({ stateDir }), { setupMode: true })
      const recovered = runtime.recoverInterruptedBubbles()
      expect(recovered).toHaveLength(1)
      expect(recovered[0]!.status).toBe('interrupted')
      expect(runtime.inboxWatcher.size).toBe(0)
    })
  })

  it('resumes an interrupted forked bubble across a restart with its full context', async () => {
    const root = tempDir('resume-fork')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const created = writer.create({
      goal: 'finish across restart',
      forkedContext: forkedMessages(1),
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
      thinking: false,
    })
    if (typeof created === 'string') throw new Error(created)
    created.cycles_used = 1
    created.inner_messages = toolCallMessage('c1', 'probe', true)
    writer.saveSnapshot(created)

    const reader = new BubbleStore({ stateDir })
    reader.recoverInterruptedOnStartup()
    const parentBrain = makeBrain((request: LLMCompleteRequest) => {
      if (request.messages.some((message) => String(message.content).includes('probe result'))) {
        return done('finished across restart')
      }
      return done('unexpected context')
    })
    const inbox = new InboxWatcher()
    const { registry } = bubbleTools(reader, parentBrain, inbox, root)
    const result = await registry.invoke('spawn1', 'bubble_spawn', {
      bubble_id: created.id,
      goal: '继续完成',
      max_cycles: 3,
    })
    expect(result.is_error).toBe(false)
    const bubble = reader.get(created.id)!
    expect(bubble.brain).not.toBeNull()
    expect(bubble.provider).toBe('mock')
    expect(bubble.model).toBe('m1')
    expect(bubble.thinking).toBe(false)
    await bubble.promise
    expect(bubble.status).toBe('done')
    expect(bubble.result).toBe('finished across restart')
    expect(bubble.resume_count).toBe(1)
    expect(bubble.previous_status).toBe('interrupted')
    expect(bubble.max_cycles).toBe(5)
    expect(readSnapshot(stateDir, bubble.id)['status']).toBe('done')
  })

  it('resumes a compressed tree snapshot without replaying the original fork', async () => {
    const root = tempDir('resume-tree')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const created = writer.create({
      goal: 'finish a compressed bubble',
      forkedContext: forkedMessages(2),
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    const treeNode: MemoryTreeNode = {
      level: 0,
      summary: 'EARLY-SUMMARY',
      t_start: '2024-01-01T00:00:00.000Z',
      t_end: '2024-01-01T00:01:00.000Z',
      msg_count: 4,
      token_estimate: 12,
      token_count_source: 'estimated',
      raw_available: false,
      children: [],
    }
    created.cycles_used = 1
    created.forked_tree = [treeNode]
    created.stm_compressed = true
    created.compressed_context = [
      { role: 'system', content: 'surviving tail message' },
      { role: 'user', content: 'continue please' },
    ]
    created.inner_messages = [{ role: 'user', content: 'continue please' }]
    writer.saveSnapshot(created)

    const reader = new BubbleStore({ stateDir })
    reader.recoverInterruptedOnStartup()
    let seen: WireMessage[] = []
    const parentBrain = makeBrain((request: LLMCompleteRequest) => {
      seen = request.messages
      return done('compressed resume done')
    })
    const inbox = new InboxWatcher()
    const { registry } = bubbleTools(reader, parentBrain, inbox, root)
    await registry.invoke('spawn1', 'bubble_spawn', {
      bubble_id: created.id,
      goal: '继续完成',
      max_cycles: 2,
    })
    const bubble = reader.get(created.id)!
    await bubble.promise
    expect(bubble.status).toBe('done')
    const text = seen.map((message) => String(message.content)).join('\n')
    expect(text).toContain('EARLY-SUMMARY')
    expect(text).toContain('surviving tail message')
    expect(text).not.toContain('main thread message 0')
    expect(text).not.toContain('main thread message 1')
  })

  it('resumes done and error bubbles for follow-up work and still rejects cancelled bubbles', async () => {
    const root = tempDir('resume-states')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const doneBubble = writer.create({
      goal: 'completed first pass',
      forkedContext: forkedMessages(1),
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof doneBubble === 'string') throw new Error(doneBubble)
    doneBubble.status = 'done'
    doneBubble.cycles_used = 1
    doneBubble.result = 'first pass result'
    doneBubble.finished_at = new Date('2024-01-01T00:00:00.000Z')
    writer.markDone(doneBubble)

    const errorBubble = writer.create({
      goal: 'failed during first pass',
      forkedContext: forkedMessages(1),
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof errorBubble === 'string') throw new Error(errorBubble)
    errorBubble.status = 'error'
    errorBubble.cycles_used = 1
    errorBubble.error = 'provider exploded'
    errorBubble.finished_at = new Date('2024-01-01T00:00:00.000Z')
    writer.markDone(errorBubble)

    const cancelledBubble = writer.create({
      goal: 'cancelled bubble',
      forkedContext: [],
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof cancelledBubble === 'string') throw new Error(cancelledBubble)
    writer.cancel(cancelledBubble.id)

    expect(
      typeof new BubbleStore({ stateDir }).resume(cancelledBubble.id, {
        additionalCycles: 3,
        maxCyclesCap: 50,
      }),
    ).toBe('string')

    const reader = new BubbleStore({ stateDir })
    const parentBrain = makeBrain((request: LLMCompleteRequest) => {
      const text = request.messages.map((message) => String(message.content)).join('\n')
      if (text.includes('补充核查一项')) return done('follow-up finished')
      return done('missing instruction')
    })
    const inbox = new InboxWatcher()
    const { registry } = bubbleTools(reader, parentBrain, inbox, root)

    const doneResult = await registry.invoke('spawnDone', 'bubble_spawn', {
      bubble_id: doneBubble.id,
      goal: '补充核查一项',
      max_cycles: 2,
    })
    expect(doneResult.is_error).toBe(false)
    const resumedDone = reader.get(doneBubble.id)!
    await resumedDone.promise
    expect(resumedDone.status).toBe('done')
    expect(resumedDone.resume_count).toBe(1)
    expect(resumedDone.previous_status).toBe('done')
    // A done bubble that did not use its whole budget still gets extra cycles.
    expect(resumedDone.max_cycles).toBe(4)

    const errorResult = await registry.invoke('spawnError', 'bubble_spawn', {
      bubble_id: errorBubble.id,
      goal: '补充核查一项',
      max_cycles: 2,
    })
    expect(errorResult.is_error).toBe(false)
    const resumedError = reader.get(errorBubble.id)!
    await resumedError.promise
    expect(resumedError.status).toBe('done')
    expect(resumedError.resume_count).toBe(1)
    expect(resumedError.previous_status).toBe('error')

    const cancelledResult = await registry.invoke('spawnCancelled', 'bubble_spawn', {
      bubble_id: cancelledBubble.id,
      goal: 'should fail',
    })
    expect(cancelledResult.is_error).toBe(true)
    expect(cancelledResult.content).toContain(
      tr('tool_result.bubble.resume_wrong_status', {
        id: cancelledBubble.id,
        status: 'cancelled',
      }),
    )
  })

  it('falls back to the active provider and model when the saved provider is gone', async () => {
    const root = tempDir('provider-fallback')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const created = writer.create({
      goal: 'resume after provider removal',
      forkedContext: [],
      maxCycles: 2,
      provider: 'retired',
      model: 'retired-model',
      thinking: false,
    })
    if (typeof created === 'string') throw new Error(created)
    writer.saveSnapshot(created)

    const reader = new BubbleStore({ stateDir })
    reader.recoverInterruptedOnStartup()
    const modelsSeen: string[] = []
    const parentBrain = makeBrain((request: LLMCompleteRequest) => {
      modelsSeen.push(String(request.model ?? ''))
      return done('fallback done')
    })
    expect(parentBrain.getProvider('retired')).toBeUndefined()
    const inbox = new InboxWatcher()
    const { registry } = bubbleTools(reader, parentBrain, inbox, root)
    const spawned = await registry.invoke('spawn1', 'bubble_spawn', {
      bubble_id: created.id,
      goal: '继续完成',
      max_cycles: 2,
    })
    expect(spawned.is_error).toBe(false)
    const bubble = reader.get(created.id)!
    expect(bubble.provider).toBe('mock')
    expect(bubble.model).toBe('m1')
    expect(bubble.brain?.currentProvider).toBe('mock')
    expect(bubble.brain?.currentModel).toBe('m1')
    await bubble.promise
    expect(bubble.status).toBe('done')
    expect(modelsSeen).toEqual(['m1'])
    expect(readSnapshot(stateDir, bubble.id)).toMatchObject({
      provider: 'mock',
      model: 'm1',
      status: 'done',
    })
  })
})
