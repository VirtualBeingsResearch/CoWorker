import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryRecord } from '@coworker/contracts'
import {
  FileMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  type MemoryEngine as MemoryEngineType,
} from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  MockLLMProvider,
  configureLogging,
  flushLogging,
  resetLogging,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-recall-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runtimeWith(memory: MemoryEngineType, options: { threshold?: number } = {}) {
  const brain = new Brain('mock', 'm1', { messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
  const runtime = new AgentRuntime({
    brain,
    memory,
    ...(options.threshold !== undefined ? { autoRecallRelevanceThreshold: options.threshold } : {}),
  })
  cleanups.push(() => runtime.close())
  return runtime
}

const recalled = (runtime: AgentRuntime) =>
  runtime.shortTerm.all().filter((m) => m.source === 'auto_recall')

describe('automatic recall threshold', () => {
  it('recalls lexically ranked memories from the file backend without a relevance cut-off', async () => {
    const tmp = makeTempDir('file')
    const fileDir = path.join(tmp, 'long_term')
    mkdirSync(fileDir, { recursive: true })
    const memory = new MemoryEngine({
      store: new FileMemoryStore(fileDir),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    await memory.write('User lives in Guangzhou', { category: 'fact' })

    const query = 'Where do I live? Guangzhou?'
    // A partial lexical match scores far below the default 0.5 similarity
    // threshold, yet it is exactly the memory the question is about.
    const hit = await memory.search({ query, top_k: 5, threshold: 0 })
    expect(hit[0]?.score ?? 0).toBeGreaterThan(0)
    expect(hit[0]?.score ?? 1).toBeLessThan(0.5)
    expect(await memory.search({ query, top_k: 5, threshold: 0.5 })).toEqual([])

    const runtime = runtimeWith(memory)
    runtime.enqueue({ sender_id: 'alice', content: query, conversation_id: 'c1', source: 'rest' })
    await runtime.stepOnce()

    const messages = recalled(runtime)
    expect(messages).toHaveLength(1)
    expect(String(messages[0]!.content)).toContain('Guangzhou')
    expect(messages[0]!.recalled_memory_ids).toEqual([hit[0]!.id])
  })

  it('keeps the configured threshold for stores ranked by vector similarity', async () => {
    const seen: Array<{ store: string; embedder: string; threshold: number | undefined }> = []
    const stub = (store: string, embedder: string): MemoryEngineType => {
      const records: MemoryRecord[] = [
        {
          id: 'm1',
          user_id: 'coworker',
          content: 'vector hit',
          category: 'fact',
          tags: [],
          hash: 'h',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          metadata: {},
          score: 0.9,
        },
      ]
      return {
        storeName: store,
        embedderName: embedder,
        search: async (input: { query: string; threshold?: number }) => {
          seen.push({ store, embedder, threshold: input.threshold })
          return records
        },
      } as unknown as MemoryEngineType
    }

    const vector = runtimeWith(stub('chroma', 'local'), { threshold: 0.7 })
    vector.enqueue({ sender_id: 'a', content: 'q', conversation_id: null, source: 'rest' })
    await vector.stepOnce()
    const lexical = runtimeWith(stub('sqlite', 'noop'), { threshold: 0.7 })
    lexical.enqueue({ sender_id: 'a', content: 'q', conversation_id: null, source: 'rest' })
    await lexical.stepOnce()

    expect(seen).toEqual([
      { store: 'chroma', embedder: 'local', threshold: 0.7 },
      { store: 'sqlite', embedder: 'noop', threshold: 0 },
    ])
  })

  it('carries on with the turn and warns with the cause when the recall query fails', async () => {
    const logPath = path.join(makeTempDir('log'), 'coworker.log')
    const lines: string[] = []
    configureLogging({
      filePath: logPath,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const broken = {
      storeName: 'chroma',
      embedderName: 'local',
      search: async () => {
        throw new Error('vector store offline')
      },
    } as unknown as MemoryEngineType
    const runtime = runtimeWith(broken)

    runtime.enqueue({ sender_id: 'a', content: 'q', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    await flushLogging()

    expect(runtime.state.cycle_count).toBe(1)
    expect(lines).toContainEqual(
      expect.stringMatching(
        /\| WARNING\s+\| \[core\.agent\] Long-term auto-recall query failed, skipping: vector store offline$/,
      ),
    )
    // The lookup itself happens on every turn, so only the file records it.
    expect(lines.some((line) => line.includes('Starting long-term auto-recall'))).toBe(false)
    expect(readFileSync(logPath, 'utf8')).toContain(
      'DEBUG    | core.agent | Starting long-term auto-recall',
    )
  })
})
