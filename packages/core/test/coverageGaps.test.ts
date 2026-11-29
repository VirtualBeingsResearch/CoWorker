import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Brain,
  BubbleManager,
  CodeJobRunner,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  ShortTermMemory,
  SystemPromptBuilder,
  ToolRegistry,
  createBubbleTools,
  createCodeTools,
  createFileTools,
  tr,
  type Tool,
} from '../src/index.js'

type Output = Awaited<ReturnType<Tool['execute']>>

async function text(out: Output): Promise<string> {
  return typeof out === 'string' ? out : out.content
}

function byName(tools: Tool[]): Record<string, Tool> {
  return Object.fromEntries(tools.map((t) => [t.definition.name, t]))
}

describe('tools that had no test coverage', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('list_directory reports names, types, and sizes and hides dotfiles unless asked', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-list-dir-'))
    dirs.push(dir)
    mkdirSync(path.join(dir, 'nested'))
    writeFileSync(path.join(dir, 'visible.txt'), '12345', 'utf8')
    writeFileSync(path.join(dir, '.hidden'), 'x', 'utf8')

    const listDirectory = byName(createFileTools(dir))['list_directory']!
    const shown = await text(await listDirectory.execute({ path: '.' }, {}))
    expect(shown).toContain('nested/')
    expect(shown).toContain('visible.txt')
    expect(shown).toContain('5B')
    expect(shown).not.toContain('.hidden')

    const withHidden = await text(await listDirectory.execute({ path: '.', show_hidden: true }, {}))
    expect(withHidden).toContain('.hidden')
    expect(withHidden).toContain('1B')

    // A path outside the permitted roots is refused.
    await expect(listDirectory.execute({ path: path.dirname(dir) }, {})).rejects.toThrow()
  })

  it('kill_code_job reports a job that already finished instead of claiming a kill', async () => {
    const tools = byName(createCodeTools(new CodeJobRunner(), process.cwd()))
    const run = JSON.parse(
      await text(
        await tools['execute_code']!.execute({ language: 'node', code: 'console.log("done")' }, {}),
      ),
    ) as { job_id: string; status: string }
    expect(run.status).toBe('done')

    const killed = await tools['kill_code_job']!.execute({ job_id: run.job_id }, {})
    expect(JSON.stringify(killed)).toMatch(/already|finished|completed/i)

    const missing = await tools['kill_code_job']!.execute({ job_id: 'nope' }, {})
    expect(JSON.stringify(missing)).toContain('not found')
  })
})

describe('bubble tools without a spawned bubble', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  function build(): Record<string, Tool> {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-tools-'))
    dirs.push(dir)
    const brain = new Brain('mock', 'mock-model', { autoActivateProvider: false })
    brain.registerProvider(new MockLLMProvider('mock', 'mock-model'))
    brain.switchModel('mock', 'mock-model')
    return byName(
      createBubbleTools({
        store: new BubbleManager().store,
        shortTerm: new ShortTermMemory(':memory:'),
        parentBrain: brain,
        fullRegistry: new ToolRegistry(),
        systemPromptBuilder: new SystemPromptBuilder({ identity: new Identity(dir) }),
        inbox: new InboxWatcher(),
        workspaceRoot: dir,
      }),
    )
  }

  it('bubble_list reports an empty board and bubble_check explains an unknown id', async () => {
    const tools = build()
    expect(Object.keys(tools)).toEqual(
      expect.arrayContaining([
        'bubble_spawn',
        'bubble_list',
        'bubble_check',
        'bubble_cancel',
        'bubble_send',
      ]),
    )

    expect(await text(await tools['bubble_list']!.execute({}, {}))).toBe(
      tr('tool_result.bubble.none_active'),
    )
    await expect(tools['bubble_check']!.execute({ bubble_id: 'bbl_missing' }, {})).rejects.toThrow(
      'bbl_missing',
    )
  })

  it('bubble_cancel and bubble_send refuse a bubble that does not exist', async () => {
    const tools = build()
    await expect(tools['bubble_cancel']!.execute({ bubble_id: 'bbl_missing' }, {})).rejects.toThrow(
      'bbl_missing',
    )
    await expect(
      tools['bubble_send']!.execute({ target: 'bbl_missing', message: 'hello' }, {}),
    ).rejects.toThrow('bbl_missing')
  })
})
