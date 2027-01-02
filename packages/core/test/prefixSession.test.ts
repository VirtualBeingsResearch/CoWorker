import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  BubbleStore,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  PrefixSession,
  ShortTermMemory,
  SubconsciousMode,
  SubconsciousScheduler,
  SystemPromptBuilder,
  ToolRegistry,
  configureLogging,
  formatCapabilityDelta,
  resetLogging,
  type LLMCompleteRequest,
  type ResolvedPromptInstructionEntry,
  type Tool,
} from '../src/index.js'

const tempDirs: string[] = []

afterEach(() => {
  resetLogging()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = 'coworker-prefix-session-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTool(
  name: string,
  options: {
    description?: string
    paramName?: string
    visionModelOnly?: boolean
    textModelOnly?: boolean
    runtimeState?: () => string | null
  } = {},
): Tool {
  const param = options.paramName ?? 'input'
  return {
    ...(options.visionModelOnly ? { visionModelOnly: true } : {}),
    ...(options.textModelOnly ? { textModelOnly: true } : {}),
    ...(options.runtimeState ? { runtimeState: options.runtimeState } : {}),
    definition: {
      name,
      description: options.description ?? `Tool ${name}`,
      parameters: {
        type: 'object',
        properties: {
          [param]: { type: 'string', description: `Parameter ${param}` },
        },
        required: [param],
      },
    },
    async execute() {
      return `ok:${name}`
    },
  }
}

function createBuilder(options: {
  locale?: 'zh-CN' | 'en'
  entries: () => ResolvedPromptInstructionEntry[]
  thinkingText?: string
  channelProgressEnabled?: boolean
}): { builder: SystemPromptBuilder; thinkingPath: string } {
  const dir = makeTempDir()
  const identityDir = path.join(dir, 'identity')
  mkdirSync(identityDir, { recursive: true })
  const identity = new Identity(identityDir)
  identity.load()
  const thinkingPath = path.join(dir, 'thinking.md')
  writeFileSync(thinkingPath, options.thinkingText ?? 'initial thoughts', 'utf8')
  const builder = new SystemPromptBuilder({
    identity,
    thinkingPath,
    locale: options.locale ?? 'en',
    promptInstructionEntries: options.entries,
    channelProgressEnabled: options.channelProgressEnabled ?? false,
  })
  return { builder, thinkingPath }
}

describe('Stateless SystemPromptBuilder.buildDocument()', () => {
  it('synthesizes core:channel_progress once and reflects live disk/instruction changes without stale caches', () => {
    let entries: ResolvedPromptInstructionEntry[] = [
      { pluginId: 'builtin:tg', key: 'telegram:guide', id: 'tg', label: 'Telegram', text: 'TG v1' },
    ]
    const { builder, thinkingPath } = createBuilder({
      entries: () => entries,
      thinkingText: 'thought-v1',
      channelProgressEnabled: false,
    })

    const doc1 = builder.buildDocument()
    expect(doc1.prompt).toContain('thought-v1')
    expect(doc1.prompt).toContain('TG v1')
    expect(doc1.instructions.map((e) => e.key)).toEqual(['telegram:guide'])

    builder.setChannelProgressEnabled(true)
    writeFileSync(thinkingPath, 'thought-v2', 'utf8')
    entries = [
      { pluginId: 'builtin:tg', key: 'telegram:guide', id: 'tg', label: 'Telegram', text: 'TG v2' },
    ]

    const doc2 = builder.buildDocument()
    expect(doc2.prompt).toContain('thought-v2')
    expect(doc2.prompt).toContain('TG v2')
    expect(doc2.instructions.map((e) => e.key)).toEqual(['telegram:guide', 'core:channel_progress'])
    expect(doc2.sections['CHANNELS']).toContain(doc2.instructions[1]!.text)
  })
})

describe('PrefixSession steady-state diffing, [TOOL_STATE], and pure semantic CapabilityDelta', () => {
  it('freezes (systemPrompt + [TOOL_STATE], tools[]) across dynamic mutations, handles runtimeState errors safely, and projects all 3 wire modes cleanly', () => {
    let searchState = 'strategy=auto, available backends: tavily, ddgs'
    let throwState = false
    let instructions: ResolvedPromptInstructionEntry[] = [
      {
        pluginId: 'builtin:tg',
        key: 'telegram:guide',
        id: 'tg',
        label: 'Telegram',
        text: 'Use tg: prefix.',
      },
    ]
    const { builder } = createBuilder({ locale: 'en', entries: () => instructions })

    const tools = new ToolRegistry()
    tools.register(makeTool('core_alpha'))
    tools.register(
      makeTool('search_web', {
        runtimeState: () => {
          if (throwState) throw new Error('transient config error')
          return searchState
        },
      }),
      { tier: 1, ownerId: 'builtin:web' },
    )

    const session = new PrefixSession({
      promptBuilder: builder,
      tools,
      scopeLabel: 'test-main',
    })

    // Turn 1: locks epoch, embeds [TOOL_STATE] at the tail of systemPrompt.
    const t1 = session.prepareTurn()
    expect(t1.refreshed).toBe(true)
    expect(t1.deltaMessage).toBeNull()
    expect(t1.systemPrompt).toContain('[TOOL_STATE]')
    expect(t1.systemPrompt).toContain(
      '- search_web: strategy=auto, available backends: tavily, ddgs',
    )

    // Turn 2: no-op -> 0 delta, byte-identical prefix.
    const t2 = session.prepareTurn()
    expect(t2.refreshed).toBe(false)
    expect(t2.deltaMessage).toBeNull()
    expect(t2.systemPrompt).toBe(t1.systemPrompt)
    expect(t2.epochId).toBe(t1.epochId)

    // Turn 3: transient runtimeState() throw preserves prior state -> 0 spurious delta!
    throwState = true
    const t3 = session.prepareTurn()
    expect(t3.deltaMessage).toBeNull()
    // Recovery with same state also emits 0 spurious delta!
    throwState = false
    const t3b = session.prepareTurn()
    expect(t3b.deltaMessage).toBeNull()

    // Turn 4: hot config update -> pure context_changes(tool_state), zero tool schema mutation!
    searchState = 'strategy=fixed (pinned bocha), available backends: bocha, ddgs'
    const t4 = session.prepareTurn()
    expect(t4.systemPrompt).toBe(t1.systemPrompt)
    expect(t4.deltaMessage).not.toBeNull()
    expect(t4.deltaMessage!.capability_delta).toEqual({
      context_changes: [
        {
          kind: 'tool_state',
          action: 'updated',
          key: 'search_web',
          label: 'search_web',
          text: searchState,
          in_frozen_prefix: true,
        },
      ],
    })
    // Pure semantic projection works identically across changes / additions / text_fallback.
    const frozenNames = new Set(t1.toolDefs.map((d) => d.name))
    expect(
      formatCapabilityDelta(t4.deltaMessage!.capability_delta!, 'changes', 'en', frozenNames),
    ).toContain(searchState)

    // Turn 5: enable brand-new tool WITH runtimeState mid-epoch -> emits BOTH added_tools AND tool_state!
    tools.register(
      makeTool('new_plugin_tool', {
        runtimeState: () => 'limit=50',
      }),
      { tier: 2, ownerId: 'local:plug' },
    )
    const t5 = session.prepareTurn()
    expect(t5.deltaMessage!.capability_delta?.added_tools?.map((t) => t.name)).toEqual([
      'new_plugin_tool',
    ])
    expect(t5.deltaMessage!.capability_delta?.context_changes).toEqual([
      {
        kind: 'tool_state',
        action: 'added',
        key: 'new_plugin_tool',
        label: 'new_plugin_tool',
        text: 'limit=50',
        in_frozen_prefix: false,
      },
    ])
    // In `changes` mode, tool schema JSON is omitted (handled natively), while `tool_state` IS kept!
    const changesText = formatCapabilityDelta(
      t5.deltaMessage!.capability_delta!,
      'changes',
      'en',
      frozenNames,
    )
    expect(changesText).toContain('limit=50')
    expect(changesText).not.toContain('"parameters"')

    // Turn 6: disable non-frozen `new_plugin_tool` -> removed_tools only (no noisy tool_state removed).
    tools.unregister('new_plugin_tool')
    const t6 = session.prepareTurn()
    expect(t6.deltaMessage!.capability_delta).toEqual({
      removed_tools: ['new_plugin_tool'],
    })
    expect(session.resolveDisabledTool('new_plugin_tool')).toContain('new_plugin_tool')

    // Turn 7: re-enable `new_plugin_tool` with MODIFIED schema AND modified runtimeState!
    tools.register(
      makeTool('new_plugin_tool', {
        description: 'Tool new_plugin_tool v2',
        paramName: 'query_v2',
        runtimeState: () => 'limit=100',
      }),
      { tier: 2, ownerId: 'local:plug' },
    )
    const t7 = session.prepareTurn()
    expect(t7.deltaMessage!.capability_delta?.updated_tools?.map((t) => t.name)).toEqual([
      'new_plugin_tool',
    ])
    expect(t7.deltaMessage!.capability_delta?.re_enabled_tools).toEqual(['new_plugin_tool'])
    // Plain re-enabled wording (never contradicts the updated schema with "same definitions as earlier").
    expect(String(t7.deltaMessage!.content)).not.toContain('same tool definitions as earlier')
    expect(String(t7.deltaMessage!.content)).toContain('query_v2')
    expect(String(t7.deltaMessage!.content)).toContain('limit=100')

    // Turn 8: disable then re-enable instruction with unchanged text -> references frozen [CHANNELS] without repeating body.
    instructions = []
    const t8 = session.prepareTurn()
    expect(t8.deltaMessage!.capability_delta?.context_changes).toEqual([
      expect.objectContaining({
        kind: 'instruction',
        action: 'removed',
        key: 'telegram:guide',
        in_frozen_prefix: true,
      }),
    ])
    instructions = [
      {
        pluginId: 'builtin:tg',
        key: 'telegram:guide',
        id: 'tg',
        label: 'Telegram',
        text: 'Use tg: prefix.',
      },
    ]
    const t9 = session.prepareTurn()
    expect(t9.deltaMessage!.capability_delta?.context_changes).toEqual([
      expect.objectContaining({
        kind: 'instruction',
        action: 're_enabled',
        key: 'telegram:guide',
        in_frozen_prefix: true,
      }),
    ])
    expect(String(t9.deltaMessage!.content)).not.toContain('Use tg: prefix.')
  })

  it('queues external refreshes until turn boundary so mid-turn disabled-tool resolution and synchronous bubble forks never break', () => {
    const { builder } = createBuilder({ locale: 'en', entries: () => [] })
    const tools = new ToolRegistry()
    tools.register(makeTool('alpha'))
    tools.register(makeTool('beta'))

    const session = new PrefixSession({ promptBuilder: builder, tools, scopeLabel: 'main' })
    const t1 = session.prepareTurn()

    // Mid-turn: disable beta AND queue a manual refresh!
    tools.unregister('beta')
    session.requestRefresh('manual')

    // Active epoch is STILL intact mid-turn!
    expect(session.currentEpochId).toBe(t1.epochId)
    expect(session.currentFrozenSystemPrompt()).toBe(t1.systemPrompt)
    expect(session.resolveDisabledTool('beta')).toContain('beta')

    // Synchronous CoW fork for a full bubble STILL captures t1's exact epoch!
    const bubbleSession = session.forkForBubble({
      tools: tools.scoped(),
      inheritParentEpoch: true,
      scopeLabel: 'bubble:b1',
    })

    // Next main turn consumes the queued refresh and rotates to a new epoch (beta gone).
    const t2 = session.prepareTurn()
    expect(t2.refreshed).toBe(true)
    expect(t2.epochId).not.toBe(t1.epochId)
    expect(t2.toolDefs.map((d) => d.name)).toEqual(['alpha'])

    // Even AFTER main rotated, the synchronously forked bubble STILL starts on t1's exact epoch!
    const b1 = bubbleSession.prepareTurn()
    expect(b1.refreshed).toBe(false)
    expect(b1.epochId).toBe(t1.epochId)
    expect(b1.systemPrompt).toBe(t1.systemPrompt)
    expect(b1.toolDefs.map((d) => d.name)).toEqual(['alpha', 'beta'])
  })

  it('persists and restores PrefixEpoch via ShortTermMemory across restart and auto-rotates on locale or vision mismatch', () => {
    const dir = makeTempDir('coworker-epoch-persist-')
    const snapPath = path.join(dir, 'short_term_snapshot.json')
    const { builder } = createBuilder({ locale: 'en', entries: () => [] })
    const tools = new ToolRegistry()
    tools.register(makeTool('core_a', { runtimeState: () => 'v1' }))

    const stm1 = new ShortTermMemory(snapPath)
    const session1 = new PrefixSession({
      promptBuilder: builder,
      tools,
      onEpochChange: (epoch) => stm1.setPrefixEpoch(epoch),
    })
    const t1 = session1.prepareTurn({ modelHasVision: true })
    stm1.append({ role: 'user', content: 'hello' })

    // Reopen snapshot in a fresh process -> restores pure JSON epoch verbatim!
    const stm2 = new ShortTermMemory(snapPath)
    const saved = stm2.getPrefixEpoch()
    expect(saved).not.toBeNull()
    expect(saved!.id).toBe(t1.epochId)

    const session2 = new PrefixSession({
      promptBuilder: builder,
      tools,
      initialEpoch: saved,
      onEpochChange: (epoch) => stm2.setPrefixEpoch(epoch),
    })
    const t2 = session2.prepareTurn({ modelHasVision: true })
    expect(t2.refreshed).toBe(false)
    expect(t2.epochId).toBe(t1.epochId)
    expect(t2.systemPrompt).toBe(t1.systemPrompt)

    // Vision capability change across restart -> automatically rotates to a fresh epoch.
    const t3 = session2.prepareTurn({ modelHasVision: false })
    expect(t3.refreshed).toBe(true)
    expect(t3.epochId).not.toBe(t1.epochId)
  })

  it('rejects corrupted persisted snapshots on hash mismatch and emits bilingual cleared notices when runtimeState becomes null', () => {
    const { builder } = createBuilder({ locale: 'en', entries: () => [] })
    const tools = new ToolRegistry()
    let mode: string | null = 'mode=strict'
    tools.register(makeTool('guard_tool', { runtimeState: () => mode }))

    const session = new PrefixSession({ promptBuilder: builder, tools })
    const t1 = session.prepareTurn({ modelHasVision: true })
    expect(t1.systemPrompt).toContain('- guard_tool: mode=strict')

    // Corrupted snapshot with tampered system_prompt vs prompt_hash is rejected cleanly.
    const snap = session.exportSnapshot()!
    const corrupted = { ...snap, system_prompt: `${snap.system_prompt}\nTAMPERED` }
    const healingSession = new PrefixSession({
      promptBuilder: builder,
      tools,
      initialEpoch: corrupted,
    })
    expect(healingSession.currentEpochId).toBeNull()
    const healed = healingSession.prepareTurn({ modelHasVision: true })
    expect(healed.refreshed).toBe(true)
    expect(healed.epochId).not.toBe(t1.epochId)

    // runtimeState transitioning non-null -> null emits `action: 'removed'` and bilingual cleared copy.
    mode = null
    const t2 = session.prepareTurn({ modelHasVision: true })
    expect(t2.deltaMessage).not.toBeNull()
    const clearedDelta = t2.deltaMessage!.capability_delta!
    expect(clearedDelta.context_changes).toEqual([
      expect.objectContaining({
        kind: 'tool_state',
        action: 'removed',
        key: 'guard_tool',
        in_frozen_prefix: true,
      }),
    ])
    expect(formatCapabilityDelta(clearedDelta, 'changes', 'en')).toContain(
      'Runtime config override for guard_tool has been cleared',
    )
    expect(formatCapabilityDelta(clearedDelta, 'changes', 'zh-CN')).toContain(
      '工具 guard_tool 的运行时配置已清除',
    )

    // Transitioning null -> identical previous string re-announces because the model was told it cleared.
    mode = 'mode=strict'
    const t3 = session.prepareTurn({ modelHasVision: true })
    expect(t3.deltaMessage?.capability_delta?.context_changes).toEqual([
      expect.objectContaining({
        kind: 'tool_state',
        action: 'updated',
        key: 'guard_tool',
        text: 'mode=strict',
      }),
    ])
  })
})

describe('AgentRuntime turn coordinator integration', () => {
  it('rotates epoch & recomputes vision tools on the SAME turn when explicit switch_model interrupts an in-flight call, preserves warm prefix on auto-fallback, and logs accurate reset reasons', async () => {
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()

    const { builder } = createBuilder({ locale: 'en', entries: () => [] })
    const tools = new ToolRegistry()
    tools.register(makeTool('core_ping'))
    tools.register(makeTool('text_only_vision_helper', { textModelOnly: true }))

    const requests: Array<{ provider: string; req: LLMCompleteRequest }> = []
    let failPrimary = false
    let interruptOnce = false

    const brain = new Brain('primary', 'v1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider(
        'primary',
        'v1',
        async (req) => {
          requests.push({ provider: 'primary', req })
          if (interruptOnce) {
            interruptOnce = false
            // Simulate external explicit switch_model (e.g. admin API) while primary call is in flight!
            queueMicrotask(() => brain.switchModel('textonly', 't1'))
            return await new Promise<string>((_resolve, reject) => {
              req.signal?.addEventListener(
                'abort',
                () => reject(req.signal?.reason ?? new Error('aborted')),
                { once: true },
              )
            })
          }
          if (failPrimary) {
            throw new Error('HTTP 503 temporary outage')
          }
          return 'ok-primary'
        },
        { supportsVision: true },
      ),
    )
    brain.registerProvider(
      new MockLLMProvider(
        'backup',
        'b1',
        (req) => {
          requests.push({ provider: 'backup', req })
          return 'ok-backup'
        },
        { supportsVision: true },
      ),
    )
    brain.registerProvider(
      new MockLLMProvider(
        'textonly',
        't1',
        (req) => {
          requests.push({ provider: 'textonly', req })
          return 'ok-textonly'
        },
        { supportsVision: false },
      ),
    )
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })

    const logs: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => logs.push(line),
    })

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      systemPromptBuilder: builder,
      enforceToolRequired: false,
      autoRecallEnabled: false,
    })

    try {
      // Turn 1: primary (vision=true) -> locks epoch 1 without text_only_vision_helper.
      runtime.enqueue({ sender_id: 'u1', content: 't1', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
      const epoch1 = requests[0]!.req.prefixEpochId!
      expect(requests[0]!.req.tools?.map((t) => t.name)).toEqual(['core_ping'])

      // Turn 2: automatic fallback to backup -> preserves warm primary epoch 1!
      failPrimary = true
      runtime.enqueue({ sender_id: 'u1', content: 't2', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
      const backupCall = requests.find((r) => r.provider === 'backup')!
      expect(backupCall.req.prefixEpochId).toBe(epoch1)

      // Turn 3: still running on backup -> announces automatic fallback while keeping warm epoch 1!
      runtime.enqueue({ sender_id: 'u1', content: 't3', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
      const backupCall2 = requests[requests.length - 1]!
      expect(backupCall2.provider).toBe('backup')
      expect(backupCall2.req.prefixEpochId).toBe(epoch1)

      // Turn 4: explicit manual switch back to primary -> rotates to epoch 2!
      failPrimary = false
      brain.switchModel('primary', 'v1')
      runtime.enqueue({ sender_id: 'u1', content: 't4', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
      const epoch2 = requests[requests.length - 1]!.req.prefixEpochId!
      expect(epoch2).not.toBe(epoch1)

      // Turn 5: explicit switch_model interrupts an in-flight call -> rotates to epoch 3 & recomputes vision tools on SAME turn!
      interruptOnce = true
      runtime.enqueue({
        sender_id: 'u1',
        content: 't5-inflight-switch',
        conversation_id: null,
        source: 'rest',
      })
      const reply = await runtime.stepOnce()
      expect(reply).toBe('ok-textonly')
      // The interrupted turn immediately rotated to epoch 3 AND recomputed vision tools on the SAME turn!
      const textOnlyCall = requests.find((r) => r.provider === 'textonly')!
      expect(textOnlyCall.req.prefixEpochId).not.toBe(epoch2)
      expect(textOnlyCall.req.tools?.map((t) => t.name)).toEqual([
        'core_ping',
        'text_only_vision_helper',
      ])

      // Turn 5: ShortTermMemory.resetForRecovery() logs `reason=recovery` (not `reason=clear`)!
      tools.register(makeTool('after_recovery'))
      runtime.shortTerm.resetForRecovery()
      runtime.enqueue({ sender_id: 'u1', content: 't5', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
      expect(logs.some((line) => line.includes('reason=recovery'))).toBe(true)

      // Turn 6: ShortTermMemory.clear() logs `reason=clear`!
      tools.register(makeTool('after_clear'))
      runtime.shortTerm.clear()
      runtime.enqueue({ sender_id: 'u1', content: 't6', conversation_id: null, source: 'rest' })
      await runtime.stepOnce()
      expect(logs.some((line) => line.includes('reason=clear'))).toBe(true)
    } finally {
      runtime.close()
      memory.close()
    }
  })

  it('invalidates persisted prefix epoch on refreshSystemPrompt() or offline static prompt edits while staying warm across thinking.md changes', async () => {
    const dir = makeTempDir('coworker-restart-freshness-')
    const snapPath = path.join(dir, 'short_term_snapshot.json')
    const identityDir = path.join(dir, 'identity')
    const thinkingPath = path.join(dir, 'thinking.md')
    mkdirSync(identityDir, { recursive: true })
    writeFileSync(path.join(identityDir, 'name.txt'), 'Alice', 'utf8')
    writeFileSync(path.join(identityDir, 'personality.md'), 'Initial persona.', 'utf8')
    writeFileSync(thinkingPath, 'initial thoughts', 'utf8')

    const makeRuntime = (captured: LLMCompleteRequest[]) => {
      const memory = new MemoryEngine({
        store: new InMemoryMemoryStore(),
        embedder: new NoopEmbedder(),
      })
      const identity = new Identity(identityDir)
      identity.load({ silent: true, ensureDir: false })
      const builder = new SystemPromptBuilder({
        identity,
        thinkingPath,
        locale: 'en',
        promptInstructionEntries: () => [],
      })
      const tools = new ToolRegistry()
      tools.register(makeTool('core_ping'))
      const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
      brain.registerProvider(
        new MockLLMProvider('mock', 'm1', (req) => {
          captured.push(req)
          return 'ok'
        }),
      )
      const runtime = new AgentRuntime({
        brain,
        memory,
        tools,
        systemPromptBuilder: builder,
        shortTermDbPath: snapPath,
        enforceToolRequired: false,
        autoRecallEnabled: false,
      })
      return { runtime, memory }
    }

    // Boot 1: lock epoch 1 and persist snapshot.
    const reqs1: LLMCompleteRequest[] = []
    const boot1 = makeRuntime(reqs1)
    await boot1.memory.init()
    boot1.runtime.enqueue({ sender_id: 'u1', content: 'hi', conversation_id: null, source: 'rest' })
    await boot1.runtime.stepOnce()
    const epoch1 = reqs1[0]!.prefixEpochId!
    const prompt1 = reqs1[0]!.systemPrompt!
    expect(prompt1).toContain('Initial persona.')
    boot1.runtime.close()
    boot1.memory.close()

    // Boot 2: only `thinking.md` changed while offline -> static_prompt_hash still matches -> warm cache hit!
    writeFileSync(thinkingPath, 'updated model thoughts', 'utf8')
    const reqs2: LLMCompleteRequest[] = []
    const boot2 = makeRuntime(reqs2)
    await boot2.memory.init()
    boot2.runtime.enqueue({
      sender_id: 'u1',
      content: 'hi2',
      conversation_id: null,
      source: 'rest',
    })
    await boot2.runtime.stepOnce()
    expect(reqs2[0]!.prefixEpochId).toBe(epoch1)
    expect(reqs2[0]!.systemPrompt).toBe(prompt1)

    // Calling refreshSystemPrompt() keeps in-memory epoch intact for any in-flight turn
    // while clearing the persisted snapshot so an immediate restart rotates cleanly.
    expect(boot2.runtime.prefixSession!.currentEpochId).toBe(epoch1)
    boot2.runtime.refreshSystemPrompt()
    expect(boot2.runtime.prefixSession!.currentEpochId).toBe(epoch1)
    expect(boot2.runtime.shortTerm.getPrefixEpoch()).toBeNull()
    boot2.runtime.close()
    boot2.memory.close()

    // Boot 3: restarts after refreshSystemPrompt() -> rotates to epoch 2!
    const reqs3: LLMCompleteRequest[] = []
    const boot3 = makeRuntime(reqs3)
    await boot3.memory.init()
    boot3.runtime.enqueue({
      sender_id: 'u1',
      content: 'hi3',
      conversation_id: null,
      source: 'rest',
    })
    await boot3.runtime.stepOnce()
    const epoch2 = reqs3[0]!.prefixEpochId!
    expect(epoch2).not.toBe(epoch1)
    expect(reqs3[0]!.systemPrompt).toContain('updated model thoughts')
    boot3.runtime.close()
    boot3.memory.close()

    // Boot 4: offline edit to identity personality.md without calling refreshSystemPrompt() ->
    // static_prompt_hash mismatch auto-rotates to epoch 3!
    writeFileSync(path.join(identityDir, 'personality.md'), 'Updated offline persona.', 'utf8')
    const reqs4: LLMCompleteRequest[] = []
    const boot4 = makeRuntime(reqs4)
    await boot4.memory.init()
    boot4.runtime.enqueue({
      sender_id: 'u1',
      content: 'hi4',
      conversation_id: null,
      source: 'rest',
    })
    await boot4.runtime.stepOnce()
    expect(reqs4[0]!.prefixEpochId).not.toBe(epoch2)
    expect(reqs4[0]!.systemPrompt).toContain('Updated offline persona.')
    boot4.runtime.close()
    boot4.memory.close()
  })

  it('CoW-inherits parent PrefixEpoch in non-fresh_start subconscious bubbles while isolating fresh_start modes', async () => {
    const dir = makeTempDir('coworker-subconscious-epoch-')
    const { builder } = createBuilder({ locale: 'en', entries: () => [] })
    const tools = new ToolRegistry()
    tools.register(makeTool('core_ping'))

    const mainReqs: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        mainReqs.push(req)
        return 'done'
      }),
    )

    const parentSession = new PrefixSession({ promptBuilder: builder, tools, scopeLabel: 'main' })
    const mainTurn1 = parentSession.prepareTurn({ modelHasVision: true })

    // Mutate live tools mid-epoch (adding a plugin tool): parent's frozen epoch still has only `core_ping`.
    tools.register(makeTool('late_plugin_tool'), { tier: 1, ownerId: 'builtin:late' })

    const store = new BubbleStore({ stateDir: path.join(dir, 'bubbles') })
    const inbox = new InboxWatcher()
    const scheduler = new SubconsciousScheduler({
      bubbleStore: store,
      brain,
      toolRegistry: tools,
      promptBuilder: builder,
      inbox,
      logsDir: path.join(dir, 'logs'),
      prefixSession: parentSession,
      thinking: false,
      summarizeBeforeCompress: false,
    })

    const fullMode = new SubconsciousMode({
      name: 'reflect_full',
      body: 'Reflect on context',
      freshStart: false,
      maxCycles: 1,
    })
    const freshMode = new SubconsciousMode({
      name: 'reflect_fresh',
      body: 'Reflect fresh',
      freshStart: true,
      maxCycles: 1,
    })

    const forkedContext = [{ role: 'user' as const, content: 'main history' }]
    expect(await scheduler.spawn(fullMode, forkedContext)).toBe(true)
    const fullBubble = store.listAll().find((b) => b.mode === 'reflect_full')!
    await fullBubble.promise

    const fullReq = mainReqs[0]!
    expect(fullReq.prefixEpochId).toBe(mainTurn1.epochId)
    expect(fullReq.systemPrompt).toBe(mainTurn1.systemPrompt)
    expect(fullReq.tools?.map((t) => t.name)).toEqual(['core_ping'])

    // Clear captured requests (autoSummarize may also issue a tool-less summary call on maxCycles)
    // so index 0 below is guaranteed to be `freshMode`'s turn 1.
    mainReqs.length = 0
    expect(await scheduler.spawn(freshMode, forkedContext)).toBe(true)
    const freshBubble = store.listAll().find((b) => b.mode === 'reflect_fresh')!
    await freshBubble.promise

    const freshReq = mainReqs[0]!
    expect(freshReq.prefixEpochId).not.toBe(mainTurn1.epochId)
    const freshToolNames = freshReq.tools?.map((t) => t.name) ?? []
    expect(freshToolNames).toContain('core_ping')
    expect(freshToolNames).toContain('late_plugin_tool')
    expect(freshToolNames.indexOf('core_ping')).toBeLessThan(
      freshToolNames.indexOf('late_plugin_tool'),
    )
  })
})
