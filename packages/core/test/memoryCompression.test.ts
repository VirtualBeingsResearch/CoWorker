import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  MemoryBlockTree,
  tr,
  InteractionLogger,
  InteractionLogStore,
  MockLLMProvider,
  ShortTermMemory,
  UsageStatsStore,
  configureLogging,
  createCompressionUsage,
  flushLogging,
  recordCompressionUsage,
  renderSummaryTranscript,
  resetLogging,
  type LLMCompleteRequest,
  type MemoryTreeNode,
  type SubconsciousScheduler,
} from '../src/index.js'

type MockResponder = ConstructorParameters<typeof MockLLMProvider>[2]

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-compress-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A message whose body is about `tokens` tokens wide. */
function heavy(role: 'user' | 'assistant', label: string, tokens = 100): WireMessage {
  return {
    role,
    content: `${label} ${'w'.repeat(tokens - 1)}`,
    source: 'test',
    timestamp: new Date().toISOString(),
  }
}

function llmResponse(content: string, usage: Record<string, number>) {
  return {
    content,
    toolCalls: [],
    stopReason: 'end_turn' as const,
    model: 'm1',
    provider: 'mock',
    usage,
    reasoningContent: null,
  }
}

function brainWith(responder: MockResponder): Brain {
  const brain = new Brain('mock', 'm1', { messageTimePrefix: false, retryBackoffMs: 0 })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder))
  return brain
}

async function makeMemory(): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new InMemoryMemoryStore(),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  return memory
}

function node(partial: Partial<MemoryTreeNode> & { id: string; summary: string }): MemoryTreeNode {
  return {
    level: 0,
    t_start: '2026-01-01T00:00:00.000Z',
    t_end: '2026-01-01T01:00:00.000Z',
    msg_count: 1,
    token_estimate: 10,
    token_count_source: 'estimated',
    raw_available: true,
    children: [],
    ...partial,
  }
}

function placeholder(kind: 'image' | 'file', filename: string): string {
  return tr('brain.summary.attachment', {
    kind: tr(kind === 'image' ? 'brain.summary.image' : 'brain.summary.file'),
    filename,
  })
}

function logJsonLines(filePath: string): Array<Record<string, unknown>> {
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('compression never trades messages for a failed summary', () => {
  it('keeps primary untouched and reports the failure when the leaf summary fails', async () => {
    const stm = new ShortTermMemory(undefined, { treeEnabled: true })
    for (let i = 0; i < 4; i += 1) stm.append(heavy('user', `m${i}`))
    const before = [...stm.all()]
    const brain = brainWith(() => {
      throw new Error('summary provider down')
    })

    await expect(stm.compressMessages(brain, { keepTailCount: 0 })).rejects.toThrow(
      'summary provider down',
    )

    expect(stm.all()).toEqual(before)
    expect(stm.compressGeneration).toBe(0)
    expect(stm.listTreeNodes()).toHaveLength(0)
    expect(stm.compressionInProgress).toBe(false)
  })

  it('keeps primary untouched and reports the failure when the legacy summary fails', async () => {
    const stm = new ShortTermMemory(undefined, { treeEnabled: false })
    for (let i = 0; i < 4; i += 1) stm.append(heavy('user', `m${i}`))
    const before = [...stm.all()]
    const brain = brainWith(() => {
      throw new Error('legacy summary down')
    })

    await expect(stm.compressMessages(brain, { keepTailCount: 0 })).rejects.toThrow(
      'legacy summary down',
    )

    expect(stm.all()).toEqual(before)
    expect(stm.compressGeneration).toBe(0)
  })

  it('abandons a pass whose merge summary fails instead of storing a clamped node', async () => {
    const stm = new ShortTermMemory(undefined, {
      treeEnabled: true,
      treeSpineCapFraction: 0.001,
      maxTokens: 16_000,
    })
    for (let i = 0; i < 4; i += 1) stm.append(heavy('user', `m${i}`))
    // A spine with a single leaf: promoting another one triggers a carry merge.
    stm.setTreeNodes([node({ id: 'seed', summary: 'seed summary' })])
    const before = [...stm.all()]
    let calls = 0
    const brain = brainWith(() => {
      calls += 1
      if (calls === 1) return llmResponse('leaf summary', { input_tokens: 5, output_tokens: 2 })
      throw new Error('merge provider down')
    })

    await expect(stm.compressMessages(brain, { keepTailCount: 0 })).rejects.toThrow(
      'merge provider down',
    )

    // The merge call is retried before the failure is reported.
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(stm.all()).toEqual(before)
    expect(stm.listTreeNodes().map((n) => n.id)).toEqual(['seed'])
    expect(stm.compressGeneration).toBe(0)
  })

  it('does not splice when the head of primary changed while summarizing', async () => {
    const stm = new ShortTermMemory(undefined, { treeEnabled: true })
    for (let i = 0; i < 4; i += 1) stm.append(heavy('user', `m${i}`))
    const brain = brainWith(() => {
      // What consecutive-error recovery does while a summary is in flight.
      stm.resetForRecovery()
      stm.append(heavy('user', 'after-recovery'))
      return llmResponse('stale summary', { input_tokens: 5, output_tokens: 2 })
    })

    const compressed = await stm.compressMessages(brain, { keepTailCount: 0 })

    expect(compressed).toBe(0)
    expect(stm.all().map((m) => String(m.content).slice(0, 15))).toEqual(['after-recovery '])
    expect(stm.listTreeNodes()).toHaveLength(0)
    expect(stm.compressGeneration).toBe(0)
  })

  it('keeps messages appended after the slice was selected', async () => {
    const stm = new ShortTermMemory(undefined, { treeEnabled: true })
    for (let i = 0; i < 4; i += 1) stm.append(heavy('user', `m${i}`))
    const brain = brainWith(() => {
      stm.append(heavy('user', 'arrived-during-summary'))
      return llmResponse('leaf summary', { input_tokens: 5, output_tokens: 2 })
    })

    const compressed = await stm.compressMessages(brain, { keepTailCount: 2 })

    expect(compressed).toBe(2)
    const remaining = stm.all().map((m) => String(m.content).split(' ')[0])
    expect(remaining).toEqual(['m2', 'm3', 'arrived-during-summary'])
    expect(stm.listTreeNodes()[0]?.msg_count).toBe(2)
  })
})

describe('legacy single-anchor compression', () => {
  it('replaces the slice with a memory_summary anchor carrying the summary', async () => {
    const stm = new ShortTermMemory(undefined, { treeEnabled: false })
    for (let i = 0; i < 5; i += 1) stm.append(heavy('user', `m${i}`))
    const brain = brainWith(() =>
      llmResponse('the remembered summary', { input_tokens: 9, output_tokens: 3 }),
    )

    const compressed = await stm.compressMessages(brain, { keepTailCount: 2 })

    expect(compressed).toBe(3)
    expect(stm.compressGeneration).toBe(1)
    const remaining = stm.all()
    expect(remaining).toHaveLength(3)
    expect(remaining[0]).toMatchObject({ role: 'user', source: 'memory_summary' })
    expect(String(remaining[0]!.content)).toContain('the remembered summary')
    expect(remaining.slice(1).map((m) => String(m.content).split(' ')[0])).toEqual(['m3', 'm4'])
  })
})

describe('compression logging', () => {
  it('reports a finished full promotion at info and its start only at debug', async () => {
    const logPath = path.join(makeTempDir('log'), 'coworker.log')
    const lines: string[] = []
    configureLogging({
      filePath: logPath,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const stm = new ShortTermMemory(undefined, { treeEnabled: true })
    for (let i = 0; i < 4; i += 1) stm.append(heavy('user', `m${i}`))
    const brain = brainWith(() =>
      llmResponse('leaf summary', { input_tokens: 5, output_tokens: 2 }),
    )

    await stm.compressMessages(brain, { keepTailCount: 0, trigger: 'tool' })
    await flushLogging()

    const spine = stm.tree.spineTokens()
    expect(lines).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^\\d{2}:\\d{2}:\\d{2} \\| INFO\\s+\\| \\[core\\.shortTerm\\] Promoted all 4 live messages; tree now 1 node\\(s\\), ~${spine} spine tokens$`,
        ),
      ),
    )
    // The "about to" line repeats with every pass: the console stays quiet, the file keeps it.
    expect(lines.some((line) => line.includes('Promoting all'))).toBe(false)
    expect(readFileSync(logPath, 'utf8')).toContain(
      'DEBUG    | core.shortTerm | Promoting all 4 live messages into memory tree',
    )
  })
})

describe('summary requests follow brain.summarize', () => {
  it('sends the complete message bodies with role labels instead of a truncated transcript', () => {
    const long = `BEGIN ${'detail '.repeat(400)}END-OF-BODY`
    const transcript = renderSummaryTranscript([
      { role: 'user', content: long },
      { role: 'assistant', content: 'reply' },
      { role: 'tool', content: 'result', tool_call_id: 'tc1' },
    ])
    expect(transcript).toContain('[user] BEGIN')
    expect(transcript).toContain('END-OF-BODY')
    expect(transcript).toContain('\n[assistant] reply')
    expect(transcript).toContain('\n[tool_result] result')
  })

  it('replaces images and documents with placeholders', () => {
    const transcript = renderSummaryTranscript([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
            _filename: 'shot.png',
          },
          {
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: 'BBBB' },
            _filename: 'paper.pdf',
          },
        ],
      },
    ])
    expect(transcript).toBe(
      `[user] look ${placeholder('image', 'shot.png')} ${placeholder('file', 'paper.pdf')}`,
    )
    expect(transcript).not.toContain('AAAA')
    expect(transcript).not.toContain('BBBB')
  })

  it('summarizes in first person with the agent system prompt and the tree spine', async () => {
    const stm = new ShortTermMemory(undefined, { treeEnabled: true })
    stm.setTreeNodes([node({ id: 'spine', summary: 'earlier memory spine text' })])
    for (let i = 0; i < 4; i += 1) stm.append(heavy('user', `m${i}`))
    const requests: LLMCompleteRequest[] = []
    const brain = brainWith((req) => {
      requests.push(req)
      return llmResponse('I am continuing the work', { input_tokens: 20, output_tokens: 4 })
    })

    const compressed = await stm.compressMessages(brain, {
      keepTailCount: 0,
      agentSystemPrompt: 'YOU ARE THE AGENT',
    })

    expect(compressed).toBe(4)
    expect(requests).toHaveLength(1)
    const request = requests[0]!
    expect(request.systemPrompt).toBe('YOU ARE THE AGENT')
    const texts = request.messages.map((m) => String(m.content))
    // Rendered spine first, then the slice, then the first-person instruction.
    expect(texts[0]).toContain('earlier memory spine text')
    expect(texts[1]).toContain('[user] m0')
    expect(texts[1]).toContain('[user] m3')
    expect(texts[2]).toContain(tr('brain.summary.subjective_instruction'))
    expect(stm.listTreeNodes().map((n) => n.summary)).toContain('I am continuing the work')
  })

  it('falls back to a neutral third-person summary without the agent prompt', async () => {
    const requests: LLMCompleteRequest[] = []
    const brain = brainWith((req) => {
      requests.push(req)
      return llmResponse('The user discussed m0.', { input_tokens: 7, output_tokens: 3 })
    })
    const stm = new ShortTermMemory(undefined, { treeEnabled: false })
    for (let i = 0; i < 3; i += 1) stm.append(heavy('user', `m${i}`))

    await stm.compressMessages(brain, { keepTailCount: 0 })

    const request = requests[0]!
    expect(request.systemPrompt).toContain(tr('brain.summary.objective_prompt'))
    expect(request.systemPrompt).not.toContain(tr('brain.summary.subjective_instruction'))
    expect(String(request.messages[0]!.content)).toContain('[user] m0')
  })

  it('unwraps a fenced or JSON-wrapped summary', async () => {
    const brain = brainWith(() =>
      llmResponse('```json\n{"summary": "unwrapped text"}\n```', {
        input_tokens: 1,
        output_tokens: 1,
      }),
    )
    const summary = await brain.summarize([{ role: 'user', content: 'hello' }], {
      contextHint: 'manual context',
    })
    expect(summary).toBe('unwrapped text')
  })
})

describe('compression slice selection', () => {
  it('selects the slice by token share, not by message count', () => {
    const stm = new ShortTermMemory(undefined, { compressRatio: 0.5 })
    stm.append(heavy('user', 'a', 10))
    stm.append(heavy('user', 'b', 10))
    stm.append(heavy('user', 'c', 10))
    stm.append(heavy('assistant', 'd', 1000))

    const preview = stm.compressPreview()

    // Half of 1030 tokens covers the three small messages but not the large one.
    expect(preview.map((m) => String(m.content).slice(0, 1))).toEqual(['a', 'b', 'c'])
  })

  it('still takes the oldest message when it alone exceeds the share', () => {
    const stm = new ShortTermMemory(undefined, { compressRatio: 0.3 })
    stm.append(heavy('user', 'huge', 1000))
    stm.append(heavy('assistant', 'small', 10))

    expect(stm.compressPreview().map((m) => String(m.content).slice(0, 4))).toEqual(['huge'])
  })

  it('never includes an open tool-call tail and keeps tool runs together', () => {
    const stm = new ShortTermMemory(undefined, { compressRatio: 0.9 })
    const assistantCall: WireMessage = {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc9', type: 'function', function: { name: 'breathe', arguments: '{}' } }],
    }
    stm.append(heavy('user', 'old', 10))
    stm.append({ ...assistantCall })
    stm.append({ role: 'tool', content: 'tool output', tool_call_id: 'tc9' })
    stm.append({ ...assistantCall })

    expect(stm.compressPreview().map((m) => String(m.content).slice(0, 4))).toEqual([
      'old ',
      '',
      'tool',
    ])

    const onlyTail = new ShortTermMemory(undefined, { compressRatio: 0.9 })
    onlyTail.append({ ...assistantCall })
    expect(onlyTail.compressPreview()).toEqual([])
  })

  it('counts tool_calls payload tokens when selecting the compression slice', () => {
    const stm = new ShortTermMemory(undefined, { compressRatio: 0.4 })
    stm.append({ role: 'user', content: 'run tool' })
    stm.append({
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'tc-big',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({ content: '配置更新说明'.repeat(100) }),
          },
        },
      ],
    })
    stm.append({ role: 'tool', content: 'ok', tool_call_id: 'tc-big' })
    stm.append({ role: 'user', content: '后续确认事项'.repeat(70) })

    // Message 1 holds ~600 tokens inside tool_calls with an empty content body:
    // counting tool_calls stops before sweeping it past the 40% share.
    expect(stm.compressionCutoff()).toBe(1)
  })

  it('does not sweep messages that arrived while the subconscious was notified', async () => {
    const memory = await makeMemory()
    // The summary request is the only one that carries a system prompt.
    const brain = brainWith((req) =>
      req.systemPrompt
        ? llmResponse('leaf summary', {
            input_tokens: 300,
            output_tokens: 40,
            reasoning_tokens: 10,
          })
        : llmResponse('main reply', { input_tokens: 5000, output_tokens: 5 }),
    )
    const runtime = new AgentRuntime({
      brain,
      memory,
      shortTermMaxTokens: 1000,
      compressRatio: 0.5,
      treeEnabled: true,
    })
    cleanups.push(() => runtime.close())
    runtime.shortTerm.setMessages([heavy('user', 'first'), heavy('user', 'second')])
    runtime.enqueue({
      sender_id: 'u',
      content: 'A'.repeat(100),
      conversation_id: null,
      source: 'rest',
    })

    const late = [heavy('user', 'LATE-1'), heavy('user', 'LATE-2'), heavy('user', 'LATE-3')]
    runtime.setSubconscious({
      notifyPreCompress: async () => {
        // Drained from the inbox by the main loop while the background pass waits.
        for (const message of late) runtime.shortTerm.append(message)
      },
      notifyCycleComplete: async () => {},
    } as unknown as SubconsciousScheduler)

    await runtime.stepOnce()

    const remaining = runtime.shortTerm.all().map((m) => String(m.content).split(' ')[0] ?? '')
    expect(runtime.shortTerm.compressGeneration).toBe(1)
    // Only the previewed oldest message was compressed; everything else,
    // including all three late arrivals, is still in the tail.
    expect(remaining[0]).toBe('second')
    expect(remaining).not.toContain('first')
    expect(remaining.filter((label) => label.startsWith('LATE-'))).toEqual([
      'LATE-1',
      'LATE-2',
      'LATE-3',
    ])
    expect(runtime.shortTerm.listTreeNodes()[0]?.msg_count).toBe(1)
  })

  it('abandons the scheduled pass when the previewed prefix was replaced meanwhile', async () => {
    const memory = await makeMemory()
    let summarized = 0
    const brain = brainWith((req) =>
      req.systemPrompt
        ? (() => {
            summarized += 1
            return llmResponse('leaf summary', { input_tokens: 3, output_tokens: 2 })
          })()
        : llmResponse('main reply', { input_tokens: 5000, output_tokens: 5 }),
    )
    const runtime = new AgentRuntime({
      brain,
      memory,
      shortTermMaxTokens: 1000,
      treeEnabled: true,
    })
    cleanups.push(() => runtime.close())
    runtime.shortTerm.setMessages([heavy('user', 'first'), heavy('user', 'second')])
    runtime.enqueue({
      sender_id: 'u',
      content: 'A'.repeat(100),
      conversation_id: null,
      source: 'rest',
    })
    runtime.setSubconscious({
      notifyPreCompress: async () => {
        // An admin backup restore rewrites primary while the pass waits.
        runtime.shortTerm.setMessages([heavy('user', 'restored')])
      },
      notifyCycleComplete: async () => {},
    } as unknown as SubconsciousScheduler)

    await runtime.stepOnce()

    expect(summarized).toBe(0)
    expect(runtime.shortTerm.compressGeneration).toBe(0)
    expect(runtime.shortTerm.all().map((m) => String(m.content).split(' ')[0])).toEqual([
      'restored',
    ])
  })
})

describe('automatic compression retry and accounting', () => {
  it('leaves memory intact on failure and retries once the cooldown elapsed', async () => {
    const memory = await makeMemory()
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let summaryFails = true
    const brain = brainWith((req) => {
      if (!req.systemPrompt) return llmResponse('main reply', { input_tokens: 5000 })
      if (summaryFails) throw new Error('summary provider down')
      return llmResponse('recovered summary', {
        input_tokens: 300,
        output_tokens: 40,
        reasoning_tokens: 10,
      })
    })
    const usageStats = new UsageStatsStore(':memory:')
    cleanups.push(() => usageStats.close())
    const logsDir = makeTempDir('usage')
    const interactionLog = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    const runtime = new AgentRuntime({
      brain,
      memory,
      usageStats,
      interactionLog,
      shortTermMaxTokens: 1000,
      treeEnabled: true,
    })
    cleanups.push(() => runtime.close())
    const seed = [heavy('user', 'first'), heavy('user', 'second'), heavy('user', 'third')]
    runtime.shortTerm.setMessages(seed)
    const inbound = (text: string) =>
      runtime.enqueue({ sender_id: 'u', content: text, conversation_id: null, source: 'rest' })

    inbound('A'.repeat(100))
    await runtime.stepOnce()
    expect(runtime.shortTerm.compressGeneration).toBe(0)
    expect(runtime.shortTerm.all().slice(0, 3)).toEqual(seed)

    // Within the cooldown nothing is retried.
    summaryFails = false
    inbound('B'.repeat(100))
    await runtime.stepOnce()
    expect(runtime.shortTerm.compressGeneration).toBe(0)

    now += 61_000
    inbound('C'.repeat(100))
    await runtime.stepOnce()
    expect(runtime.shortTerm.compressGeneration).toBe(1)

    // Token usage of the summary calls is attributed to the compression.
    const compression = logJsonLines(interactionLog.filePath).find(
      (entry) => entry['type'] === 'memory_compression',
    )
    expect(compression).toMatchObject({
      trigger: 'automatic',
      storage: 'tree',
      summary_calls: 1,
      summary_tracked_calls: 1,
      summary_input_tokens: 300,
      summary_output_tokens: 40,
      summary_reasoning_tokens: 10,
      summary_content_output_tokens: 30,
    })
    const snapshot = usageStats.snapshot().today as Record<string, unknown>
    expect(snapshot['memory_compressions']).toBe(1)
    expect(snapshot['memory_compression_summary_calls']).toBe(1)
    expect(snapshot['memory_compression_input_tokens']).toBe(300)
  })
})

describe('configured tree budgets reach the memory tree', () => {
  it('passes reach depth, retries and tolerance from ShortTermMemory options', () => {
    const stm = new ShortTermMemory(undefined, {
      treeMergeReachDepth: 3,
      summaryBudgetRetries: 5,
      summaryBudgetTolerance: 0.25,
    })
    expect(stm.tree.reachDepth).toBe(3)
    expect(stm.tree.summaryBudgetRetries).toBe(5)
    expect(stm.tree.summaryBudgetTolerance).toBe(0.25)
    expect(stm.tree.budgetLimit(stm.tree.nodeBudget())).toBe(
      Math.round(stm.tree.nodeBudget() * 1.25),
    )
  })

  it('passes them through AgentRuntime', async () => {
    const runtime = new AgentRuntime({
      brain: new Brain('mock', 'm1'),
      memory: await makeMemory(),
      treeMergeReachDepth: 1,
      summaryBudgetRetries: 0,
      summaryBudgetTolerance: 0,
    })
    cleanups.push(() => runtime.close())
    expect(runtime.shortTerm.tree.reachDepth).toBe(1)
    expect(runtime.shortTerm.tree.summaryBudgetRetries).toBe(0)
    expect(runtime.shortTerm.tree.summaryBudgetTolerance).toBe(0)
  })

  it('retries an over-budget leaf summary until it fits or the retries run out', async () => {
    const stm = new ShortTermMemory(undefined, {
      treeEnabled: true,
      summaryBudgetRetries: 2,
      summaryBudgetTolerance: 0,
    })
    for (let i = 0; i < 3; i += 1) stm.append(heavy('user', `m${i}`))
    const budget = stm.tree.nodeBudget()
    const prompts: string[] = []
    const brain = brainWith((req) => {
      const body = String(req.messages[0]?.content ?? '')
      const isSlice = body.includes('[user] m0')
      if (isSlice) prompts.push(req.systemPrompt ?? '')
      const call = prompts.length
      // Exact sizes come from the provider: oversize twice, then fitting.
      return llmResponse(
        call < 3 ? 'too large' : 'fits now',
        call < 3
          ? { input_tokens: 5, output_tokens: budget + 500 }
          : { input_tokens: 5, output_tokens: budget - 500 },
      )
    })

    const compressed = await stm.compressMessages(brain, {
      keepTailCount: 0,
      trigger: 'automatic',
    })

    expect(compressed).toBe(3)
    expect(prompts).toHaveLength(3)
    // The second attempt is told the previous summary was over budget.
    expect(prompts[1]).toContain(
      tr('brain.summary.objective_prompt') +
        tr('brain.summary.objective_hint', {
          hint: tr('memory.retry_over', {
            context: tr('memory.autonomous_context'),
            last_tokens: budget + 500,
            budget,
            target: MemoryBlockTree.summaryTargetTokens(budget),
          }),
        }),
    )
    expect(stm.listTreeNodes()[0]?.summary).toBe('fits now')
  })
})

describe('memory tree maintenance', () => {
  it('heals reversed spans and stale raw_available flags left by older snapshots', () => {
    const tmp = makeTempDir('heal')
    const logsDir = path.join(tmp, 'logs')
    new InteractionLogger(path.join(logsDir, 'interactions.jsonl')).logMessageIn({
      participant_id: 'u',
      content: 'logged activity',
      source: 'rest',
    })
    const snapshotPath = path.join(tmp, 'short_term_snapshot.json')
    writeFileSync(
      snapshotPath,
      JSON.stringify({
        primary: [],
        tree: {
          nodes: [
            node({
              id: 'reversed',
              summary: 'reversed span',
              t_start: '2026-02-02T00:00:00.000Z',
              t_end: '2026-02-01T00:00:00.000Z',
            }),
            node({
              id: 'has-logs',
              summary: 'summary only but logs exist',
              t_start: '2000-01-01T00:00:00.000Z',
              t_end: '2999-01-01T00:00:00.000Z',
              raw_available: false,
            }),
          ],
        },
      }),
      'utf8',
    )
    const logStore = new InteractionLogStore(logsDir)

    const stm = new ShortTermMemory(snapshotPath, { logStore })

    const byId = new Map(stm.listTreeNodes().map((n) => [n.id, n]))
    expect(byId.get('reversed')).toMatchObject({
      t_start: '2026-02-01T00:00:00.000Z',
      t_end: '2026-02-02T00:00:00.000Z',
    })
    expect(byId.get('has-logs')?.raw_available).toBe(true)
    // Idempotent once healed, and the repair survives a reload.
    expect(stm.healLegacyTreeNodes()).toBe(0)
    const reloaded = new ShortTermMemory(snapshotPath, { logStore })
    cleanups.push(() => reloaded.close())
    expect(reloaded.listTreeNodes().find((n) => n.id === 'has-logs')?.raw_available).toBe(true)
  })

  it('leaves raw_available alone when no log covers the span', () => {
    const tmp = makeTempDir('heal-empty')
    const logsDir = path.join(tmp, 'logs')
    new InteractionLogger(path.join(logsDir, 'interactions.jsonl')).logMessageIn({
      participant_id: 'u',
      content: 'much later',
      source: 'rest',
    })
    const snapshotPath = path.join(tmp, 'short_term_snapshot.json')
    writeFileSync(
      snapshotPath,
      JSON.stringify({
        primary: [],
        tree: {
          nodes: [
            node({
              id: 'no-logs',
              summary: 'summary only',
              t_start: '2000-01-01T00:00:00.000Z',
              t_end: '2000-01-02T00:00:00.000Z',
              raw_available: false,
            }),
          ],
        },
      }),
      'utf8',
    )

    const stm = new ShortTermMemory(snapshotPath, { logStore: new InteractionLogStore(logsDir) })

    expect(stm.listTreeNodes()[0]?.raw_available).toBe(false)
  })

  it('aborts an online backfill whose summary fails and leaves the live tree alone', async () => {
    const tmp = makeTempDir('backfill-fail')
    const logsDir = path.join(tmp, 'logs')
    const logger = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    for (let i = 0; i < 6; i += 1) {
      logger.logMessageIn({
        participant_id: 'u',
        content: `message ${i} ${'x'.repeat(600)}`,
        source: 'rest',
      })
    }
    const stm = new ShortTermMemory(undefined, { treeEnabled: true })
    stm.setTreeNodes([node({ id: 'existing', summary: 'existing spine' })])
    const brain = brainWith(() => {
      throw new Error('backfill summary down')
    })

    await expect(
      stm.backfillTreeOnline(brain, new InteractionLogStore(logsDir), 3, 2),
    ).rejects.toThrow('backfill summary down')

    expect(stm.listTreeNodes().map((n) => n.id)).toEqual(['existing'])
    expect(stm.backfillProgress.running).toBe(false)
    expect(stm.compressGeneration).toBe(0)
  })

  it('serializes an online backfill with a compression that is still running', async () => {
    const tmp = makeTempDir('backfill-lock')
    const logsDir = path.join(tmp, 'logs')
    const logger = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    for (let i = 0; i < 6; i += 1) {
      logger.logMessageIn({
        participant_id: 'u',
        content: `message ${i} ${'x'.repeat(600)}`,
        source: 'rest',
      })
    }
    const stm = new ShortTermMemory(undefined, { treeEnabled: true })
    const future = heavy('user', 'future-tail')
    future.timestamp = '2099-01-01T00:00:00.000Z'
    stm.append(future)

    let releaseCompression = () => {}
    const compressionGate = new Promise<void>((resolve) => {
      releaseCompression = resolve
    })
    const brain = brainWith(async (req) => {
      const isCompression = req.messages.some((m) =>
        String(m.content).includes('[user] future-tail'),
      )
      if (isCompression) await compressionGate
      return llmResponse(`summary ${isCompression ? 'compression' : 'backfill'}`, {
        input_tokens: 5,
        output_tokens: 4,
      })
    })

    let backfillSettled = false
    const compression = stm.compressMessages(brain, { keepTailCount: 0 })
    const backfill = stm
      .backfillTreeOnline(brain, new InteractionLogStore(logsDir), 3, 2)
      .then((count) => {
        backfillSettled = true
        return count
      })
    for (let i = 0; i < 200; i += 1) await Promise.resolve()
    // The backfill may summarize in parallel, but it must not swap its tree in
    // while the compression still owns the tree.
    expect(backfillSettled).toBe(false)

    releaseCompression()
    const [compressed, leaves] = await Promise.all([compression, backfill])

    expect(compressed).toBe(1)
    expect(leaves).toBeGreaterThanOrEqual(1)
    expect(stm.listTreeNodes().map((n) => n.summary)).toContain('summary compression')
    expect(stm.all()).toEqual([])
  })
})

describe('compression usage accumulator', () => {
  it('adds up summary calls the way Python _CompressionUsage does', () => {
    const usage = createCompressionUsage()
    recordCompressionUsage(usage, {
      content: 'a',
      usage: { input_tokens: 10, output_tokens: 7, cached_tokens: 2, reasoning_tokens: 3 },
    })
    recordCompressionUsage(usage, { content: 'b', usage: {} })
    recordCompressionUsage(usage, {
      content: 'c',
      usage: { output_tokens: 20, reasoning_tokens: 50 },
    })

    expect(usage).toEqual({
      summaryCalls: 3,
      summaryTrackedCalls: 2,
      inputTokens: 10,
      outputTokens: 27,
      // Reasoning is a part of output and is capped by it.
      reasoningTokens: 23,
      reasoningTrackedCalls: 2,
      cachedTokens: 2,
    })
  })
})
