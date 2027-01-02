import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  BubbleManager,
  Identity,
  MockLLMProvider,
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  SpriteManager,
  SystemPromptBuilder,
  TOOL_SERVICE,
  ToolRegistry,
  ToolScopeRegistry,
  createBubbleTools,
  createCoreProvider,
  type LLMCompleteRequest,
  type Tool,
} from '@coworker/core'
import { createI18nProvider } from '@coworker/i18n'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import { PLUGIN_API_VERSION, type CoworkerPlugin, type PluginLogger } from '@coworker/plugin-sdk'
import { resolvePromptInstructionEntries } from '../src/plugins/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function silentLogger(): PluginLogger {
  const logger: PluginLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  }
  return logger
}

function makeTempDir(prefix = 'coworker-prefix-e2e-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  return dir
}

function makeDummyTool(name: string, options: { state?: () => string } = {}): Tool {
  return {
    ...(options.state ? { runtimeState: options.state } : {}),
    definition: {
      name,
      description: `Tool ${name}`,
      parameters: { type: 'object', properties: {} },
    },
    async execute() {
      return `ran:${name}`
    },
  }
}

function makeAsyncPlugin(options: {
  id: string
  trustTier: 'builtin' | 'local'
  delayMs: number
  toolNames: string[]
  instruction?: { key: string; label: string; text: () => string }
  getState?: () => string
}): CoworkerPlugin {
  return {
    manifest: {
      id: options.id,
      version: '1.0.0',
      apiVersion: PLUGIN_API_VERSION,
      trustTier: options.trustTier,
      target: 'node',
      displayName: options.id,
      requires: [TOOL_SERVICE.id],
      defaultEnabled: true,
    },
    async apply(ctx) {
      if (options.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs))
      }
      const tools = ctx.services.require(TOOL_SERVICE)
      tools.registerScopedFactory?.(() => ({
        tools: options.toolNames.map((name) => makeDummyTool(name, { state: options.getState })),
      }))
      if (options.instruction) {
        const inst = options.instruction
        ctx.extensionPoints.contribute(
          PROMPT_INSTRUCTIONS_EXTENSION_POINT,
          { id: inst.key, label: inst.label, resolve: inst.text },
          { key: inst.key },
        )
      }
    },
  }
}

describe('plugin prompt-prefix stability end-to-end', () => {
  it('produces byte-identical tool order across staggered async startup races and across sprite boot vs runtime creation', async () => {
    const runBoot = async (delaySlowMs: number, delayFastMs: number) => {
      const dir = makeTempDir()
      const registry = new ToolRegistry()
      registry.register(makeDummyTool('core_z'))
      registry.register(makeDummyTool('core_a'))
      const scopes = new ToolScopeRegistry()
      const mainScope = scopes.openScope({ kind: 'main', scopeId: 'main' }, registry)
      cleanups.push(() => mainScope.dispose())

      const host = new CoworkerPluginHost({ logger: silentLogger() })
      host.register(createCoreProvider({ toolRegistry: registry, toolScopes: scopes }))
      host.register(createI18nProvider())
      host.register(
        makeAsyncPlugin({
          id: 'builtin:alpha',
          trustTier: 'builtin',
          delayMs: delaySlowMs,
          toolNames: ['alpha_b', 'alpha_a'],
        }),
      )
      host.register(
        makeAsyncPlugin({
          id: 'local:zebra',
          trustTier: 'local',
          delayMs: delayFastMs,
          toolNames: ['zebra_tool'],
        }),
      )
      host.register(
        makeAsyncPlugin({
          id: 'builtin:omega',
          trustTier: 'builtin',
          delayMs: delayFastMs,
          toolNames: ['omega_tool'],
        }),
      )
      await host.start()
      cleanups.push(() => host.shutdown())
      return { dir, registry, scopes, host }
    }

    const bootA = await runBoot(40, 5)
    const bootB = await runBoot(5, 40)

    const orderA = bootA.registry.definitions().map((d) => d.name)
    const orderB = bootB.registry.definitions().map((d) => d.name)
    expect(orderA).toEqual(['core_a', 'core_z', 'alpha_a', 'alpha_b', 'omega_tool', 'zebra_tool'])
    expect(orderB).toEqual(orderA)

    // Compare sprite tool order when created while plugins are active vs restored via loadAll() before host.start().
    const spriteDataDir = makeTempDir('coworker-sprite-order-')
    const workspaceRoot = path.join(spriteDataDir, 'ws')
    mkdirSync(workspaceRoot, { recursive: true })
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())

    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))

    // Case 1: sprite created at runtime after plugins are already active.
    const manager1 = new SpriteManager({
      dataDir: spriteDataDir,
      workspaceRoot,
      brain,
      memory,
      toolScopes: bootA.scopes,
      startLoops: false,
    })
    const created = manager1.create({ name: 'Atlas', role: 'Helper' })
    const runtimeCreatedOrder = created.runtime.tools.definitions().map((d) => d.name)
    await manager1.stopAll()

    // Case 2: boot-time loadAll() BEFORE pluginHost.start(), then plugins start afterward.
    const bootScopes = new ToolScopeRegistry()
    const bootHost = new CoworkerPluginHost({ logger: silentLogger() })
    bootHost.register(createCoreProvider({ toolScopes: bootScopes }))
    bootHost.register(createI18nProvider())
    bootHost.register(
      makeAsyncPlugin({
        id: 'builtin:alpha',
        trustTier: 'builtin',
        delayMs: 10,
        toolNames: ['alpha_b', 'alpha_a'],
      }),
    )
    bootHost.register(
      makeAsyncPlugin({
        id: 'local:zebra',
        trustTier: 'local',
        delayMs: 0,
        toolNames: ['zebra_tool'],
      }),
    )
    bootHost.register(
      makeAsyncPlugin({
        id: 'builtin:omega',
        trustTier: 'builtin',
        delayMs: 5,
        toolNames: ['omega_tool'],
      }),
    )

    const manager2 = new SpriteManager({
      dataDir: spriteDataDir,
      workspaceRoot,
      brain,
      memory,
      toolScopes: bootScopes,
      startLoops: false,
    })
    manager2.loadAll()
    await bootHost.start()
    cleanups.push(async () => {
      await manager2.stopAll()
      await bootHost.shutdown()
    })

    const restored = manager2.getRuntime(created.manifest.id)!
    const bootRestoredOrder = restored.tools.definitions().map((d) => d.name)
    expect(bootRestoredOrder).toEqual(runtimeCreatedOrder)
  })

  it('keeps prompt prefix 100% byte-frozen across enable/disable/reload/hot-config, survives graceful restart, awaits waitForSettled, and propagates immediate parent epoch into full and nested bubbles', async () => {
    const dir = makeTempDir('coworker-prefix-flow-')
    const workspaceRoot = path.join(dir, 'ws')
    mkdirSync(workspaceRoot, { recursive: true })
    const snapshotPath = path.join(dir, 'short_term_snapshot.json')

    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())

    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider(
        'mock',
        'm1',
        (req) => {
          requests.push(req)
          const text = req.messages.map((m) => String(m.content)).join('\n')
          if (text.includes('nested child goal')) {
            return {
              content: '',
              toolCalls: [{ id: 'nc1', name: 'bubble_done', arguments: { result: 'nested done' } }],
              stopReason: 'tool_use' as const,
              model: req.model ?? 'm1',
              provider: 'mock',
              usage: { input_tokens: 10, output_tokens: 5 },
              reasoningContent: null,
            }
          }
          if (text.includes('spawn nested child')) {
            const alreadySpawned = req.messages.some(
              (m) => m.role === 'tool' && String(m.content).includes('nested done'),
            )
            if (!alreadySpawned) {
              return {
                content: '',
                toolCalls: [
                  {
                    id: 'sn1',
                    name: 'bubble_spawn',
                    arguments: { goal: 'nested child goal', context_mode: 'full', wait: true },
                  },
                ],
                stopReason: 'tool_use' as const,
                model: req.model ?? 'm1',
                provider: 'mock',
                usage: { input_tokens: 10, output_tokens: 5 },
                reasoningContent: null,
              }
            }
            return {
              content: '',
              toolCalls: [{ id: 'pb1', name: 'bubble_done', arguments: { result: 'parent done' } }],
              stopReason: 'tool_use' as const,
              model: req.model ?? 'm1',
              provider: 'mock',
              usage: { input_tokens: 10, output_tokens: 5 },
              reasoningContent: null,
            }
          }
          if (text.includes('bubble work')) {
            return {
              content: '',
              toolCalls: [
                { id: 'bd1', name: 'bubble_done', arguments: { result: 'bubble finished' } },
              ],
              stopReason: 'tool_use' as const,
              model: req.model ?? 'm1',
              provider: 'mock',
              usage: { input_tokens: 10, output_tokens: 5 },
              reasoningContent: null,
            }
          }
          return 'ok'
        },
        { models: ['m1', 'm2'] },
      ),
    )

    const tools = new ToolRegistry()
    tools.register(makeDummyTool('core_ping'))
    const scopes = new ToolScopeRegistry()
    const mainScope = scopes.openScope({ kind: 'main', scopeId: 'main', workspaceRoot }, tools)
    cleanups.push(() => mainScope.dispose())

    let modeState = 'auto'
    let guideText = 'Guide v1'
    const host = new CoworkerPluginHost({
      logger: silentLogger(),
      disabledPlugins: ['builtin:extra'],
    })
    host.register(createCoreProvider({ toolRegistry: tools, toolScopes: scopes }))
    host.register(createI18nProvider())
    host.register(
      makeAsyncPlugin({
        id: 'builtin:base-plug',
        trustTier: 'builtin',
        delayMs: 30,
        toolNames: ['base_plug_tool'],
        instruction: { key: 'plug:guide', label: 'Base Guide', text: () => guideText },
        getState: () => `mode=${modeState}`,
      }),
    )
    host.register(
      makeAsyncPlugin({
        id: 'builtin:extra',
        trustTier: 'builtin',
        delayMs: 5,
        toolNames: ['extra_tool'],
      }),
    )
    await host.start()
    cleanups.push(() => host.shutdown())

    const identity = new Identity(path.join(dir, 'identity'))
    identity.load()
    const promptBuilder = new SystemPromptBuilder({
      identity,
      locale: 'en',
      promptInstructionEntries: () => resolvePromptInstructionEntries(host),
    })
    const bubbles = new BubbleManager({
      stateDir: path.join(dir, 'bubbles'),
      logsDir: dir,
      workspaceRoot,
    })
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      systemPromptBuilder: promptBuilder,
      shortTermDbPath: snapshotPath,
      bubbles,
      waitForPluginSettled: (opts) => host.waitForSettled(opts),
      enforceToolRequired: false,
      autoRecallEnabled: false,
    })
    cleanups.push(() => runtime.close())

    tools.registerMany(
      createBubbleTools({
        store: bubbles.store,
        shortTerm: runtime.shortTerm,
        parentBrain: brain,
        fullRegistry: tools,
        systemPromptBuilder: promptBuilder,
        inbox: runtime.inboxWatcher,
        logsDir: dir,
        workspaceRoot,
        toolScopes: scopes,
        prefixSession: runtime.prefixSession,
        waitForPluginSettled: (opts) => host.waitForSettled(opts),
      }),
    )

    // Turn 1: lock frozen prefix (with `[TOOL_STATE]` rendered at tail!).
    runtime.enqueue({ sender_id: 'u1', content: 'turn 1', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    const t1 = requests[0]!
    expect(t1.tools?.map((d) => d.name)).toContain('base_plug_tool')
    expect(t1.tools?.map((d) => d.name)).not.toContain('extra_tool')
    expect(t1.systemPrompt).toContain('[TOOL_STATE]')
    expect(t1.systemPrompt).toContain('- base_plug_tool: mode=auto')
    const frozenPrompt = t1.systemPrompt!
    const frozenToolsJson = JSON.stringify(t1.tools)
    const epoch1 = t1.prefixEpochId!

    // Start an async reload of `builtin:base-plug` (takes 30ms) concurrently with Turn 2 ->
    // waitForSettled ensures Turn 2 never sees a half-reloaded empty state (0 spurious remove/add)!
    const reloadPromise = host.reload('builtin:base-plug')
    runtime.enqueue({
      sender_id: 'u1',
      content: 'turn 2 during reload',
      conversation_id: null,
      source: 'rest',
    })
    await Promise.all([reloadPromise, runtime.stepOnce()])
    const t2 = requests[1]!
    expect(t2.systemPrompt).toBe(frozenPrompt)
    expect(JSON.stringify(t2.tools)).toBe(frozenToolsJson)
    expect(t2.prefixEpochId).toBe(epoch1)
    expect(t2.messages.some((m) => m.source === 'capability_change')).toBe(false)

    // Enable `builtin:extra`, mutate `modeState` and `guideText`, and toggle channelProgressEnabled ->
    // Turn 3 keeps prefix 100% byte-frozen and delivers one merged pure semantic capability_change message.
    await host.enable('builtin:extra')
    modeState = 'fixed:bocha'
    guideText = 'Guide v2'
    promptBuilder.setChannelProgressEnabled(true)
    runtime.enqueue({
      sender_id: 'u1',
      content: 'turn 3 after mutations',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()
    const t3 = requests[2]!
    expect(t3.systemPrompt).toBe(frozenPrompt)
    expect(JSON.stringify(t3.tools)).toBe(frozenToolsJson)
    expect(t3.prefixEpochId).toBe(epoch1)
    const deltaMsg = t3.messages.find((m) => m.source === 'capability_change')
    expect(deltaMsg).toBeDefined()
    expect(deltaMsg!.prefix_epoch_id).toBe(epoch1)
    expect(deltaMsg!.capability_delta?.added_tools?.map((t) => t.name)).toEqual(['extra_tool'])
    expect(deltaMsg!.capability_delta?.context_changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'tool_state',
          action: 'updated',
          key: 'base_plug_tool',
          text: 'mode=fixed:bocha',
        }),
        expect.objectContaining({
          kind: 'instruction',
          action: 'updated',
          key: 'plug:guide',
          text: 'Guide v2',
        }),
      ]),
    )
    expect(String(deltaMsg!.content)).toContain('mode=fixed:bocha')
    expect(String(deltaMsg!.content)).toContain('Guide v2')

    // Spawn a fresh `full`-mode bubble AFTER mid-epoch mutations -> inherits parent frozen prefix & UUID!
    const spawned = await tools.invoke('sp1', 'bubble_spawn', {
      goal: 'bubble work',
      context_mode: 'full',
    })
    expect(spawned.is_error).toBe(false)
    const fullBubble = bubbles.store.listAll()[0]!
    await fullBubble.promise
    const fullBubbleReq = requests[3]!
    expect(fullBubbleReq.systemPrompt).toBe(frozenPrompt)
    expect(JSON.stringify(fullBubbleReq.tools)).toBe(frozenToolsJson)
    expect(fullBubbleReq.prefixEpochId).toBe(epoch1)

    // Resuming that bubble mints an isolated fresh UUID epoch with live tools (`extra_tool` now in top-level).
    // When that resumed bubble spawns a nested `full` child, the child inherits the RESUMED PARENT BUBBLE's
    // fresh epoch (NOT main's stale `epoch1`)!
    const resumed = await tools.invoke('sp2', 'bubble_spawn', {
      bubble_id: fullBubble.id,
      goal: 'spawn nested child',
    })
    expect(resumed.is_error).toBe(false)
    await fullBubble.promise
    const resumedParentReq = requests[4]!
    const nestedChildReq = requests[5]!
    expect(resumedParentReq.prefixEpochId).not.toBe(epoch1)
    expect(resumedParentReq.tools?.map((d) => d.name)).toContain('extra_tool')
    expect(nestedChildReq.prefixEpochId).toBe(resumedParentReq.prefixEpochId)
    expect(nestedChildReq.systemPrompt).toBe(resumedParentReq.systemPrompt)
    expect(JSON.stringify(nestedChildReq.tools)).toBe(JSON.stringify(resumedParentReq.tools))

    // Spawning a `full`-mode bubble on a DIFFERENT model mints an isolated epoch with live tools.
    const spawnedOtherModel = await tools.invoke('sp3', 'bubble_spawn', {
      goal: 'bubble work other model',
      context_mode: 'full',
      model: 'm2',
    })
    expect(spawnedOtherModel.is_error).toBe(false)
    const otherModelBubble = bubbles.store
      .listAll()
      .find((b) => b.goal === 'bubble work other model')!
    await otherModelBubble.promise
    const otherModelReq = requests[requests.length - 1]!
    expect(otherModelReq.prefixEpochId).not.toBe(epoch1)
    expect(otherModelReq.tools?.map((d) => d.name)).toContain('extra_tool')

    // Graceful restart: new AgentRuntime backed by the same `short_term_snapshot.json` resumes `epoch1`
    // verbatim with 0% cache break, and emits a single delta for a config change that occurred during downtime!
    modeState = 'after-restart'
    const restartedRequests: LLMCompleteRequest[] = []
    const restartedBrain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    restartedBrain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        restartedRequests.push(req)
        return 'restarted ok'
      }),
    )
    const restartedRuntime = new AgentRuntime({
      brain: restartedBrain,
      memory,
      tools,
      systemPromptBuilder: promptBuilder,
      shortTermDbPath: snapshotPath,
      waitForPluginSettled: (opts) => host.waitForSettled(opts),
      enforceToolRequired: false,
      autoRecallEnabled: false,
    })
    cleanups.push(() => restartedRuntime.close())
    restartedRuntime.enqueue({
      sender_id: 'u1',
      content: 'turn after restart',
      conversation_id: null,
      source: 'rest',
    })
    await restartedRuntime.stepOnce()
    const restartedReq = restartedRequests[0]!
    expect(restartedReq.prefixEpochId).toBe(epoch1)
    expect(restartedReq.systemPrompt).toBe(frozenPrompt)
    expect(JSON.stringify(restartedReq.tools)).toBe(frozenToolsJson)
    const restartDelta = restartedReq.messages
      .filter((m) => m.source === 'capability_change')
      .at(-1)
    expect(restartDelta?.capability_delta?.context_changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'tool_state',
          action: 'updated',
          key: 'base_plug_tool',
          text: 'mode=after-restart',
        }),
      ]),
    )

    // Refresh main line via shortTerm.clear() -> Turn 4 rotates epoch & includes `extra_tool` and `Guide v2`.
    runtime.shortTerm.clear()
    runtime.enqueue({
      sender_id: 'u1',
      content: 'turn 4 after clear',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()
    const t4 = requests[requests.length - 1]!
    expect(t4.prefixEpochId).not.toBe(epoch1)
    expect(t4.tools?.map((d) => d.name)).toContain('extra_tool')
    expect(t4.systemPrompt).toContain('Guide v2')
    expect(t4.systemPrompt).toContain('- base_plug_tool: mode=after-restart')

    // Sprite manifest authorization update refreshes sprite's PrefixSession on next turn.
    const spriteRequests: LLMCompleteRequest[] = []
    const spriteBrain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    spriteBrain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        spriteRequests.push(req)
        return 'sprite ok'
      }),
    )
    const spriteManager = new SpriteManager({
      dataDir: makeTempDir('coworker-sprite-manifest-refresh-'),
      workspaceRoot,
      brain: spriteBrain,
      memory,
      startLoops: false,
    })
    const sprite = spriteManager.create({ name: 'Nova', role: 'Helper' })
    cleanups.push(() => spriteManager.stopAll())
    sprite.runtime.enqueue({
      sender_id: 'main',
      content: 's1',
      conversation_id: null,
      source: 'main',
    })
    await sprite.runtime.stepOnce()
    const s1 = spriteRequests[0]!
    expect(s1.systemPrompt).not.toContain('tg:default:42')

    spriteManager.updateAuthorizedParticipants(sprite.manifest.id, ['tg:default:42'])
    sprite.runtime.enqueue({
      sender_id: 'main',
      content: 's2',
      conversation_id: null,
      source: 'main',
    })
    await sprite.runtime.stepOnce()
    const s2 = spriteRequests[1]!
    expect(s2.prefixEpochId).not.toBe(s1.prefixEpochId)
    expect(s2.systemPrompt).toContain('tg:default:42')
  })
})
