import { describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  loadConfig,
  MockLLMProvider,
} from '../src/index.js'

describe('@coworker/core', () => {
  it('loads distinct defaults for desktop vs server deployment profiles', () => {
    const desktop = loadConfig({ COWORKER_PROFILE: 'desktop' })
    expect(desktop.profile).toBe('desktop')
    expect(desktop.api.host).toBe('127.0.0.1')
    expect(desktop.memory.store).toBe('sqlite')
    expect(desktop.memory.embedder).toBe('noop')

    const server = loadConfig({
      COWORKER_PROFILE: 'server',
      COWORKER_CHROMA_URL: 'http://chroma:8001',
      MEMORY__EMBED_BASE_URL: 'http://tei:8080/v1',
    })
    expect(server.profile).toBe('server')
    expect(server.api.host).toBe('0.0.0.0')
    expect(server.memory.store).toBe('chroma')
    expect(server.memory.embedder).toBe('openai_compat')
  })

  it('keeps communication token listeners synchronized on primary token rotation', () => {
    const registry = new CommunicationTokenRegistry({ primaryToken: 'initial-token' })
    const seen: string[] = []
    registry.onPrimaryChange((token) => seen.push(token))

    expect(registry.matches('Bearer initial-token')).toBe(true)
    registry.setPrimary('rotated-token')
    expect(seen).toEqual(['rotated-token'])
    expect(registry.matches('Bearer initial-token')).toBe(false)
    expect(registry.matches('Bearer rotated-token')).toBe(true)
  })

  it('runs a full AgentRuntime step with SQLite memory recall and MockLLMProvider', async () => {
    const store = new SqliteMemoryStore(':memory:')
    const brain = new Brain()
    brain.registerProvider(
      new MockLLMProvider('mock', 'mock-1', (req) => `recalled: ${req.systemPrompt ?? ''}`),
    )
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder(), extractor: brain })
    await memory.init()
    await memory.write('User lives in Guangzhou')

    const runtime = new AgentRuntime({ brain, memory })
    runtime.enqueue({
      sender_id: 'alice',
      content: 'Where do I live? Guangzhou?',
      conversation_id: 'c1',
      source: 'rest',
    })
    const reply = await runtime.stepOnce()
    expect(reply).toContain('Guangzhou')
    expect(runtime.state.cycle_count).toBe(1)
    await memory.close()
  })
})
