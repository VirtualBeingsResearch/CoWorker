import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ChannelAccessPolicy,
  ChannelRegistry,
  ChannelTrafficStore,
  type ChannelAccessRule,
} from '@coworker/channels'
import {
  OPENAI_COMPAT_PLUGIN_ID,
  OpenAIChannel,
  createOpenAICompatService,
} from '@coworker/plugin-channel-openai-compat'
import { ServerPluginDispatchers } from '../../src/plugins/index.js'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  Identity,
  loadConfig,
  MockLLMProvider,
  SystemPromptBuilder,
  ToolRegistry,
  type AlarmStore,
  type TriggerRuntimeConfig,
  type UsageStatsStore,
} from '@coworker/core'
import {
  MemoryEngine,
  NoopEmbedder,
  InMemoryMemoryStore,
  type Embedder,
  type MemoryStore,
} from '@coworker/memory'
import { createApp } from '../../src/app.js'
import { StreamChannelAdapter, StreamHub } from '../../src/streamHub.js'
import { streamChannelDescriptor } from '../../src/plugins/streamChannelPlugin.js'
import { createLegacyConfigBridgeSet } from '../../src/plugins/channelConfigBridges.js'
import { tr } from '@coworker/core'

export interface HarnessOptions {
  access?: Record<string, ChannelAccessRule>
  setupMode?: boolean
  /** Leave the brain without any provider (an instance that cannot serve a restart). */
  noProviders?: boolean
  tokens?: CommunicationTokenRegistry
  adminToken?: string
  /** Observe every gated channel inbound delivery (the unified registry gate). */
  onChannelInbound?: (message: {
    channel: string
    participant_id: string
    conversation_id: string | null
    content: string
    source?: string
    attachments?: unknown[]
  }) => void
  /** OpenAI-compat turn timeout; tests that never answer a turn keep this short. */
  openaiTimeoutMs?: number
  /** Extra environment for `loadConfig` (for example an alternate admin config file). */
  env?: Record<string, string>
  /** Optional UsageStatsStore attached to the main runtime. */
  usageStats?: UsageStatsStore
  /** Trigger store wired into the runtime; omitted means the runtime has none. */
  alarms?: AlarmStore
  /** Overrides for the runtime's `TRIGGER__*` guardrails. */
  triggerConfig?: Partial<TriggerRuntimeConfig>
  /** Long-term store to use instead of the default in-memory one; initialized here. */
  memoryStore?: MemoryStore
  /** Embedder paired with `memoryStore`; defaults to the no-op embedder. */
  embedder?: Embedder
}

/**
 * Minimal in-process runtime for HTTP-layer tests: in-memory memory store, mock
 * provider, a channel registry carrying the stream adapter, and a traffic log.
 */
export async function createHarness(options: HarnessOptions = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-server-api-'))
  const config = loadConfig({
    COWORKER_DATA_DIR: tmp,
    COWORKER_PROFILE: 'desktop',
    ...options.env,
  })
  const store = options.memoryStore ?? new InMemoryMemoryStore()
  const memory = new MemoryEngine({ store, embedder: options.embedder ?? new NoopEmbedder() })
  await memory.init()
  const brain = new Brain('mock', 'm1')
  const setupMode = options.setupMode ?? false
  if (!setupMode && !options.noProviders) {
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
  }
  const identity = new Identity(path.join(tmp, 'identity'))
  const runtime = new AgentRuntime({
    brain,
    memory,
    tools: new ToolRegistry(),
    systemPromptBuilder: new SystemPromptBuilder({ identity }),
    identityName: identity.name,
    idleSleepSeconds: 0,
    setupMode,
    ...(options.usageStats ? { usageStats: options.usageStats } : {}),
    ...(options.alarms ? { alarms: options.alarms } : {}),
    ...(options.triggerConfig ? { triggerConfig: options.triggerConfig } : {}),
  })
  const traffic = new ChannelTrafficStore()
  const channels = new ChannelRegistry(new ChannelAccessPolicy(options.access ?? {}), traffic)
  const streamHub = new StreamHub({
    registrationsPath: path.join(tmp, 'communicate_registrations.json'),
  })
  // The stream channel registers descriptor-first; its unified inbound gate
  // (access control, empty-frame filter, traffic, activity) is wired by
  // `startAll` below, exactly as the `builtin:channel-stream` plugin does.
  const streamAdapter = new StreamChannelAdapter(streamHub, tmp, undefined, channels)
  channels.registerDescriptor(streamChannelDescriptor, streamAdapter, { trustTier: 'builtin' })
  const openaiChannel = new OpenAIChannel({
    timeoutMs: options.openaiTimeoutMs ?? 5_000,
  })
  openaiChannel.setInboundHandler((message) => {
    runtime.enqueue({
      sender_id: message.participant_id,
      content: message.content,
      conversation_id: message.conversation_id,
      source: 'openai',
      attachments: message.attachments,
    })
  })
  channels.registerDescriptor(
    {
      id: 'openai',
      displayName: 'OpenAI-Compatible API',
      prefixes: ['openai:'],
      requiresKnownParticipant: true,
    },
    openaiChannel,
    { trustTier: 'builtin' },
  )
  await channels.startAll(async (msg) => {
    options.onChannelInbound?.(msg)
    runtime.enqueue({
      sender_id: msg.participant_id,
      content: msg.content,
      conversation_id: msg.conversation_id,
      source: msg.source ?? msg.channel,
      attachments: msg.attachments,
    })
  })
  // A fallback token that is not "explicit": generic REST/WS/SSE endpoints stay open,
  // which is the legacy behaviour Python keeps when API__COMMUNICATION_TOKEN is unset.
  const tokens =
    options.tokens ?? new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: false })

  const close = async () => {
    await channels.stopAll({ reason: 'shutdown' })
    streamHub.closeAll()
    runtime.close()
    await memory.close()
    rmSync(tmp, { recursive: true, force: true })
  }
  return {
    tmp,
    config,
    runtime,
    brain,
    memory,
    identity,
    traffic,
    channels,
    streamHub,
    openaiChannel,
    tokens,
    adminToken: options.adminToken,
    close,
  }
}

export type Harness = Awaited<ReturnType<typeof createHarness>>

/** Wire a harness into the full HTTP app the way production composes it. */
export function mountApp(
  harness: Harness,
  extra: Partial<Parameters<typeof createApp>[0]> = {},
): ReturnType<typeof createApp> {
  // `/v1` is plugin-owned in production: assemble the OpenAI-compat dispatcher
  // unless the caller provides its own plugin dispatchers.
  const { pluginDispatchers: extraDispatchers, ...rest } = extra
  const pluginDispatchers =
    extraDispatchers ??
    (() => {
      const dispatchers = new ServerPluginDispatchers({
        publicReservedOwners: [{ prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID }],
      })
      const service = createOpenAICompatService({
        runtime: harness.runtime,
        tokens: harness.tokens,
        openaiChannel: harness.openaiChannel,
      })
      dispatchers.publicHttp.register(OPENAI_COMPAT_PLUGIN_ID, {
        method: 'ALL',
        path: '/v1/*',
        allowBeforeSetup: true,
        handler: ({ request }) => {
          // The plugin owns setup gating (`allowBeforeSetup` +
          // `SERVER_RUNTIME_INFO_SERVICE.isSetupMode()`); the harness mirrors
          // it so setup-mode tests see the OpenAI-style 503.
          if (request.method !== 'OPTIONS' && harness.runtime.state.setup_mode) {
            return Response.json(
              {
                error: {
                  message: tr('api.openai.setup_required'),
                  type: 'invalid_request_error',
                  code: 'setup_required',
                },
              },
              { status: 503 },
            )
          }
          return service.fetch(request)
        },
      })
      return dispatchers
    })()
  const defaultBridges = createLegacyConfigBridgeSet()
  return createApp({
    config: harness.config,
    runtime: harness.runtime,
    tokens: harness.tokens,
    streamHub: harness.streamHub,
    channels: harness.channels,
    trafficStore: harness.traffic,
    pluginDispatchers,
    adminToken: harness.adminToken,
    ...rest,
    ...(rest.pluginSectionBridges ? {} : { pluginSectionBridges: defaultBridges.bridges }),
    ...(rest.legacyManagedConfigGroups
      ? {}
      : { legacyManagedConfigGroups: defaultBridges.managedGroups }),
  })
}

/** Wait until `condition` holds, polling briefly; returns the final result. */
export async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return condition()
}
