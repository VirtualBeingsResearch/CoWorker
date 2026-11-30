import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withLocale } from '@coworker/i18n'
import type { ToolCall, WireMessage } from '@coworker/contracts'
import {
  appendBubbleInstruction,
  Brain,
  BubbleMiniLoop,
  BubbleStore,
  CodeJobRunner,
  createBubbleTools,
  createCodeTools,
  createFileTools,
  createSystemTools,
  createTaskTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  ShortTermMemory,
  SubconsciousScheduler,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  tr,
  type AgentState,
  type LLMCompleteRequest,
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
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function usage(input: number, output: number): Record<string, number> {
  return { input_tokens: input, output_tokens: output }
}

function toolCall(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args }
}

function toolResponse(...calls: ToolCall[]) {
  return {
    content: '',
    toolCalls: calls,
    stopReason: 'tool_use' as const,
    model: 'm1',
    provider: 'mock',
    usage: usage(1, 1),
    reasoningContent: null,
  }
}

function reply(
  content: string,
  toolCalls: ToolCall[] = [],
  responseUsage: Record<string, number> = usage(1, 1),
) {
  return {
    content,
    toolCalls,
    stopReason: toolCalls.length > 0 ? ('tool_use' as const) : ('end_turn' as const),
    model: 'm1',
    provider: 'mock',
    usage: responseUsage,
    reasoningContent: null,
  }
}

function mainState(): AgentState {
  return {
    is_running: true,
    is_sleeping: false,
    paused: false,
    passive_mode: false,
    tick: false,
    idle_sleep_seconds: 30,
    current_provider: 'mock',
    current_model: 'm1',
    cycle_count: 1,
    setup_mode: false,
    restart_requested: false,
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

function forkedMessages(count: number): WireMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    role: 'user' as const,
    content: `main thread message ${index}`,
    source: 'rest',
    timestamp: new Date().toISOString(),
  }))
}

function baseRegistry(
  root: string,
  brain: Brain,
  shortTerm: ShortTermMemory,
  inbox: InboxWatcher,
): ToolRegistry {
  const registry = new ToolRegistry()
  registry.registerMany([
    ...createSystemTools({
      brain,
      shortTerm,
      state: mainState(),
      inbox,
    }),
    ...createTaskTools(new TaskStore(':memory:')),
    ...createCodeTools(new CodeJobRunner(), root, { inbox }),
  ])
  return registry
}

/** A registry shaped like the main thread's, including the bubble tools. */
function mainLikeRegistry(
  root: string,
  brain: Brain,
  shortTerm: ShortTermMemory,
  inbox: InboxWatcher,
) {
  const store = new BubbleStore()
  const builder = new SystemPromptBuilder({ identity: new Identity(root) })
  const registry = baseRegistry(root, brain, shortTerm, inbox)
  registry.registerMany(
    createBubbleTools({
      store,
      shortTerm,
      parentBrain: brain,
      fullRegistry: registry,
      systemPromptBuilder: builder,
      inbox,
      logsDir: root,
      workspaceRoot: root,
    }),
  )
  return { registry, store, builder }
}

function logEntries(filePath: string): Array<Record<string, unknown>> {
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('bubble internal compression', () => {
  it('does not compress a forked bubble before its first request and keeps the main prefix', async () => {
    const root = tempDir('coworker-bubble-prefix-')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const inbox = new InboxWatcher()
    const mainShortTerm = new ShortTermMemory(undefined, { maxTokens: 128_000 })
    const registry = baseRegistry(root, brain, mainShortTerm, inbox)
    registry.register(probeTool('probe-ok'))
    const builder = new SystemPromptBuilder({ identity: new Identity(root) })
    const systemPrompt = builder.build()
    const requests: LLMCompleteRequest[] = []
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (request: LLMCompleteRequest) => {
        requests.push(request)
        // A summary call carries no tools; every bubble think request does.
        return (request.tools ?? []).length > 0 ? toolResponse() : reply('summary')
      }),
    )
    const store = new BubbleStore()
    const created = store.create({
      goal: 'keep the first request intact',
      forkedContext: forkedMessages(5),
      maxCycles: 1,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    const bubble = created
    bubble.brain = brain.cloneForBubble()

    // The main request is the prefix the forked bubble must match. The
    // definitions are computed after the provider is registered so the
    // provider enum in `switch_model` is identical on both sides.
    const mainDefs = registry.definitions({ modelHasVision: true })
    await brain.think(
      [{ role: 'user', content: 'main turn', timestamp: new Date().toISOString() }],
      systemPrompt,
      undefined,
      mainDefs,
      'main',
    )

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt,
      bubbleStore: store,
      inboxWatcher: inbox,
      logsDir: root,
      shortTermOptions: { maxTokens: 10, treeEnabled: true },
    }).run()

    const mainRequest = requests[0]!
    const firstBubbleRequest = requests[1]!
    expect(bubble.fresh_start).toBe(false)
    expect(firstBubbleRequest.systemPrompt).toBe(mainRequest.systemPrompt)
    expect(JSON.stringify(firstBubbleRequest.tools)).toBe(JSON.stringify(mainRequest.tools))
    // The first request still starts with the untouched forked context. If the
    // bubble had compressed before thinking, the summary request would have
    // come first and this entry would be the summary, without tools.
    expect((firstBubbleRequest.tools ?? []).length).toBeGreaterThan(0)
    expect(firstBubbleRequest.messages.slice(0, 5).map((m) => String(m.content))).toEqual(
      forkedMessages(5).map((m) => expect.stringContaining(String(m.content))),
    )
    expect(firstBubbleRequest.messages.some((m) => m.pin_id === 'bubble_identity')).toBe(true)
  })

  it('compresses inside the bubble, anchors its identity, and leaves the main line alone', async () => {
    const root = tempDir('coworker-bubble-compress-')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const inbox = new InboxWatcher()
    const mainShortTerm = new ShortTermMemory(undefined, {
      maxTokens: 1000,
      compressRatio: 0.3,
      treeEnabled: true,
      summaryBudgetRetries: 0,
    })
    const { registry, store } = mainLikeRegistry(root, brain, mainShortTerm, inbox)
    registry.register(probeTool('probe-ok'))
    const notPreCompressed = vi.spyOn(SubconsciousScheduler.prototype, 'notifyPreCompress')
    const mainBefore = JSON.stringify(mainShortTerm.serialize())
    const requests: LLMCompleteRequest[] = []
    let bubbleTurns = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (request: LLMCompleteRequest) => {
        requests.push(request)
        if ((request.tools ?? []).length === 0) {
          return reply('EARLY-SUMMARY', [], usage(300, 40))
        }
        bubbleTurns += 1
        if (bubbleTurns === 1) {
          return {
            ...toolResponse(toolCall('c1', 'probe')),
            usage: usage(5000, 10),
          }
        }
        return {
          ...toolResponse(toolCall('c2', 'bubble_done', { result: 'compressed inside' })),
          usage: usage(50, 5),
        }
      }),
    )

    const spawned = await registry.invoke('s1', 'bubble_spawn', {
      goal: 'compress inside the bubble',
    })
    expect(spawned.is_error).toBe(false)
    const bubble = store.listAll()[0]!
    await bubble.promise

    expect(bubble.status).toBe('done')
    expect(bubble.stm_compressed).toBe(true)
    expect(bubble.forked_tree.length).toBeGreaterThan(0)
    expect(bubble.compressed_context).not.toBeNull()
    // The summary call's tokens are part of this bubble's lifetime usage.
    expect(bubble.token_usage).toEqual({
      input_tokens: 5350,
      output_tokens: 55,
      cached_tokens: 0,
      reasoning_tokens: 0,
    })

    const bubbleRequests = requests.filter((request) => (request.tools ?? []).length > 0)
    expect(bubbleRequests).toHaveLength(2)
    const second = bubbleRequests[1]!
    expect(second.messages.some((m) => String(m.content).includes('EARLY-SUMMARY'))).toBe(true)
    // The compressed original identity is replaced by the pinned copy.
    const identities = second.messages.filter((m) => m.pin_id === 'bubble_identity')
    expect(identities).toHaveLength(1)
    expect(String(identities[0]!.content)).toContain('compress inside the bubble')
    expect(String(identities[0]!.content)).toContain(tr('bubble.identity_pin_label'))

    const compression = logEntries(path.join(root, 'bubbles', `${bubble.id}.jsonl`)).find(
      (entry) => entry['type'] === 'memory_compression',
    )
    expect(compression).toMatchObject({
      trigger: 'automatic',
      mode: 'incremental',
      storage: 'tree',
      summary_input_tokens: 300,
      summary_output_tokens: 40,
    })
    // The main line's memory and subconscious were never touched.
    expect(JSON.stringify(mainShortTerm.serialize())).toBe(mainBefore)
    expect(mainShortTerm.compressGeneration).toBe(0)
    expect(mainShortTerm.listTreeNodes()).toEqual([])
    expect(notPreCompressed).not.toHaveBeenCalled()
  })

  it('summarizes and resumes from the compressed context without replaying the fork', async () => {
    const root = tempDir('coworker-bubble-resume-')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const inbox = new InboxWatcher()
    const stm = new ShortTermMemory(undefined, {
      maxTokens: 1000,
      compressRatio: 0.3,
      treeEnabled: true,
      summaryBudgetRetries: 0,
    })
    const registry = baseRegistry(root, brain, stm, inbox)
    registry.register(probeTool('P'.repeat(2000)))
    const requests: LLMCompleteRequest[] = []
    const summaryRequests: LLMCompleteRequest[] = []
    const bubbleRequests: LLMCompleteRequest[] = []
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (request: LLMCompleteRequest) => {
        requests.push(request)
        if ((request.tools ?? []).length === 0) {
          summaryRequests.push(request)
          return request.systemPrompt === 'SYS'
            ? reply('EARLY-SUMMARY', [], usage(300, 40))
            : reply('TIMEOUT-SUMMARY', [], usage(200, 20))
        }
        bubbleRequests.push(request)
        if (bubbleRequests.length === 1) {
          return {
            ...toolResponse(toolCall('c1', 'probe')),
            usage: usage(5000, 10),
          }
        }
        return {
          ...toolResponse(toolCall('c2', 'bubble_done', { result: 'resumed' })),
          usage: usage(50, 5),
        }
      }),
    )
    const store = new BubbleStore()
    const created = store.create({
      goal: 'resume a compressed bubble',
      forkedContext: forkedMessages(2),
      maxCycles: 1,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    const bubble = created
    bubble.brain = brain.cloneForBubble()
    const loopOptions = {
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: store,
      inboxWatcher: inbox,
      logsDir: root,
      shortTermOptions: {
        maxTokens: 1000,
        compressRatio: 0.3,
        treeEnabled: true,
        summaryBudgetRetries: 0,
      },
    }

    await new BubbleMiniLoop(loopOptions).run()
    expect(bubble.status).toBe('timeout')
    expect(bubble.stm_compressed).toBe(true)
    expect(bubble.compressed_context).not.toBeNull()
    expect(bubble.result).toBe('TIMEOUT-SUMMARY')
    // The timeout summary received the effective context, including the tree
    // spine created by the internal compression.
    expect(summaryRequests).toHaveLength(2)
    const autoSummaryRequest = summaryRequests[1]!
    const autoSummaryTranscript = String(autoSummaryRequest.messages[0]?.content ?? '')
    expect(autoSummaryTranscript).toContain('EARLY-SUMMARY')
    expect(autoSummaryTranscript.length).toBeGreaterThan(0)

    const resumed = store.resume(bubble.id, { additionalCycles: 2, maxCyclesCap: 50 })
    expect(typeof resumed).not.toBe('string')
    await new BubbleMiniLoop(loopOptions).run()

    expect(bubble.status).toBe('done')
    const resumedRequest = bubbleRequests[1]!
    const resumedText = resumedRequest.messages.map((m) => String(m.content)).join('\n')
    // The tree spine and the surviving tail were restored; the compressed fork
    // was not appended again.
    expect(resumedText).toContain('EARLY-SUMMARY')
    expect(resumedText).not.toContain('main thread message 0')
    expect(resumedText).not.toContain('main thread message 1')
    expect(resumedRequest.messages.some((m) => String(m.content).includes('P'.repeat(100)))).toBe(
      true,
    )
    expect(resumedRequest.messages.filter((m) => m.pin_id === 'bubble_identity')).toHaveLength(1)
  })

  it('pins instructions from the owning runtime so compressions cannot drop them', async () => {
    const root = tempDir('coworker-bubble-instructions-')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const inbox = new InboxWatcher()
    const stm = new ShortTermMemory(undefined, { maxTokens: 1000 })
    const registry = baseRegistry(root, brain, stm, inbox)
    registry.register(probeTool('probe-ok'))
    const requests: LLMCompleteRequest[] = []
    let bubbleTurns = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (request: LLMCompleteRequest) => {
        requests.push(request)
        if ((request.tools ?? []).length === 0) {
          return reply('EARLY-SUMMARY', [], usage(300, 40))
        }
        bubbleTurns += 1
        if (bubbleTurns <= 2) {
          // Each of the first two requests reports a large input, so the bubble
          // compresses twice: the second pass reaches the delivered instruction.
          return {
            ...toolResponse(toolCall(`c${bubbleTurns}`, 'probe')),
            usage: usage(5000, 10),
          }
        }
        return toolResponse(toolCall('c3', 'bubble_done', { result: 'kept the instruction' }))
      }),
    )
    const store = new BubbleStore()
    const created = store.create({
      goal: 'follow standing instructions',
      forkedContext: [],
      maxCycles: 4,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    const bubble = created
    bubble.brain = brain.cloneForBubble()
    bubble.enqueueInbox({
      kind: 'bubble_message',
      sender_id: 'main thread',
      message: 'USE-PLAN-B',
      owner: true,
    })
    // A sibling's message is ordinary correspondence, not a standing instruction.
    bubble.enqueueInbox({ kind: 'bubble_message', sender_id: 'bbl_peer', message: 'PEER-CHAT' })

    const loopOptions = {
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: store,
      inboxWatcher: inbox,
      logsDir: root,
      shortTermOptions: {
        maxTokens: 1000,
        compressRatio: 0.3,
        treeEnabled: true,
        summaryBudgetRetries: 0,
      },
    }

    await new BubbleMiniLoop(loopOptions).run()

    expect(bubble.status).toBe('done')
    expect(bubble.stm_compressed).toBe(true)
    expect(bubble.owner_instructions).toEqual(['USE-PLAN-B'])
    const bubbleRequests = requests.filter((request) => (request.tools ?? []).length > 0)
    expect(bubbleRequests).toHaveLength(3)
    for (const request of bubbleRequests) {
      // Exactly one copy of the instruction list, in every request: the one
      // delivered, and the pin re-injected after the compression consumed it.
      const pins = request.messages.filter((m) => m.pin_id === 'bubble_instructions')
      expect(pins).toHaveLength(1)
      expect(String(pins[0]!.content)).toContain('USE-PLAN-B')
      expect(String(pins[0]!.content)).not.toContain('PEER-CHAT')
    }
    const pin = bubble.pinned_items.find((item) => item.pin_id === 'bubble_instructions')
    expect(pin?.system_managed).toBe(true)
    expect(pin?.content).toContain('USE-PLAN-B')

    // A resume restores the pin from the snapshot and a resume instruction
    // joins the same list, without a second copy of it.
    bubbleTurns = 0
    const requestsBeforeResume = requests.length
    const resumed = store.resume(bubble.id, { additionalCycles: 2, maxCyclesCap: 50 })
    if (typeof resumed === 'string') throw new Error(resumed)
    resumed.enqueueInbox({
      kind: 'bubble_message',
      sender_id: 'main thread',
      message: 'THEN-PLAN-C',
      owner: true,
    })
    await new BubbleMiniLoop(loopOptions).run()

    expect(bubble.status).toBe('done')
    expect(bubble.owner_instructions).toEqual(['USE-PLAN-B', 'THEN-PLAN-C'])
    const resumedRequests = requests
      .slice(requestsBeforeResume)
      .filter((request) => (request.tools ?? []).length > 0)
    expect(resumedRequests.length).toBeGreaterThan(0)
    for (const request of resumedRequests) {
      const pins = request.messages.filter((m) => m.pin_id === 'bubble_instructions')
      expect(pins).toHaveLength(1)
      expect(String(pins[0]!.content)).toContain('USE-PLAN-B')
      expect(String(pins[0]!.content)).toContain('THEN-PLAN-C')
    }
  })

  it('keeps at most twenty standing instructions, dropping the oldest first', () => {
    const instructions = appendBubbleInstruction(
      Array.from({ length: 20 }, (_, index) => `instruction ${index + 1}`),
      'instruction 21',
    )
    expect(instructions).toHaveLength(20)
    expect(instructions[0]).toBe('instruction 2')
    expect(instructions.at(-1)).toBe('instruction 21')
    // A single instruction longer than the budget is kept rather than lost.
    expect(appendBubbleInstruction([], 'x'.repeat(9_000))).toEqual(['x'.repeat(9_000)])
  })

  it('folds oversized plain-text tool output in both locales and never folds read_file', async () => {
    const fullOutput = 'A'.repeat(20_000)

    const run = (locale: 'zh-CN' | 'en') =>
      withLocale(locale, async () => {
        const root = tempDir(`coworker-bubble-fold-${locale}-`)
        const logsDir = path.join(root, 'logs')
        const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
        const inbox = new InboxWatcher()
        const registry = new ToolRegistry()
        registry.registerMany([
          ...createFileTools(root, { extraRoots: [root] }),
          probeTool(fullOutput),
        ])
        const requests: LLMCompleteRequest[] = []
        let bubbleTurns = 0
        brain.registerProvider(
          new MockLLMProvider('mock', 'm1', (request: LLMCompleteRequest) => {
            requests.push(request)
            bubbleTurns += 1
            if (bubbleTurns === 1) return toolResponse(toolCall('c1', 'probe'))
            if (bubbleTurns === 2) {
              const folded = request.messages.filter((m) => m.role === 'tool').at(-1)!
              const resultPath = /path='([^']+)'/.exec(String(folded.content))?.[1] ?? ''
              return toolResponse(toolCall('c2', 'read_file', { path: resultPath }))
            }
            return toolResponse(toolCall('c3', 'bubble_done', { result: 'folded' }))
          }),
        )
        const store = new BubbleStore()
        const created = store.create({
          goal: 'fold a long tool result',
          forkedContext: [],
          maxCycles: 3,
          provider: 'mock',
          model: 'm1',
        })
        if (typeof created === 'string') throw new Error(created)
        const bubble = created
        bubble.brain = brain.cloneForBubble()

        await new BubbleMiniLoop({
          bubble,
          brain: bubble.brain,
          toolRegistry: registry,
          systemPrompt: 'SYS',
          bubbleStore: store,
          inboxWatcher: inbox,
          logsDir,
          workspaceRoot: root,
          shortTermOptions: { maxTokens: 128_000 },
          toolResultFoldChars: 100,
        }).run()

        const filePath = path.join(logsDir, 'bubbles', 'tool-results', bubble.id, 'c1.txt')
        const folded = tr('bubble.tool_result_folded', {
          tool: 'probe',
          chars: fullOutput.length,
          path: filePath,
          preview: fullOutput.slice(0, 100),
        })
        const toolResults = new Map(
          bubble.inner_messages
            .filter((message) => message.role === 'tool')
            .map((message) => [message.tool_call_id!, String(message.content)]),
        )
        return {
          status: bubble.status,
          fileContent: readFileSync(filePath, 'utf8'),
          folded,
          foldedSeen: toolResults.get('c1')!,
          readFileSeen: toolResults.get('c2')!,
          requestCount: requests.length,
        }
      })

    const zh = await run('zh-CN')
    const en = await run('en')
    for (const result of [zh, en]) {
      expect(result.status).toBe('done')
      expect(result.fileContent).toBe(fullOutput)
      expect(result.foldedSeen).toBe(result.folded)
      expect(result.foldedSeen).toContain('20000')
      expect(result.foldedSeen).toContain('A'.repeat(100))
      // `read_file` output is above the fold threshold too, but it is excluded
      // so reading the folded result cannot fold again.
      expect(result.readFileSeen.startsWith('A'.repeat(5000))).toBe(true)
      expect(result.readFileSeen).not.toBe(result.foldedSeen)
    }
    expect(zh.folded).not.toBe(en.folded)
    expect(zh.foldedSeen).not.toBe(en.foldedSeen)
  })

  it('keeps the original memory and finishes the task when the summary call fails', async () => {
    const root = tempDir('coworker-bubble-compress-fail-')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const inbox = new InboxWatcher()
    const stm = new ShortTermMemory(undefined, { maxTokens: 1000 })
    const registry = baseRegistry(root, brain, stm, inbox)
    registry.register(probeTool('probe-ok'))
    let bubbleTurns = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        bubbleTurns += 1
        if (bubbleTurns === 1) {
          return {
            ...toolResponse(toolCall('c1', 'probe')),
            usage: usage(5000, 10),
          }
        }
        return {
          ...toolResponse(toolCall('c2', 'bubble_done', { result: 'finished despite summary' })),
          usage: usage(50, 5),
        }
      }),
    )
    const store = new BubbleStore()
    const created = store.create({
      goal: 'survive a failed summary',
      forkedContext: forkedMessages(1),
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    const bubble = created
    bubble.brain = brain.cloneForBubble()
    const summarize = vi
      .spyOn(bubble.brain, 'summarizeDetailed')
      .mockRejectedValue(new Error('summary provider down'))

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: store,
      inboxWatcher: inbox,
      logsDir: root,
      shortTermOptions: { maxTokens: 1000, treeEnabled: true },
    }).run()

    expect(bubble.status).toBe('done')
    expect(summarize).toHaveBeenCalled()
    // The failed pass removed nothing: no tree, no compression marker, and the
    // probe result is still in the bubble's context.
    expect(bubble.stm_compressed).toBe(false)
    expect(bubble.forked_tree).toEqual([])
    expect(
      bubble.inner_messages.some(
        (message) => message.role === 'tool' && String(message.content) === 'probe-ok',
      ),
    ).toBe(true)
    const compression = logEntries(path.join(root, 'bubbles', `${bubble.id}.jsonl`)).find(
      (entry) => entry['type'] === 'memory_compression',
    )
    expect(compression).toBeUndefined()
  })
})
