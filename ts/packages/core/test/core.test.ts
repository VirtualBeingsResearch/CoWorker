import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  createFileTools,
  createMemoryTools,
  loadConfig,
  MockLLMProvider,
  ShortTermMemory,
  ToolRegistry,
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

  it('executes multi-round tool calls and persists short-term history in SQLite', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-core-s2-'))
    try {
      const stDb = path.join(tmp, 'short_term.sqlite')
      const memStore = new SqliteMemoryStore(':memory:')
      const memory = new MemoryEngine({ store: memStore, embedder: new NoopEmbedder() })
      await memory.init()

      const tools = new ToolRegistry()
      for (const t of [...createFileTools(tmp), ...createMemoryTools(memory)]) {
        tools.register(t)
      }

      // Path traversal must be rejected safely
      const escaped = await tools.invoke('tc-bad', 'read_file', { path: '../outside.txt' })
      expect(escaped.is_error).toBe(true)

      let calls = 0
      const brain = new Brain()
      brain.registerProvider(
        new MockLLMProvider('mock', 'mock-tool', (req) => {
          calls += 1
          if (calls === 1) {
            return {
              content: '',
              toolCalls: [
                {
                  id: 'tc-1',
                  name: 'write_file',
                  arguments: { path: 'hello.txt', content: 'from-ts-tool' },
                },
              ],
              stopReason: 'tool_use',
              model: 'mock-tool',
              provider: 'mock',
              usage: { input_tokens: 5, output_tokens: 5 },
              reasoningContent: null,
            }
          }
          const lastToolMsg = req.messages.at(-1)
          return `done: ${String(lastToolMsg?.content ?? '')}`
        }),
      )

      const runtime = new AgentRuntime({ brain, memory, tools, shortTermDbPath: stDb })
      runtime.enqueue({
        sender_id: 'alice',
        content: 'write hello.txt',
        conversation_id: 'c2',
        source: 'rest',
      })
      const reply = await runtime.stepOnce()
      expect(reply).toContain('Wrote 12 chars')
      runtime.close()

      // Reload ShortTermMemory from disk and confirm messages survived restart
      const reloaded = new ShortTermMemory(stDb)
      expect(reloaded.all().length).toBe(4) // user, assistant(tool_use), tool, assistant(final)
      expect(reloaded.earliestTimestamp).not.toBeNull()
      reloaded.close()
      await memory.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
