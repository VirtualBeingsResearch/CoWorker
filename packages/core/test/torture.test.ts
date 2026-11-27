import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLocale, tr, withLocale } from '@coworker/i18n'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  CodeJobRunner,
  createFileTools,
  MarkdownAssetLoader,
  MockLLMProvider,
  ToolRegistry,
} from '../src/index.js'

describe('@coworker/core torture & edge cases', () => {
  const dirs: string[] = []
  const runner = new CodeJobRunner()

  afterEach(() => {
    runner.killAll()
    while (dirs.length > 0) {
      const d = dirs.pop()
      if (d) rmSync(d, { recursive: true, force: true })
    }
  })

  it('Brain falls back on primary error, aborts immediately on external AbortSignal without fallback', async () => {
    const brain = new Brain('primary', 'm1')
    let backupCalled = 0
    brain.registerProvider({
      name: 'primary',
      defaultModel: 'm1',
      async complete({ signal }) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        throw new Error('primary down')
      },
    })
    brain.registerProvider(
      new MockLLMProvider('backup', 'b1', () => {
        backupCalled += 1
        return 'from-backup'
      }),
    )
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })

    const res = await brain.think([{ role: 'user', content: 'hi' }])
    expect(res.content).toBe('from-backup')
    expect(backupCalled).toBe(1)

    // External abort must NOT fall back to backup
    const ac = new AbortController()
    ac.abort(new Error('user cancelled'))
    await expect(brain.think([{ role: 'user', content: 'hi' }], '', ac.signal)).rejects.toThrow()
    expect(backupCalled).toBe(1)
  })

  it('AgentRuntime caps infinite tool loops at maxToolRounds and survives throwing tools', async () => {
    const store = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const tools = new ToolRegistry()
    tools.register({
      definition: { name: 'boom', description: 'always throws', parameters: { type: 'object' } },
      async execute() {
        throw new Error('tool exploded')
      },
    })

    let rounds = 0
    const brain = new Brain()
    brain.registerProvider(
      new MockLLMProvider('mock', 'm', () => {
        rounds += 1
        return {
          content: `round-${rounds}`,
          toolCalls: [{ id: `tc-${rounds}`, name: 'boom', arguments: {} }],
          stopReason: 'tool_use',
          model: 'm',
          provider: 'mock',
          usage: {},
          reasoningContent: null,
        }
      }),
    )

    const runtime = new AgentRuntime({ brain, memory, tools, maxToolRounds: 3 })
    runtime.enqueue({ sender_id: 'u', content: 'loop', conversation_id: null, source: 'rest' })
    const final = await runtime.stepOnce()
    expect(rounds).toBe(3)
    expect(final).toBe('round-3')
    await memory.close()
  })

  it('createFileTools blocks sibling-prefix path escape (e.g. /tmp/work vs /tmp/work2)', async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'coworker-path-'))
    dirs.push(base)
    const work = path.join(base, 'work')
    const work2 = path.join(base, 'work2')
    mkdirSync(work)
    mkdirSync(work2)
    writeFileSync(path.join(work2, 'secret.txt'), 'top-secret', 'utf8')

    const [readTool] = createFileTools(work)
    await expect(readTool!.execute({ path: '../work2/secret.txt' }, {})).rejects.toThrow(
      tr('tool_result.file.path_outside', { path: '../work2/secret.txt' }),
    )
    await expect(readTool!.execute({ path: path.join(work2, 'secret.txt') }, {})).rejects.toThrow(
      tr('tool_result.file.path_outside', { path: path.join(work2, 'secret.txt') }),
    )
  })

  it('CodeJobRunner kills timed-out and manually-killed jobs cleanly', async () => {
    const slowCode = 'setTimeout(() => console.log("never"), 10000)'
    const timeoutId = runner.start({ language: 'node', code: slowCode, timeoutMs: 500 })
    const timedOut = await runner.waitFor(timeoutId, 3000)
    expect(timedOut?.status).toBe('timed_out')

    const killId = runner.start({ language: 'node', code: slowCode, timeoutMs: 10_000 })
    expect(runner.kill(killId)).toBe(true)
    const killed = await runner.waitFor(killId, 2000)
    expect(killed?.status).toBe('killed')
    expect(runner.snapshot('nonexistent')).toBeNull()
  })

  it('MarkdownAssetLoader ignores malformed skills without crashing and i18n isolates concurrent locales', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-bad-skills-'))
    dirs.push(tmp)
    mkdirSync(path.join(tmp, 'no-fm'))
    writeFileSync(path.join(tmp, 'no-fm', 'SKILL.md'), 'plain text no frontmatter')
    mkdirSync(path.join(tmp, 'no-name'))
    writeFileSync(path.join(tmp, 'no-name', 'SKILL.md'), '---\ndescription: x\n---\nbody')
    mkdirSync(path.join(tmp, 'good'))
    writeFileSync(path.join(tmp, 'good', 'SKILL.md'), '---\nname: ok\ndescription: d\n---\nbody')

    const loader = new MarkdownAssetLoader(tmp, 'SKILL.md')
    expect(loader.loadAll().map((s) => s.name)).toEqual(['ok'])

    configureLocale('zh-CN')
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const loc = i % 2 === 0 ? 'en' : 'zh-CN'
        return withLocale(loc, async () => {
          await new Promise((r) => setTimeout(r, (i % 5) * 2))
          return { loc, text: tr('api.auth.communication_token_invalid') }
        })
      }),
    )
    const enTexts = new Set(results.filter((r) => r.loc === 'en').map((r) => r.text))
    const zhTexts = new Set(results.filter((r) => r.loc === 'zh-CN').map((r) => r.text))
    expect(enTexts.size).toBe(1)
    expect(zhTexts.size).toBe(1)
    expect([...enTexts][0]).not.toBe([...zhTexts][0])
  })
})
