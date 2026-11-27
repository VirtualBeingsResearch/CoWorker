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
} from '@coworker/core'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import { StreamChannelAdapter, StreamHub } from '../../src/streamHub.js'

export interface HarnessOptions {
  access?: Record<string, ChannelAccessRule>
  setupMode?: boolean
  tokens?: CommunicationTokenRegistry
  adminToken?: string
  /** OpenAI-compat turn timeout; tests that never answer a turn keep this short. */
  openaiTimeoutMs?: number
}

/**
 * Minimal in-process runtime for HTTP-layer tests: in-memory memory store, mock
 * provider, a channel registry carrying the stream adapter, and a traffic log.
 */
export async function createHarness(options: HarnessOptions = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-server-api-'))
  const config = loadConfig({ COWORKER_DATA_DIR: tmp, COWORKER_PROFILE: 'desktop' })
  const store = new SqliteMemoryStore(':memory:')
  const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
  await memory.init()
  const brain = new Brain('mock', 'm1')
  const setupMode = options.setupMode ?? false
  if (!setupMode) brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
  const identity = new Identity(path.join(tmp, 'identity'))
  const runtime = new AgentRuntime({
    brain,
    memory,
    tools: new ToolRegistry(),
    systemPromptBuilder: new SystemPromptBuilder({ identity }),
    identityName: identity.name,
    idleSleepSeconds: 0,
    setupMode,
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

/** Wait until `condition` holds, polling briefly; returns the final result. */
export async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return condition()
}
