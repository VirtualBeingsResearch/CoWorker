import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  LEGACY_STARTUP_PIN_ID,
  MockLLMProvider,
  ShortTermMemory,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

describe('start-up cleanup of the legacy desktop registry pin', () => {
  it('drops the codex_registry pin and keeps the others', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-legacy-pin-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, 'short_term_snapshot.json')
    const seed = new ShortTermMemory(file)
    seed.pin(LEGACY_STARTUP_PIN_ID, 'Desktop registry', 'stale content')
    seed.pin('user_notes', 'Notes', 'keep me')
    seed.append({ role: 'user', content: 'hello', source: 'rest' })
    seed.close()
    expect(LEGACY_STARTUP_PIN_ID).toBe('codex_registry')

    const memory = new MemoryEngine({
      store: new SqliteMemoryStore(':memory:'),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({ brain, memory, shortTermDbPath: file })
    cleanups.push(() => runtime.close())

    expect(runtime.shortTerm.listPinned().map((p) => p.pin_id)).toEqual(['user_notes'])
    expect(runtime.shortTerm.listPinned()[0]!.content).toBe('keep me')
    // The removal is on disk too, so the stale pin does not come back.
    const reopened = new ShortTermMemory(file)
    try {
      expect(reopened.listPinned().map((p) => p.pin_id)).toEqual(['user_notes'])
    } finally {
      reopened.close()
    }
  })
})
