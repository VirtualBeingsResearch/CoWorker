import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, InMemoryMemoryStore, NoopEmbedder } from '@coworker/memory'
import type { ToolCall } from '@coworker/contracts'
import {
  AgentRuntime,
  Brain,
  Identity,
  MockLLMProvider,
  PromptPrefixGate,
  SystemPromptBuilder,
  ToolRegistry,
  configureLogging,
  flushLogging,
  resetLogging,
  withLocale,
  type LLMCompleteRequest,
  type ResolvedPromptInstructionEntry,
  type Tool,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix = 'coworker-prefix-gate-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeTool(
  name: string,
  options: {
    description?: string
    parameters?: Record<string, unknown>
    activityKind?: 'explore' | 'communicate' | 'sleep'
    visionModelOnly?: boolean
    textModelOnly?: boolean
    prefixHooks?: Tool['prefixHooks']
  } = {},
): Tool {
  return {
    ...(options.visionModelOnly ? { visionModelOnly: true } : {}),
    ...(options.textModelOnly ? { textModelOnly: true } : {}),
    ...(options.prefixHooks ? { prefixHooks: options.prefixHooks } : {}),
    definition: {
      name,
      description: options.description ?? `Tool ${name}`,
      parameters: options.parameters ?? {
        type: 'object',
        properties: { q: { type: 'string', description: 'query' } },
        required: ['q'],
      },
      ...(options.activityKind ? { activityKind: options.activityKind } : {}),
    },
    async execute() {
      return `ok:${name}`
    },
  }
}

function makePromptBuilder(options: {
  dir: string
  locale?: 'zh-CN' | 'en'
  instructions?: () => readonly ResolvedPromptInstructionEntry[]
  thinkingText?: string
}): { builder: SystemPromptBuilder; thinkingPath: string } {
  const thinkingPath = path.join(options.dir, 'thinking.md')
  writeFileSync(thinkingPath, options.thinkingText ?? 'Initial thinking notes', 'utf8')
  const identity = new Identity(path.join(options.dir, 'identity'))
  identity.load()
  const builder = new SystemPromptBuilder({
    identity,
    thinkingPath,
    locale: options.locale ?? 'en',
    ...(options.instructions ? { promptInstructionEntries: options.instructions } : {}),
  })
  return { builder, thinkingPath }
}

describe('SystemPromptBuilder partial [CHANNELS] rebuild', () => {
  it('rebuilds only CHANNELS without flushing frozen THINKING when instructions or progress flag change', () => {
    const dir = makeTempDir()
    let entries: ResolvedPromptInstructionEntry[] = [
      { pluginId: 'builtin:ch', key: 'channel:a', id: 'channel:a', label: 'A', text: 'Rule A' },
    ]
    const { builder, thinkingPath } = makePromptBuilder({
      dir,
      locale: 'en',
      instructions: () => entries,
      thinkingText: 'Frozen thought v1',
    })

    const initial = builder.build()
    expect(initial).toContain('Frozen thought v1')
    expect(initial).toContain('Rule A')

    // Mutate thinking.md on disk — must NOT bleed in when only CHANNELS changes.
    writeFileSync(thinkingPath, 'Disk thought v2', 'utf8')
    entries = [
      ...entries,
      { pluginId: 'builtin:ch', key: 'channel:b', id: 'channel:b', label: 'B', text: 'Rule B' },
    ]
    const afterChannelChange = builder.build()
    expect(afterChannelChange).toContain('Rule A')
    expect(afterChannelChange).toContain('Rule B')
    expect(afterChannelChange).toContain('Frozen thought v1')
    expect(afterChannelChange).not.toContain('Disk thought v2')

    // Toggling channelProgressEnabled also updates only CHANNELS.
    builder.setChannelProgressEnabled(true)
    const afterProgress = builder.build()
    expect(afterProgress).toContain('Frozen thought v1')
    expect(afterProgress).not.toContain('Disk thought v2')

    // Explicit refresh() reloads THINKING from disk.
    builder.refresh()
    const afterRefresh = builder.build()
    expect(afterRefresh).toContain('Disk thought v2')
  })
})

describe('PromptPrefixGate state machine', () => {
  it('locks frozen prefix with UUID epoch, stays byte-frozen across intra-epoch mutations, and dedups repeated toggles', () => {
    const dir = makeTempDir()
    let instructions: ResolvedPromptInstructionEntry[] = [
      {
        pluginId: 'builtin:tg',
        key: 'channel:tg',
        id: 'channel:tg',
        label: 'Telegram',
        text: 'Use tg: prefix.',
      },
    ]
    const { builder } = makePromptBuilder({
      dir,
      locale: 'en',
      instructions: () => instructions,
    })
    const tools = new ToolRegistry()
    tools.register(makeTool('alpha', { activityKind: 'explore' }))
    const gate = new PromptPrefixGate({ promptBuilder: builder, tools, scopeLabel: 'test' })

    // Turn 1: cold lock, no delta.
    const t1 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t1.refreshed).toBe(true)
    expect(t1.deltaMessage).toBeNull()
    expect(t1.epochId).toMatch(/^[0-9a-f-]{36}$/)
    expect(t1.toolDefs.map((d) => d.name)).toEqual(['alpha'])

    // Retry / second call with no changes: 0 diff, identical frozen prefix.
    const t2 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t2.refreshed).toBe(false)
    expect(t2.deltaMessage).toBeNull()
    expect(t2.epochId).toBe(t1.epochId)
    expect(t2.systemPrompt).toBe(t1.systemPrompt)
    expect(t2.toolsHash).toBe(t1.toolsHash)
    expect(t2.promptHash).toBe(t1.promptHash)

    // Idle round-trip toggle between turns (add beta then remove beta before next turn) -> 0 messages!
    tools.register(makeTool('beta'), { tier: 1, ownerId: 'builtin:beta' })
    tools.unregister('beta')
    const t3 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t3.deltaMessage).toBeNull()

    // Add mid-epoch tool `beta` with activityKind -> frozen prefix unchanged, delta emits compact JSON without activityKind.
    tools.register(
      makeTool('beta', {
        activityKind: 'explore',
        description: 'Search beta',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'integer', default: 5, minimum: 1 } },
          required: ['limit'],
        },
      }),
      { tier: 1, ownerId: 'builtin:beta' },
    )
    const t4 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t4.systemPrompt).toBe(t1.systemPrompt)
    expect(t4.toolDefs.map((d) => d.name)).toEqual(['alpha'])
    expect(t4.toolsHash).toBe(t1.toolsHash)
    expect(t4.deltaMessage).not.toBeNull()
    expect(t4.deltaMessage!.source).toBe('capability_change')
    expect(t4.deltaMessage!.prefix_epoch_id).toBe(t1.epochId)
    expect(t4.deltaMessage!.capability_delta?.added_tools).toEqual([
      {
        name: 'beta',
        description: 'Search beta',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'integer', default: 5, minimum: 1 } },
          required: ['limit'],
        },
      },
    ])
    // Compact JSON is lossless and strips internal `activityKind`.
    const t4Text = String(t4.deltaMessage!.content)
    expect(t4Text).toContain('"default":5')
    expect(t4Text).toContain('"minimum":1')
    expect(t4Text).not.toContain('activityKind')
    // Native/additive supplements omit redundant JSON when only a new tool was added.
    expect(t4.deltaMessage!.capability_delta?.native_supplement_text).toBe('')
    expect(t4.deltaMessage!.capability_delta?.additive_supplement_text).toBe('')

    // Retry idempotency: calling prepareTurnPrefix again with same live state produces null delta.
    expect(gate.prepareTurnPrefix({ modelHasVision: true }).deltaMessage).toBeNull()

    // Disable `beta` -> removed_tools + unlisted notice; re-enable same schema -> 1-line deduped notice (no repeated JSON!).
    tools.unregister('beta')
    const t5 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t5.deltaMessage!.capability_delta?.removed_tools).toEqual(['beta'])
    expect(gate.resolveFrozenDisabledTool('beta')).toContain('beta')

    tools.register(
      makeTool('beta', {
        activityKind: 'explore',
        description: 'Search beta',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'integer', default: 5, minimum: 1 } },
          required: ['limit'],
        },
      }),
      { tier: 1, ownerId: 'builtin:beta' },
    )
    const t6 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t6.deltaMessage!.capability_delta?.re_enabled_tools).toEqual(['beta'])
    expect(t6.deltaMessage!.capability_delta?.added_tools).toBeUndefined()
    expect(String(t6.deltaMessage!.content)).toContain('same tool definitions as earlier')
    expect(String(t6.deltaMessage!.content)).not.toContain('"minimum":1')

    // Disable `beta`, change its schema, then re-enable -> must emit updated definition WITHOUT contradicting "same tool definitions as earlier".
    tools.unregister('beta')
    gate.prepareTurnPrefix({ modelHasVision: true })
    tools.register(
      makeTool('beta', {
        activityKind: 'explore',
        description: 'Search beta v2',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'integer', default: 10, minimum: 1 } },
          required: ['limit'],
        },
      }),
      { tier: 1, ownerId: 'builtin:beta' },
    )
    const t6b = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t6b.deltaMessage!.capability_delta?.updated_tools?.map((t) => t.name)).toEqual(['beta'])
    expect(t6b.deltaMessage!.capability_delta?.re_enabled_tools).toBeUndefined()
    expect(String(t6b.deltaMessage!.content)).toContain('Re-enabled tools (available again): beta.')
    expect(String(t6b.deltaMessage!.content)).not.toContain('same tool definitions as earlier')
    expect(String(t6b.deltaMessage!.content)).toContain('"default":10')

    // Disable frozen tool `alpha`, then re-enable it.
    tools.unregister('alpha')
    const t7 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t7.deltaMessage!.capability_delta?.removed_tools).toEqual(['alpha'])
    expect(String(t7.deltaMessage!.content)).toContain('Even if still listed in tool schemas')
    expect(gate.resolveFrozenDisabledTool('alpha')).toContain('alpha')
    expect(gate.resolveFrozenDisabledTool('totally_unknown')).toBeNull()

    tools.register(makeTool('alpha', { activityKind: 'explore' }))
    const t8 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t8.deltaMessage!.capability_delta?.re_enabled_tools).toEqual(['alpha'])
    expect(gate.resolveFrozenDisabledTool('alpha')).toBeNull()

    // Instruction disable -> re-enable with same text -> update with new text.
    instructions = []
    const t9 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(String(t9.deltaMessage!.content)).toContain('Disabled instructions "Telegram"')

    instructions = [
      {
        pluginId: 'builtin:tg',
        key: 'channel:tg',
        id: 'channel:tg',
        label: 'Telegram',
        text: 'Use tg: prefix.',
      },
    ]
    const t10 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(String(t10.deltaMessage!.content)).toContain(
      'original [CHANNELS] rules are active again',
    )

    instructions = [
      {
        pluginId: 'builtin:tg',
        key: 'channel:tg',
        id: 'channel:tg',
        label: 'Telegram',
        text: 'Use tg: or telegram: prefix.',
      },
    ]
    const t11 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(String(t11.deltaMessage!.content)).toContain('Use tg: or telegram: prefix.')
    expect(t11.systemPrompt).toBe(t1.systemPrompt)

    // Allowed refresh rotates UUID epoch and updates real frozen prefix.
    gate.allowRefresh('compression')
    const t12 = gate.prepareTurnPrefix({ modelHasVision: true })
    expect(t12.refreshed).toBe(true)
    expect(t12.epochId).not.toBe(t1.epochId)
    expect(t12.deltaMessage).toBeNull()
    expect(t12.toolDefs.map((d) => d.name)).toEqual(['alpha', 'beta'])
    expect(t12.systemPrompt).toContain('Use tg: or telegram: prefix.')
  })

  it('handles ToolPrefixHooks (describeRuntimeState, disabledMessage), hookless schema drift, and custom instruction formatDeltaNotice', () => {
    const dir = makeTempDir()
    let mode = 'auto'
    let dynamicParamDesc = 'v1'
    let instText = 'Initial rule'

    const { builder } = makePromptBuilder({
      dir,
      locale: 'zh-CN',
      instructions: () => [
        {
          pluginId: 'local:custom',
          key: 'custom:guide',
          id: 'custom-guide',
          label: '自定义指南',
          text: instText,
          formatDeltaNotice: (delta) =>
            delta.kind === 'updated' ? `- [自定义] ${delta.label} 已更新：${delta.nextText}` : null,
        },
      ],
    })

    const tools = new ToolRegistry()
    tools.register(
      makeTool('hooked_search', {
        prefixHooks: {
          describeRuntimeState: () => `mode=${mode}`,
          disabledMessage: () => '自定义停用提示：hooked_search 已下线',
        },
      }),
    )
    const hooklessTool: Tool = {
      get definition() {
        return {
          name: 'hookless_ext',
          description: 'External dynamic tool',
          parameters: {
            type: 'object',
            properties: { x: { type: 'string', description: dynamicParamDesc } },
          },
        }
      },
      async execute() {
        return 'ok'
      },
    }
    tools.register(hooklessTool, { tier: 2, ownerId: 'local:ext' })

    const gate = new PromptPrefixGate({ promptBuilder: builder, tools })
    const t1 = gate.prepareTurnPrefix()
    expect(t1.deltaMessage).toBeNull()

    // Mutate hooked tool runtime state, hookless tool schema, and custom instruction.
    mode = 'fixed:tavily'
    dynamicParamDesc = 'v2'
    instText = 'Updated custom rule'
    const t2 = gate.prepareTurnPrefix()
    expect(t2.deltaMessage).not.toBeNull()
    const content = String(t2.deltaMessage!.content)
    expect(content).toContain('[能力更新]')
    expect(content).toContain('mode=fixed:tavily')
    expect(content).toContain('"description":"v2"')
    expect(content).toContain('- [自定义] 自定义指南 已更新：Updated custom rule')
    expect(t2.deltaMessage!.capability_delta?.updated_tools?.map((t) => t.name)).toEqual([
      'hookless_ext',
    ])
    expect(t2.deltaMessage!.capability_delta?.native_supplement_text).toContain('mode=fixed:tavily')
    expect(t2.deltaMessage!.capability_delta?.native_supplement_text).not.toContain(
      '"description":"v2"',
    )

    // Custom disabledMessage surfaces through resolveFrozenDisabledTool.
    tools.unregister('hooked_search')
    expect(gate.resolveFrozenDisabledTool('hooked_search')).toBe(
      '自定义停用提示：hooked_search 已下线',
    )
  })

  it('logs hash transitions (info on lock/changed refresh, debug on unchanged refresh, warn on tampered drift)', async () => {
    const dir = makeTempDir()
    const logFile = path.join(dir, 'prefix.log')
    const consoleLines: string[] = []
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    cleanups.push(() => resetLogging())

    const { builder } = makePromptBuilder({ dir, locale: 'en' })
    const tools = new ToolRegistry()
    tools.register(makeTool('alpha'))
    const gate = new PromptPrefixGate({ promptBuilder: builder, tools, scopeLabel: 'main' })

    const t1 = gate.prepareTurnPrefix()
    expect(
      consoleLines.some(
        (line) => line.includes('Prompt prefix locked') && line.includes(t1.toolsHash),
      ),
    ).toBe(true)

    // Refresh with no content change -> debug only (not info).
    const beforeInfoCount = consoleLines.length
    gate.allowRefresh('compression')
    gate.prepareTurnPrefix()
    expect(consoleLines.length).toBe(beforeInfoCount)

    // Refresh after tool addition -> info.
    tools.register(makeTool('beta'))
    gate.allowRefresh('manual')
    const t3 = gate.prepareTurnPrefix()
    expect(
      consoleLines.some(
        (line) => line.includes('Prompt prefix refreshed') && line.includes(t3.toolsHash),
      ),
    ).toBe(true)

    // Simulate internal tampering of frozen snapshot -> warn.
    ;(gate as unknown as { frozenSystemPrompt: string }).frozenSystemPrompt = 'TAMPERED'
    gate.prepareTurnPrefix()
    expect(consoleLines.some((line) => line.includes('Prompt prefix drift detected'))).toBe(true)

    await flushLogging()
    const fileContent = readFileSync(logFile, 'utf8')
    expect(fileContent).toContain('Prompt prefix epoch rotated with unchanged hashes')
  })

  it('supports bubble snapshot inheritance for new full bubbles and isolated fresh UUID epochs otherwise', () => {
    const dir = makeTempDir()
    const { builder } = makePromptBuilder({ dir, locale: 'en' })
    const tools = new ToolRegistry()
    tools.registerMany([makeTool('alpha'), makeTool('beta')])
    const gate = new PromptPrefixGate({ promptBuilder: builder, tools })

    const parentTurn = gate.prepareTurnPrefix({ modelHasVision: true })
    // Mutate live tools after parent froze, and record a mid-epoch added tool in parent's epoch.
    tools.register(
      makeTool('gamma', {
        prefixHooks: { disabledMessage: () => 'gamma disabled in parent epoch' },
      }),
      { tier: 1, ownerId: 'builtin:g' },
    )
    tools.register(makeTool('text_helper', { textModelOnly: true }))
    gate.prepareTurnPrefix({ modelHasVision: true })

    const scopedTools = tools.scoped({ intercepts: { beta: 'no beta in bubble' } })
    const inherited = gate.createBubbleSnapshot({
      scopedTools,
      hideIntercepted: false,
      modelHasVision: true,
      inheritParentEpoch: true,
    })
    expect(inherited.prefixEpochId).toBe(parentTurn.epochId)
    expect(inherited.systemPrompt).toBe(parentTurn.systemPrompt)
    expect(inherited.toolDefs.map((d) => d.name)).toEqual(['alpha', 'beta'])
    expect(inherited.toolsHash).toBe(parentTurn.toolsHash)
    // Mid-epoch parent tool `gamma` is tracked in frozenToolNames + disabledMessages for clean refusal if disabled mid-bubble.
    expect(inherited.frozenToolNames.has('gamma')).toBe(true)
    expect(inherited.disabledMessages.get('gamma')?.()).toBe('gamma disabled in parent epoch')

    // Different modelHasVision must NOT inherit parent's vision-filtered frozen toolset.
    const visionMismatch = gate.createBubbleSnapshot({
      scopedTools,
      hideIntercepted: false,
      modelHasVision: false,
      inheritParentEpoch: true,
    })
    expect(visionMismatch.prefixEpochId).not.toBe(parentTurn.epochId)
    expect(visionMismatch.toolDefs.map((d) => d.name)).toContain('text_helper')

    const isolated = gate.createBubbleSnapshot({
      scopedTools,
      hideIntercepted: true,
      modelHasVision: true,
      inheritParentEpoch: false,
    })
    expect(isolated.prefixEpochId).not.toBe(parentTurn.epochId)
    expect(isolated.toolDefs.map((d) => d.name)).toEqual(['alpha', 'gamma'])
  })
})

describe('AgentRuntime PromptPrefixGate integration', () => {
  it('refreshes prefix before turn on explicit manual switch_model, keeps prefix frozen on auto-fallback, and refreshes on clear/compression', async () => {
    const dir = makeTempDir()
    const { builder } = makePromptBuilder({ dir, locale: 'en' })
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())

    const seenRequests: LLMCompleteRequest[] = []
    let failPrimary = false
    const primary = new MockLLMProvider(
      'primary',
      'vision-model',
      (req) => {
        if (failPrimary) throw new Error('temporary 503')
        seenRequests.push(req)
        return {
          content: 'done',
          toolCalls: [] as ToolCall[],
          stopReason: 'end_turn' as const,
          model: req.model ?? 'vision-model',
          provider: 'primary',
          usage: { input_tokens: 10, output_tokens: 5 },
          reasoningContent: null,
        }
      },
      { supportsVision: true },
    )
    const fallback = new MockLLMProvider(
      'backup',
      'text-model',
      (req) => {
        seenRequests.push(req)
        return {
          content: 'done-fallback',
          toolCalls: [] as ToolCall[],
          stopReason: 'end_turn' as const,
          model: req.model ?? 'text-model',
          provider: 'backup',
          usage: { input_tokens: 10, output_tokens: 5 },
          reasoningContent: null,
        }
      },
      { supportsVision: false },
    )

    const brain = new Brain('primary', 'vision-model', { retryBackoffMs: 0 })
    brain.registerProvider(primary)
    brain.registerProvider(fallback)
    brain.configureFallbacks(['backup/text-model'])

    const tools = new ToolRegistry()
    tools.registerMany([
      makeTool('core_tool'),
      makeTool('vision_only', { visionModelOnly: true }),
      makeTool('text_only', { textModelOnly: true }),
    ])

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      systemPromptBuilder: builder,
      enforceToolRequired: false,
      autoRecallEnabled: false,
    })
    cleanups.push(() => runtime.close())

    // Turn 1: primary vision model locks epoch 1 with `core_tool` + `vision_only`.
    runtime.enqueue({ sender_id: 'u1', content: 'turn 1', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    expect(seenRequests).toHaveLength(1)
    const epoch1 = seenRequests[0]!.prefixEpochId
    expect(epoch1).toBeTruthy()
    expect(seenRequests[0]!.tools?.map((t) => t.name)).toEqual(['core_tool', 'vision_only'])

    // Add a new tool mid-epoch + trigger temporary auto-fallback -> prefix stays FROZEN (same epoch1!).
    tools.register(makeTool('late_plugin'), { tier: 1, ownerId: 'builtin:late' })
    failPrimary = true
    runtime.enqueue({
      sender_id: 'u1',
      content: 'turn 2 fallback',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()
    expect(seenRequests).toHaveLength(2)
    expect(seenRequests[1]!.prefixEpochId).toBe(epoch1)
    expect(seenRequests[1]!.tools?.map((t) => t.name)).toEqual(['core_tool', 'vision_only'])

    // Explicit manual switch_model to text-only model -> refreshes BEFORE turn 3, recomputing vision tools!
    failPrimary = false
    brain.switchModel('backup', 'text-model')
    runtime.enqueue({
      sender_id: 'u1',
      content: 'turn 3 manual switch',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()
    expect(seenRequests).toHaveLength(3)
    const epoch2 = seenRequests[2]!.prefixEpochId
    expect(epoch2).not.toBe(epoch1)
    expect(seenRequests[2]!.tools?.map((t) => t.name)).toEqual([
      'core_tool',
      'text_only',
      'late_plugin',
    ])

    // ShortTermMemory.clear() triggers onContextReset -> refreshes to epoch 3 on next turn.
    tools.register(makeTool('after_clear'), { tier: 1, ownerId: 'builtin:ac' })
    runtime.shortTerm.clear()
    runtime.enqueue({
      sender_id: 'u1',
      content: 'turn 4 after clear',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()
    expect(seenRequests).toHaveLength(4)
    expect(seenRequests[3]!.prefixEpochId).not.toBe(epoch2)
    expect(seenRequests[3]!.tools?.map((t) => t.name)).toEqual([
      'core_tool',
      'text_only',
      'after_clear',
      'late_plugin',
    ])
  })

  it('intercepts calls to tools unregistered mid-epoch via resolveFrozenDisabledTool in active locale', async () => {
    const dir = makeTempDir()
    const { builder } = makePromptBuilder({ dir, locale: 'zh-CN' })
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())

    let turn = 0
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        turn += 1
        if (turn === 2) {
          return {
            content: '',
            toolCalls: [{ id: 'call_removed', name: 'temp_tool', arguments: {} }],
            stopReason: 'tool_use' as const,
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 5 },
            reasoningContent: null,
          }
        }
        return 'ok'
      }),
    )

    const tools = new ToolRegistry()
    tools.register(
      makeTool('temp_tool', {
        prefixHooks: { disabledMessage: () => 'temp_tool 已被管理员停用' },
      }),
    )
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      systemPromptBuilder: builder,
      enforceToolRequired: false,
      autoRecallEnabled: false,
    })
    cleanups.push(() => runtime.close())

    await withLocale('zh-CN', async () => {
      runtime.enqueue({ sender_id: 'u1', content: 't1', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
      tools.unregister('temp_tool')
      runtime.enqueue({ sender_id: 'u1', content: 't2', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
    })

    const toolResult = runtime.shortTerm.all().find((m) => m.role === 'tool')
    expect(toolResult?.content).toBe('temp_tool 已被管理员停用')
  })
})
