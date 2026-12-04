import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ChannelAccessPolicy,
  ChannelRegistry,
  ChannelTrafficStore,
  OpenAIChannel,
  type ChannelAccessRule,
} from '@coworker/channels'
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

export interface HarnessOptions {
  access?: Record<string, ChannelAccessRule>
  setupMode?: boolean
  /** Leave the brain without any provider (an instance that cannot serve a restart). */
  noProviders?: boolean
  tokens?: CommunicationTokenRegistry
  adminToken?: string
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
  channels.register(new StreamChannelAdapter(streamHub, tmp))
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
  channels.register(openaiChannel)
  // A fallback token that is not "explicit": generic REST/WS/SSE endpoints stay open,
  // which is the legacy behaviour Python keeps when API__COMMUNICATION_TOKEN is unset.
  const tokens =
    options.tokens ?? new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: false })

  const close = async () => {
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
  return createApp({
    config: harness.config,
    runtime: harness.runtime,
    tokens: harness.tokens,
    streamHub: harness.streamHub,
    channels: harness.channels,
    trafficStore: harness.traffic,
    openaiChannel: harness.openaiChannel,
    adminToken: harness.adminToken,
    ...extra,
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
