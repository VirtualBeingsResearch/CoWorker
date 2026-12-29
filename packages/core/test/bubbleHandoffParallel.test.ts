import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import { withLocale } from '@coworker/i18n'
import {
  Brain,
  BUBBLE_CONTEXT_FILE_CHAR_LIMIT,
  BubbleMiniLoop,
  BubbleHandoffNotifier,
  BubbleStore,
  buildMergeMessage,
  bubbleToDict,
  completedBubbleSummaries,
  createBubbleTools,
  createSystemTools,
  createTaskTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  readBubbleLog,
  ShortTermMemory,
  subconsciousExtraIntercepts,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  tr,
  validateBubbleJsonSchema,
  type AgentState,
  type HandoffCommunicateAdapter,
  type LLMCompleteRequest,
  type Tool,
} from '../src/index.js'
import { CodeJobRunner, createCodeTools } from '../../../plugins/tool-code-exec/src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  vi.restoreAllMocks()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-bubble-handoff-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function usage(input = 1, output = 1): Record<string, number> {
  return { input_tokens: input, output_tokens: output }
}

function reply(
  content: string,
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [],
  responseUsage: Record<string, number> = usage(),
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

function done(
  result: string,
  artifacts?: Array<{ path: string; kind?: string; description?: string }>,
) {
  return reply('', [
    {
      id: `done_${Math.random().toString(16).slice(2)}`,
      name: 'bubble_done',
      arguments: artifacts ? { result, artifacts } : { result },
    },
  ])
}

function makeBrain(responder: ConstructorParameters<typeof MockLLMProvider>[2]): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder, { models: ['m1'] }))
  return brain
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

interface HarnessOptions {
  store?: BubbleStore
  shortTerm?: ShortTermMemory
  workspaceRoot?: string
  includeSystem?: boolean
  register?: (registry: ToolRegistry) => void
}

interface Harness {
  registry: ToolRegistry
  store: BubbleStore
  inbox: InboxWatcher
  builder: SystemPromptBuilder
  shortTerm: ShortTermMemory
  root: string
  workspaceRoot: string
  logsDir: string
}

function harness(root: string, brain: Brain, options: HarnessOptions = {}): Harness {
  const store = options.store ?? new BubbleStore()
  const inbox = new InboxWatcher()
  const shortTerm = options.shortTerm ?? new ShortTermMemory(':memory:')
  const workspaceRoot = options.workspaceRoot ?? root
  const logsDir = path.join(root, 'logs')
  const registry = new ToolRegistry()
  registry.register({
    definition: {
      name: 'probe',
      description: 'Returns a fixed probe result.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      return 'probe result'
    },
  })
  if (options.includeSystem) {
    registry.registerMany([
      ...createTaskTools(new TaskStore(':memory:')),
      ...createCodeTools(new CodeJobRunner(), workspaceRoot),
      ...createSystemTools({ brain, shortTerm, state: mainState(), inbox }),
    ])
  }
  options.register?.(registry)
  const builder = new SystemPromptBuilder({
    identity: new Identity(path.join(root, 'identity')),
  })
  registry.registerMany(
    createBubbleTools({
      store,
      shortTerm,
      parentBrain: brain,
      fullRegistry: registry,
      systemPromptBuilder: builder,
      inbox,
      logsDir,
      workspaceRoot,
    }),
  )
  return { registry, store, inbox, builder, shortTerm, root, workspaceRoot, logsDir }
}

function createLoopBubble(
  store: BubbleStore,
  brain: Brain,
  options: {
    goal?: string
    maxCycles?: number
    forkedContext?: WireMessage[]
    contextMode?: 'full' | 'participant' | 'fresh'
  } = {},
) {
  const created = store.create({
    goal: options.goal ?? 'test bubble',
    forkedContext: options.forkedContext ?? [],
    contextMode: options.contextMode ?? 'full',
    maxCycles: options.maxCycles ?? 5,
    provider: 'mock',
    model: 'm1',
    thinking: false,
  })
  if (typeof created === 'string') throw new Error(created)
  created.fresh_start = created.context_mode === 'fresh'
  created.brain = brain.cloneForBubble({ thinking: false })
  return created
}

function runBubble(
  bubble: ReturnType<typeof createLoopBubble>,
  brain: Brain,
  harnessed: Harness,
): Promise<void> {
  return new BubbleMiniLoop({
    bubble,
    brain,
    toolRegistry: harnessed.registry,
    systemPrompt: 'SYS',
    bubbleStore: harnessed.store,
    inboxWatcher: harnessed.inbox,
    logsDir: harnessed.logsDir,
  }).run()
}

function firstSpawned(harnessed: Harness) {
  return harnessed.store.listAll()[0]!
}

function messageText(message: WireMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content.map((block) => String(block['text'] ?? '')).join('\n')
}

describe('selective context assembly (context_mode / context_files)', () => {
  it('keeps the complete short-term context for full mode', async () => {
    const root = tempDir('full')
    const brain = makeBrain(() => done('full done'))
    const shortTerm = new ShortTermMemory(':memory:')
    shortTerm.append({ role: 'user', content: 'main alpha', source: 'rest' })
    shortTerm.append({ role: 'assistant', content: 'main beta' })
    const harnessed = harness(root, brain, { shortTerm })

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'inherit everything',
        context_mode: 'full',
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )

    const bubble = firstSpawned(harnessed)
    expect(bubble.context_mode).toBe('full')
    expect(bubble.fresh_start).toBe(false)
    expect(bubble.forked_context).toEqual([...shortTerm.all()])
    expect(bubbleToDict(bubble)).toMatchObject({
      context_mode: 'full',
      context_files: [],
    })
  })

  it('keeps fresh_start=false prefix-cache parity when context_mode is explicit full', async () => {
    const root = tempDir('prefix')
    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (request) => {
        requests.push(request)
        return requests.length === 1 ? reply('main answer') : done('bubble answer')
      }),
    )
    const harnessed = harness(root, brain, { includeSystem: true })
    const systemPrompt = harnessed.builder.build()
    const mainDefinitions = harnessed.registry.definitions({ modelHasVision: true })
    await brain.think(
      [{ role: 'user', content: 'main turn', timestamp: new Date().toISOString() }],
      systemPrompt,
      undefined,
      mainDefinitions,
      'main',
    )

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'preserve the prefix',
        context_mode: 'full',
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )

    expect(requests).toHaveLength(2)
    expect(requests[1]!.systemPrompt).toBe(requests[0]!.systemPrompt)
    expect(JSON.stringify(requests[1]!.tools)).toBe(JSON.stringify(requests[0]!.tools))
    expect((requests[1]!.tools ?? []).map((tool) => tool.name)).toContain('bubble_spawn')
  })

  it('selects only the target participant/conversation slices and repairs tool chains', async () => {
    const root = tempDir('participant')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      requests.push(request)
      return done('participant done')
    })
    const shortTerm = new ShortTermMemory(':memory:')
    shortTerm.pin('main-note', 'Main note', 'pinned context')
    shortTerm.append({
      role: 'user',
      content: '[from web chat][alice][conversation:conv-a] message:\nhello alice',
      source: 'rest',
    })
    shortTerm.append({
      role: 'assistant',
      content: 'alice plan',
      tool_calls: [
        {
          id: 't1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
        },
      ],
    })
    shortTerm.append({ role: 'tool', content: 'alice tool result', tool_call_id: 't1' })
    shortTerm.append({
      role: 'user',
      content: '[from web chat][bob] message:\nhello bob',
      source: 'rest',
    })
    shortTerm.append({ role: 'assistant', content: 'bob reply' })
    shortTerm.append({
      role: 'user',
      content: '[from web chat][alice][conversation:conv-b] message:\nother conversation',
      source: 'rest',
    })
    shortTerm.append({ role: 'assistant', content: 'conv b reply' })
    shortTerm.append({
      role: 'user',
      content: '[from web chat][alice][conversation:conv-a] message:\nmissing tool result',
      source: 'rest',
    })
    shortTerm.append({
      role: 'assistant',
      content: 'alice unpaired call',
      tool_calls: [
        {
          id: 't2',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"b.txt"}' },
        },
      ],
    })
    shortTerm.append({
      role: 'user',
      content: '[from web chat][alice][conversation:conv-a] message:\nfollow up',
      source: 'rest',
    })
    const harnessed = harness(root, brain, { shortTerm })

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'answer alice',
        context_mode: 'participant',
        participant_id: 'alice',
        conversation_id: 'conv-a',
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )

    const bubble = firstSpawned(harnessed)
    const text = bubble.forked_context.map(messageText).join('\n')
    expect(bubble.context_mode).toBe('participant')
    expect(bubble.fresh_start).toBe(false)
    expect(bubble.forked_context[0]?.pin_id).toBe('main-note')
    expect(text).toContain('hello alice')
    expect(text).toContain('alice tool result')
    expect(text).toContain('missing tool result')
    expect(text).toContain('follow up')
    expect(text).not.toContain('hello bob')
    expect(text).not.toContain('other conversation')
    expect(text).not.toContain('bob reply')
    expect(text).not.toContain('conv b reply')

    // The unpaired assistant call keeps its prose but loses the dangling call;
    // the paired call survives intact.
    const assistantCalls = bubble.forked_context
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.tool_calls ?? [])
    expect(assistantCalls.map((call) => call['id'])).toEqual(['t1'])
    const toolIds = bubble.forked_context
      .filter((message) => message.role === 'tool')
      .map((message) => message.tool_call_id)
    expect(toolIds).toEqual(['t1'])

    // Participant mode has no main-line prefix to reuse, so it may hide tools;
    // the first level may still spawn a scoped child, so those stay visible.
    const toolNames = (requests[0]!.tools ?? []).map((tool) => tool.name)
    expect(toolNames).toEqual(
      expect.arrayContaining(['bubble_spawn', 'bubble_wait', 'bubble_inspect']),
    )
    expect(bubbleToDict(bubble)).toMatchObject({
      context_mode: 'participant',
      participant_id: 'alice',
      conversation_id: 'conv-a',
    })
  })

  it('starts a fresh bubble from pinned items and hides intercepted tools', async () => {
    const root = tempDir('fresh')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      requests.push(request)
      return done('fresh done')
    })
    const shortTerm = new ShortTermMemory(':memory:')
    shortTerm.pin('fresh-pin', 'Fresh note', 'only pinned survives')
    shortTerm.append({ role: 'user', content: 'main history should vanish', source: 'rest' })
    const harnessed = harness(root, brain, { shortTerm, includeSystem: true })

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'fresh context',
        context_mode: 'fresh',
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )

    const bubble = firstSpawned(harnessed)
    expect(bubble.context_mode).toBe('fresh')
    expect(bubble.fresh_start).toBe(true)
    expect(bubble.forked_context).toHaveLength(1)
    expect(bubble.forked_context[0]?.pin_id).toBe('fresh-pin')
    expect(bubble.forked_context.map(messageText).join('\n')).not.toContain(
      'main history should vanish',
    )
    const toolNames = (requests[0]!.tools ?? []).map((tool) => tool.name)
    // A fresh first-level bubble keeps its scoped tree controls but hides the
    // intercepted main-line tools.
    expect(toolNames).toContain('bubble_spawn')
    expect(toolNames).not.toContain('sleep')
    expect(toolNames).not.toContain('set_alarm')
    expect(toolNames).toContain('bubble_inspect')
  })

  it('rejects unknown, conflicting, and participant modes without a participant', async () => {
    const root = tempDir('invalid-context')
    const harnessed = harness(
      root,
      makeBrain(() => done('ok')),
    )
    const spawn = harnessed.registry.get('bubble_spawn')!

    await expect(
      spawn.execute({ goal: 'recent is not a mode', context_mode: 'recent' }, {}),
    ).rejects.toThrow('recent')
    await expect(
      spawn.execute({ goal: 'unknown mode', context_mode: 'summary' }, {}),
    ).rejects.toThrow(
      tr('tool_result.bubble.context_mode_invalid', {
        value: 'summary',
        modes: 'full, participant, fresh',
      }),
    )
    await expect(
      spawn.execute({ goal: 'conflict full', context_mode: 'full', fresh_start: true }, {}),
    ).rejects.toThrow(
      tr('tool_result.bubble.context_mode_conflict', {
        mode: 'full',
        fresh_start: 'true',
      }),
    )
    await expect(
      spawn.execute({ goal: 'conflict fresh', context_mode: 'fresh', fresh_start: false }, {}),
    ).rejects.toThrow(
      tr('tool_result.bubble.context_mode_conflict', {
        mode: 'fresh',
        fresh_start: 'false',
      }),
    )
    await expect(
      spawn.execute({ goal: 'needs participant', context_mode: 'participant' }, {}),
    ).rejects.toThrow(tr('tool_result.bubble.participant_context_requires_id'))
  })

  it('injects workspace context files, truncates long ones, and rejects escapes or missing files', async () => {
    const root = tempDir('context-files')
    const workspace = path.join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const shortFile = 'SHORT-CONTEXT-FILE'
    writeFileSync(path.join(workspace, 'notes.txt'), shortFile, 'utf8')
    const longFile = path.join(workspace, 'long.txt')
    writeFileSync(
      longFile,
      'A'.repeat(BUBBLE_CONTEXT_FILE_CHAR_LIMIT + 500) + 'TAIL-MARKER',
      'utf8',
    )
    writeFileSync(path.join(root, 'secret.txt'), 'OUTSIDE-SECRET', 'utf8')
    const brain = makeBrain(() => done('context files done'))
    const harnessed = harness(root, brain, { workspaceRoot: workspace })

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'load files',
        context_files: ['notes.txt'],
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )
    const bubble = firstSpawned(harnessed)
    expect(bubble.context_files).toEqual(['notes.txt'])
    const injected = bubble.forked_context.at(-1)!
    expect(injected.role).toBe('system')
    expect(messageText(injected)).toContain(shortFile)
    expect(bubbleToDict(bubble).context_files).toEqual(['notes.txt'])

    const truncBrain = makeBrain(() => done('truncated done'))
    const truncHarness = harness(root, truncBrain, { workspaceRoot: workspace })
    await truncHarness.registry.get('bubble_spawn')!.execute(
      {
        goal: 'load a long file',
        context_files: ['long.txt'],
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )
    const truncBubble = firstSpawned(truncHarness)
    const truncMessage = messageText(truncBubble.forked_context.at(-1)!)
    expect(truncMessage).toContain(
      tr('tool_result.bubble.context_file_truncated', {
        path: 'long.txt',
        limit: BUBBLE_CONTEXT_FILE_CHAR_LIMIT,
      }),
    )
    expect(truncMessage).toContain('read_file')
    expect(truncMessage).not.toContain('TAIL-MARKER')

    const escapeBrain = makeBrain(() => done('escape done'))
    const escapeHarness = harness(root, escapeBrain, { workspaceRoot: workspace })
    await expect(
      escapeHarness.registry
        .get('bubble_spawn')!
        .execute({ goal: 'read outside', context_files: ['../secret.txt'] }, {}),
    ).rejects.toThrow(tr('tool_result.file.path_outside', { path: '../secret.txt' }))

    await expect(
      escapeHarness.registry
        .get('bubble_spawn')!
        .execute({ goal: 'missing file', context_files: ['missing.txt'] }, {}),
    ).rejects.toThrow(/missing\.txt/)
  })
})

describe('structured delivery (artifacts / output_schema)', () => {
  it('normalizes artifacts and exposes them through check, merge, snapshot, index, and dict', async () => {
    const root = tempDir('artifacts')
    const stateDir = path.join(root, 'state')
    const store = new BubbleStore({ stateDir })
    const brain = makeBrain(() =>
      done('artifact result', [
        { path: 'reports/final.md', kind: 'report', description: 'final report' },
        { path: '  ' },
        { path: 'data.csv', description: 'raw data' },
      ]),
    )
    const harnessed = harness(root, brain, { store })

    await harnessed.registry
      .get('bubble_spawn')!
      .execute({ goal: 'deliver artifacts', wait: true, wait_timeout_seconds: 5 }, {})

    const bubble = firstSpawned(harnessed)
    expect(bubble.status).toBe('done')
    expect(bubble.artifacts).toEqual([
      { path: 'reports/final.md', kind: 'report', description: 'final report' },
      { path: 'data.csv', description: 'raw data' },
    ])
    expect(bubbleToDict(bubble)).toMatchObject({ artifacts: bubble.artifacts })
    const merge = buildMergeMessage(bubble)
    expect(merge).toContain(tr('bubble.merge_artifacts', { count: 2 }))
    expect(merge).toContain('reports/final.md')
    expect(merge).toContain('final report')

    const check = await harnessed.registry
      .get('bubble_check')!
      .execute({ bubble_id: bubble.id }, {})
    expect(check).toContain(tr('tool_result.bubble.check_artifacts', { count: 2 }))
    expect(check).toContain('reports/final.md')
    expect(check).toContain('final report')

    const snapshot = JSON.parse(
      readFileSync(path.join(stateDir, `${bubble.id}.state.json`), 'utf8'),
    ) as Record<string, unknown>
    expect(snapshot['artifacts']).toEqual(bubble.artifacts)

    const summaries = completedBubbleSummaries(path.join(harnessed.logsDir, 'bubbles'))
    const summary = summaries.find((item) => item.id === bubble.id)!
    expect(summary.artifacts).toEqual(bubble.artifacts)
  })

  it('accepts a valid JSON result that satisfies the output schema', async () => {
    const root = tempDir('schema-valid')
    const brain = makeBrain(() => done('{"answer":"ok","score":3,"items":[{"id":1}]}'))
    const harnessed = harness(root, brain)
    const schema = {
      type: 'object',
      required: ['answer', 'score', 'items'],
      additionalProperties: false,
      properties: {
        answer: { type: 'string', minLength: 2, maxLength: 10 },
        score: { type: 'number', minimum: 1, maximum: 5 },
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'integer', enum: [1, 2, 3] } },
          },
        },
      },
    }

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'return valid JSON',
        output_schema: schema,
        max_cycles: 2,
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )

    const bubble = firstSpawned(harnessed)
    expect(bubble.status).toBe('done')
    expect(bubble.output_schema).toEqual(schema)
    expect(bubble.result).toBe('{"answer":"ok","score":3,"items":[{"id":1}]}')
    expect(bubble.cycles_used).toBe(1)
    expect(bubbleToDict(bubble).output_schema).toEqual(schema)
    const check = await harnessed.registry
      .get('bubble_check')!
      .execute({ bubble_id: bubble.id }, {})
    expect(check).toContain(
      tr('tool_result.bubble.check_output_schema', {
        schema: JSON.stringify(schema),
      }),
    )
    const jsonl = readFileSync(
      path.join(harnessed.logsDir, 'bubbles', `${bubble.id}.jsonl`),
      'utf8',
    )
    expect(jsonl).toContain(
      tr('bubble.output_schema_guidance', {
        schema: JSON.stringify(schema, null, 2),
      }).split('\n')[0]!,
    )
    expect(jsonl).toContain('"answer"')
  })

  it('returns one localized validation error and succeeds after correction on the last cycle', async () => {
    const root = tempDir('schema-corrected')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      requests.push(request)
      return requests.length === 1 ? done('{"answer":42}') : done('{"answer":"fixed"}')
    })
    const harnessed = harness(root, brain)
    const schema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    }

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'correct JSON',
        output_schema: schema,
        max_cycles: 1,
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )

    const bubble = firstSpawned(harnessed)
    expect(bubble.status).toBe('done')
    expect(bubble.result).toBe('{"answer":"fixed"}')
    expect(bubble.cycles_used).toBe(2)
    expect(bubble.max_cycles).toBe(2)
    expect(requests).toHaveLength(2)
    const retry = bubble.inner_messages.find(
      (message) =>
        message.role === 'tool' &&
        messageText(message).includes(
          tr('bubble.output_schema_retry', {
            attempt: 1,
            max_attempts: 2,
            details: '',
          }).split('\n')[0]!,
        ),
    )
    expect(retry).toBeDefined()
    expect(messageText(retry!)).toContain('$.answer')
  })

  it('marks status=error on the second invalid result without looping', async () => {
    const root = tempDir('schema-failed')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain(() => {
      requests.push({} as LLMCompleteRequest)
      return done('{"answer":42}')
    })
    const harnessed = harness(root, brain)
    const schema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
    }

    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'never satisfies',
        output_schema: schema,
        max_cycles: 4,
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )

    const bubble = firstSpawned(harnessed)
    expect(requests).toHaveLength(2)
    expect(bubble.status).toBe('error')
    expect(bubble.result).toBe('{"answer":42}')
    expect(bubble.error).toContain('$.answer')
    expect(bubble.error).toContain(
      tr('bubble.output_schema_error_type', {
        path: '$.answer',
        expected: 'string',
        actual: 'integer',
      }),
    )
    expect(buildMergeMessage(bubble)).toContain(bubble.error)
  })

  it('rejects a non-object output_schema and validates nested schema rules directly', async () => {
    const root = tempDir('schema-invalid')
    const harnessed = harness(
      root,
      makeBrain(() => done('ok')),
    )
    await expect(
      harnessed.registry
        .get('bubble_spawn')!
        .execute({ goal: 'bad schema', output_schema: ['not', 'an', 'object'] }, {}),
    ).rejects.toThrow(tr('tool_result.bubble.output_schema_invalid'))

    const schema = {
      type: 'object',
      required: ['items'],
      additionalProperties: false,
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 2,
          items: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string', minLength: 2, maxLength: 4 },
              rank: { type: 'integer', enum: [1, 2] },
            },
          },
        },
      },
    }
    expect(validateBubbleJsonSchema(schema, { items: [{ name: 'ok', rank: 1 }] })).toEqual([])
    const errors = validateBubbleJsonSchema(schema, {
      items: [{ name: 'x', rank: 3, extra: true }],
      unexpected: 1,
    })
    expect(errors.map((error) => error.code)).toEqual(
      expect.arrayContaining(['min_length', 'enum', 'additional_property']),
    )
    expect(errors.some((error) => error.path === '$.items[0].name')).toBe(true)
    expect(errors.some((error) => error.path === '$.unexpected')).toBe(true)
  })

  it('renders artifacts and context mode in both locales', async () => {
    const root = tempDir('locale-handoff')
    const brain = makeBrain(() =>
      done('localized artifact result', [
        { path: 'docs/out.md', kind: 'doc', description: 'localized description' },
      ]),
    )
    const harnessed = harness(root, brain)
    await harnessed.registry
      .get('bubble_spawn')!
      .execute({ goal: 'locale artifacts', wait: true, wait_timeout_seconds: 5 }, {})
    const bubble = firstSpawned(harnessed)

    const en = await withLocale('en', async () => ({
      merge: buildMergeMessage(bubble),
      check: await harnessed.registry.get('bubble_check')!.execute({ bubble_id: bubble.id }, {}),
      header: tr('bubble.merge_artifacts', { count: 1 }),
      context: tr('tool_result.bubble.check_context_mode', { mode: 'full' }),
    }))
    const zh = await withLocale('zh-CN', async () => ({
      merge: buildMergeMessage(bubble),
      check: await harnessed.registry.get('bubble_check')!.execute({ bubble_id: bubble.id }, {}),
      header: tr('bubble.merge_artifacts', { count: 1 }),
      context: tr('tool_result.bubble.check_context_mode', { mode: 'full' }),
    }))

    expect(en.merge).toContain(en.header)
    expect(en.merge).toContain('docs/out.md')
    expect(en.check).toContain(en.context)
    expect(en.check).toContain('localized description')
    expect(zh.merge).toContain(zh.header)
    expect(zh.check).toContain(zh.context)
    expect(zh.check).toContain('localized description')
    expect(en.merge).not.toBe(zh.merge)
    expect(en.check).not.toBe(zh.check)
  })
})

describe('bubble_inspect pagination and drilling', () => {
  function writeLog(logsDir: string, bubbleId: string, events: Array<Record<string, unknown>>) {
    const dir = path.join(logsDir, 'bubbles')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, `${bubbleId}.jsonl`),
      `${events.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    )
  }

  function inspectHarness(root: string) {
    const brain = makeBrain(() => done('ok'))
    return harness(root, brain, { store: new BubbleStore() })
  }

  it('pages through typed events and shows content beyond the 500-character check preview', async () => {
    const root = tempDir('inspect-pages')
    const harnessed = inspectHarness(root)
    const bubbleId = 'bbl_inspect_test'
    const longContent = `${'A'.repeat(700)}END-MARKER`
    writeLog(harnessed.logsDir, bubbleId, [
      { type: 'message_in', participant_id: 'alice', source: 'rest', content: 'hello' },
      {
        type: 'llm_response',
        content: 'thinking content',
        reasoning_content: 'reasoning content',
        tool_calls: [{ id: 't1', name: 'read_file', arguments: { path: 'a.txt' } }],
      },
      { type: 'tool_result', id: 't1', name: 'read_file', content: longContent, is_error: false },
      {
        type: 'memory_compression',
        trigger: 'automatic',
        messages_compressed: 3,
        storage: 'tree',
      },
      { type: 'tool_call', id: 'c2', name: 'write_file', arguments: { path: 'b.txt' } },
      { __meta__: true, status: 'done', cycles_used: 2, goal: 'inspect goal' },
    ])
    const inspect = harnessed.registry.get('bubble_inspect')!
    expect(inspect.concurrencySafe).toBe(true)

    const page1 = await inspect.execute({ bubble_id: bubbleId, offset: 0, limit: 3 }, {})
    expect(page1).toContain(tr('tool_result.bubble.inspect_header', { id: bubbleId, total: 6 }))
    expect(page1).toContain(tr('tool_result.bubble.inspect_kind_inbound'))
    expect(page1).toContain(tr('tool_result.bubble.inspect_kind_thinking'))
    expect(page1).toContain(tr('tool_result.bubble.inspect_kind_tool_result'))
    expect(page1).toContain('END-MARKER')
    expect(page1).toContain('[0..2 / 6]')
    expect(page1).toContain('offset=3')

    const page2 = await inspect.execute({ bubble_id: bubbleId, offset: 3, limit: 10 }, {})
    expect(page2).toContain(tr('tool_result.bubble.inspect_kind_compression'))
    expect(page2).toContain(tr('tool_result.bubble.inspect_kind_meta'))
    expect(page2).toContain('[3..5 / 6]')
    expect(page2).toContain(tr('tool_result.bubble.inspect_last'))
  })

  it('rejects path-like IDs, bad offsets, and reports an out-of-range page', async () => {
    const root = tempDir('inspect-invalid')
    const harnessed = inspectHarness(root)
    const inspect = harnessed.registry.get('bubble_inspect')!

    await expect(inspect.execute({ bubble_id: '../escape' }, {})).rejects.toThrow(
      tr('tool_result.bubble.inspect_invalid_id', { id: '../escape' }),
    )
    await expect(inspect.execute({ bubble_id: '/absolute' }, {})).rejects.toThrow(
      tr('tool_result.bubble.inspect_invalid_id', { id: '/absolute' }),
    )
    await expect(inspect.execute({ bubble_id: 'bbl_valid', offset: -1 }, {})).rejects.toThrow(
      tr('tool_result.bubble.inspect_offset_invalid', { offset: '-1' }),
    )
    await expect(inspect.execute({ bubble_id: 'bbl_valid', limit: 0 }, {})).rejects.toThrow(
      tr('tool_result.bubble.inspect_limit_invalid', { limit: '0' }),
    )

    writeLog(harnessed.logsDir, 'bbl_valid', [
      { type: 'message_in', participant_id: 'alice', source: 'rest', content: 'hello' },
    ])
    const outOfRange = await inspect.execute({ bubble_id: 'bbl_valid', offset: 50 }, {})
    expect(outOfRange).toBe(
      tr('tool_result.bubble.inspect_offset_out_of_range', { offset: 50, total: 1 }),
    )
  })

  it('falls back to live inner_messages when a log has not been written yet', async () => {
    const root = tempDir('inspect-memory')
    const harnessed = inspectHarness(root)
    const bubble = createLoopBubble(
      harnessed.store,
      makeBrain(() => done('ok')),
      {
        goal: 'memory fallback',
      },
    )
    bubble.inner_messages = [
      { role: 'user', content: 'live inbound', source: 'rest' },
      { role: 'assistant', content: 'live assistant' },
      { role: 'tool', content: 'live tool result', tool_call_id: 't1' },
    ]

    const output = await harnessed.registry
      .get('bubble_inspect')!
      .execute({ bubble_id: bubble.id, offset: 0, limit: 20 }, {})
    expect(output).toContain('live inbound')
    expect(output).toContain('live assistant')
    expect(output).toContain('live tool result')
    expect(output).toContain('[0..2 / 3]')
  })

  it('is intercepted by subconscious modes alongside the other bubble read tools', () => {
    const intercepts = subconsciousExtraIntercepts()
    expect(intercepts['bubble_inspect']).toBe(intercepts['bubble_check'])
    expect(intercepts['bubble_control']).toBe(intercepts['bubble_check'])
  })

  it('renders the trace labels in both locales', async () => {
    const root = tempDir('inspect-locale')
    const harnessed = inspectHarness(root)
    const bubbleId = 'bbl_locale_trace'
    writeLog(harnessed.logsDir, bubbleId, [
      { type: 'message_in', participant_id: 'alice', source: 'rest', content: 'locale content' },
    ])
    const inspect = harnessed.registry.get('bubble_inspect')!
    const en = await withLocale('en', () =>
      inspect.execute({ bubble_id: bubbleId, offset: 0, limit: 20 }, {}),
    )
    const zh = await withLocale('zh-CN', () =>
      inspect.execute({ bubble_id: bubbleId, offset: 0, limit: 20 }, {}),
    )
    expect(en).toContain(withLocale('en', () => tr('tool_result.bubble.inspect_kind_inbound')))
    expect(zh).toContain(withLocale('zh-CN', () => tr('tool_result.bubble.inspect_kind_inbound')))
    expect(en).not.toBe(zh)
  })
})

class Barrier {
  private readonly target: number
  private arrived = 0
  private readonly promise: Promise<void>
  private resolve!: () => void

  constructor(target: number) {
    this.target = target
    this.promise = new Promise<void>((resolve) => {
      this.resolve = resolve
    })
  }

  arrive(): void {
    this.arrived += 1
    if (this.arrived >= this.target) this.resolve()
  }

  async wait(): Promise<void> {
    await Promise.race([
      this.promise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250)
        timer.unref?.()
      }),
    ])
  }
}

function concurrentProbe(name: string, events: string[], barrier: Barrier): Tool {
  return {
    concurrencySafe: true,
    definition: {
      name,
      description: `Concurrent probe ${name}.`,
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      events.push(`start:${name}`)
      barrier.arrive()
      await barrier.wait()
      events.push(`end:${name}`)
      return `${name} result`
    },
  }
}

describe('concurrencySafe read-only execution', () => {
  it('overlaps contiguous safe calls, keeps a write barrier, and preserves result order', async () => {
    const root = tempDir('concurrency')
    const events: string[] = []
    const readBarrier = new Barrier(2)
    const grepBarrier = new Barrier(2)
    let calls = 0
    const brain = makeBrain(() => {
      calls += 1
      if (calls === 1) {
        return reply('', [
          { id: 'r1', name: 'read_a', arguments: {} },
          { id: 'r2', name: 'read_b', arguments: {} },
          { id: 'w1', name: 'write_one', arguments: {} },
          { id: 'g1', name: 'grep_a', arguments: {} },
          { id: 'g2', name: 'grep_b', arguments: {} },
        ])
      }
      return done('concurrency done')
    })
    const harnessed = harness(root, brain, {
      register: (registry) => {
        registry.registerMany([
          concurrentProbe('read_a', events, readBarrier),
          concurrentProbe('read_b', events, readBarrier),
          concurrentProbe('grep_a', events, grepBarrier),
          concurrentProbe('grep_b', events, grepBarrier),
          {
            definition: {
              name: 'write_one',
              description: 'A write barrier.',
              parameters: { type: 'object', properties: {}, required: [] },
            },
            async execute() {
              events.push('start:write_one')
              events.push('end:write_one')
              return 'write_one result'
            },
          },
        ])
      },
    })
    const bubble = createLoopBubble(harnessed.store, brain)
    await runBubble(bubble, brain, harnessed)

    const read1End = events.indexOf('end:read_a')
    const read2End = events.indexOf('end:read_b')
    const firstReadEnd = Math.min(read1End, read2End)
    expect(events.indexOf('start:read_a')).toBeLessThan(firstReadEnd)
    expect(events.indexOf('start:read_b')).toBeLessThan(firstReadEnd)
    const writeStart = events.indexOf('start:write_one')
    expect(writeStart).toBeGreaterThan(read1End)
    expect(writeStart).toBeGreaterThan(read2End)

    const firstGrepEnd = Math.min(events.indexOf('end:grep_a'), events.indexOf('end:grep_b'))
    expect(events.indexOf('start:grep_a')).toBeGreaterThan(events.indexOf('end:write_one'))
    expect(events.indexOf('start:grep_b')).toBeGreaterThan(events.indexOf('end:write_one'))
    expect(events.indexOf('start:grep_a')).toBeLessThan(firstGrepEnd)
    expect(events.indexOf('start:grep_b')).toBeLessThan(firstGrepEnd)

    const toolIds = bubble.inner_messages
      .filter((message) => message.role === 'tool')
      .slice(0, 5)
      .map((message) => message.tool_call_id)
    expect(toolIds).toEqual(['r1', 'r2', 'w1', 'g1', 'g2'])
    const loggedIds = readBubbleLog(path.join(harnessed.logsDir, 'bubbles', `${bubble.id}.jsonl`))
      .filter((entry) => entry['type'] === 'tool_result')
      .slice(0, 5)
      .map((entry) => String(entry['id']))
    expect(loggedIds).toEqual(['r1', 'r2', 'w1', 'g1', 'g2'])
    expect(bubble.status).toBe('done')
  })

  it('does not run a safe call concurrently with an intercepted call', async () => {
    const root = tempDir('concurrency-intercept')
    const events: string[] = []
    let calls = 0
    const brain = makeBrain(() => {
      calls += 1
      if (calls === 1) {
        return reply('', [
          { id: 'i1', name: 'bubble_spawn', arguments: { goal: 'nested' } },
          { id: 'r1', name: 'read_a', arguments: {} },
        ])
      }
      return done('intercept done')
    })
    const barrier = new Barrier(1)
    const harnessed = harness(root, brain, {
      register: (registry) => {
        registry.register(concurrentProbe('read_a', events, barrier))
      },
    })
    const bubble = createLoopBubble(harnessed.store, brain)
    await runBubble(bubble, brain, harnessed)

    expect(events).toEqual(['start:read_a', 'end:read_a'])
    const toolMessages = bubble.inner_messages.filter((message) => message.role === 'tool')
    expect(toolMessages[0]?.tool_call_id).toBe('i1')
    expect(messageText(toolMessages[0]!)).toBe(tr('bubble.intercept_bubble_spawn'))
    expect(toolMessages[1]?.tool_call_id).toBe('r1')
  })
})

describe('bubble snapshot compatibility', () => {
  it('round-trips context mode, context files, output schema, and artifacts through snapshots', () => {
    const root = tempDir('snapshot-roundtrip')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const created = writer.create({
      goal: 'round trip',
      forkedContext: [],
      contextMode: 'participant',
      contextFiles: ['notes.md'],
      outputSchema: { type: 'object' },
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    created.artifacts = [{ path: 'out.md', kind: 'doc', description: 'deliverable' }]
    created.status = 'done'
    created.result = '{"ok":true}'
    writer.markDone(created)

    const snapshotPath = path.join(stateDir, `${created.id}.state.json`)
    const raw = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>
    expect(raw).toMatchObject({
      context_mode: 'participant',
      context_files: ['notes.md'],
      output_schema: { type: 'object' },
      artifacts: [{ path: 'out.md', kind: 'doc', description: 'deliverable' }],
    })

    const reader = new BubbleStore({ stateDir })
    const hydrated = reader.get(created.id)!
    expect(hydrated.context_mode).toBe('participant')
    expect(hydrated.context_files).toEqual(['notes.md'])
    expect(hydrated.output_schema).toEqual({ type: 'object' })
    expect(hydrated.artifacts).toEqual(created.artifacts)
    expect(hydrated.fresh_start).toBe(false)
  })

  it('derives fresh context mode from legacy snapshots that only have fresh_start', () => {
    const root = tempDir('snapshot-legacy')
    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const created = writer.create({
      goal: 'legacy fresh',
      forkedContext: [],
      maxCycles: 2,
    })
    if (typeof created === 'string') throw new Error(created)
    created.fresh_start = true
    created.status = 'done'
    writer.markDone(created)
    const filePath = path.join(stateDir, `${created.id}.state.json`)
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    delete raw['context_mode']
    writeFileSync(filePath, JSON.stringify(raw), 'utf8')

    const reader = new BubbleStore({ stateDir })
    const hydrated = reader.get(created.id)!
    expect(hydrated.fresh_start).toBe(true)
    expect(hydrated.context_mode).toBe('fresh')
  })

  it('keeps the completed log index aware of new fields', async () => {
    const root = tempDir('snapshot-index')
    const stateDir = path.join(root, 'state')
    const store = new BubbleStore({ stateDir })
    const brain = makeBrain(() => done('index result', [{ path: 'index.md', kind: 'doc' }]))
    const harnessed = harness(root, brain, { store })
    await harnessed.registry.get('bubble_spawn')!.execute(
      {
        goal: 'indexed bubble',
        context_mode: 'fresh',
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )
    const bubble = firstSpawned(harnessed)
    const summary = completedBubbleSummaries(path.join(harnessed.logsDir, 'bubbles')).find(
      (item) => item.id === bubble.id,
    )!
    expect(summary.context_mode).toBe('fresh')
    expect(summary.artifacts).toEqual([{ path: 'index.md', kind: 'doc' }])

    const rehydratedFromIndex = completedBubbleSummaries(path.join(harnessed.logsDir, 'bubbles'))
    expect(rehydratedFromIndex.find((item) => item.id === bubble.id)?.artifacts).toEqual([
      { path: 'index.md', kind: 'doc' },
    ])
    expect(existsSync(path.join(stateDir, `${bubble.id}.state.json`))).toBe(true)
  })
})

describe('handoff takeover on a live thinking placeholder', () => {
  it('rewords the placeholder instead of sending a start notice, and clears it when done', async () => {
    const store = new BubbleStore()
    const bubble = store.create({
      goal: 'take over quietly',
      forkedContext: [],
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
      thinking: false,
    })
    if (typeof bubble === 'string') throw new Error(bubble)
    bubble.participant_id = 'wecom:single:alice'
    bubble.handoff_transparency = true
    const sent: Array<{ participant_id: string; message: string }> = []
    const handlers: Array<[string, string | null]> = []
    let livePlaceholder = true
    const adapter: HandoffCommunicateAdapter = {
      async send(request) {
        sent.push({ participant_id: request.participant_id, message: request.message })
        return 'sent'
      },
      async setProgressHandler(participantId, text) {
        handlers.push([participantId, text])
        return livePlaceholder
      },
    }
    const notifier = new BubbleHandoffNotifier(adapter)

    // The user is looking at "thinking": it now says who is thinking. No
    // second message is sent, and the placeholder stays open for the reply.
    expect(await notifier.announceStarted(bubble)).toBe(true)
    expect(handlers).toEqual([
      ['wecom:single:alice', tr('handoff.progress_thinking', { id: bubble.id })],
    ])
    expect(sent).toEqual([])
    expect(bubble.handoff_notice_active).toBe(true)

    // When the bubble is done the end notice goes out as a message, and
    // whoever handles the conversation next gets the ordinary placeholder.
    livePlaceholder = false
    expect(await notifier.announceFinished(bubble)).toBe(true)
    expect(handlers.at(-1)).toEqual(['wecom:single:alice', null])
    expect(sent).toEqual([
      { participant_id: 'wecom:single:alice', message: tr('handoff.end', { id: bubble.id }) },
    ])
    expect(bubble.handoff_notice_active).toBe(false)

    // Without a live placeholder the takeover notice is sent as before.
    expect(await notifier.announceStarted(bubble, true)).toBe(true)
    expect(sent.at(-1)?.message).toBe(tr('handoff.resume', { id: bubble.id }))
    expect(bubble.handoff_notice_active).toBe(true)
  })
})
