import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Brain,
  createPinnedContextTool,
  createSystemTools,
  InboxWatcher,
  MarkdownAssetLoader,
  MockLLMProvider,
  ShortTermMemory,
  type AgentState,
} from '../src/index.js'
import type { Tool } from '../src/tools/registry.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-system-tools-'))
  dirs.push(dir)
  return dir
}

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

function propertiesOf(tool: Tool): Record<string, Record<string, unknown>> {
  return tool.definition.parameters['properties'] as Record<string, Record<string, unknown>>
}

function shortLocalTime(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function harness(skills?: MarkdownAssetLoader | null) {
  const brain = new Brain('mock', 'm1')
  brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
  const shortTerm = new ShortTermMemory()
  const inbox = new InboxWatcher()
  const state: AgentState = {
    is_running: true,
    is_sleeping: false,
    paused: false,
    passive_mode: false,
    tick: true,
    idle_sleep_seconds: 30,
    current_provider: 'mock',
    current_model: 'm1',
    cycle_count: 3,
    setup_mode: false,
    restart_requested: false,
  }
  const [sleep, breathe, switchModel, getContext, , , pinnedContext, getSkill] = createSystemTools({
    brain,
    shortTerm,
    state,
    inbox,
    skills,
  })
  return {
    brain,
    shortTerm,
    state,
    switchModel: switchModel!,
    getContext: getContext!,
    getSkill: getSkill!,
    pinnedContext: pinnedContext!,
    sleep: sleep!,
    breathe: breathe!,
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('get_context reports the context budget once it has been measured (T13)', () => {
  it('omits the budget before the first sample and appends it afterwards', async () => {
    const { getContext, shortTerm } = harness()
    const contextText = (time: string, messages: number): string =>
      tr('tool_result.system.context', { time, cycles: 3, model: 'mock/m1', messages })
    const timeStamp = (value: string): string =>
      /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.exec(value)![0]!
    const budgetText = tr('tool_result.system.context_budget', {
      authored: 2_000,
      window: 32_000,
      percent: '6.3',
      model_pins: 1_200,
      thinking: 800,
    })

    const before = text(await getContext.execute({}, {}))
    expect(before).toBe(contextText(timeStamp(before), 0))

    shortTerm.append({ role: 'user', content: 'hello', source: 'user' })
    shortTerm.contextBudget = {
      window_tokens: 32_000,
      model_pin_tokens: 1_200,
      thinking_tokens: 800,
      model_authored_tokens: 2_000,
      ratio: 0.0625,
      threshold: 0.19,
      over_budget: false,
    }
    const after = text(await getContext.execute({}, {}))
    expect(after).toBe(`${contextText(timeStamp(after), 1)}\n\n${budgetText}`)
  })
})

describe('switch_model advertises the registered providers (T13)', () => {
  it('derives the provider enum from the brain and follows later registrations', async () => {
    const { switchModel, brain, state } = harness()
    expect(propertiesOf(switchModel)['provider']?.['enum']).toEqual(['mock'])

    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => 'ok'))
    expect(propertiesOf(switchModel)['provider']?.['enum']).toEqual(['mock', 'backup'])
    expect(switchModel.definition.parameters['required']).toEqual(['provider'])

    expect(text(await switchModel.execute({ provider: 'backup', model_id: 'b1' }, {}))).toBe(
      'Switched to backup/b1',
    )
    expect(state).toMatchObject({ current_provider: 'backup', current_model: 'b1' })
    expect(brain.currentModel).toBe('b1')
  })
})

describe('get_skill takes skill_name and still accepts name (T13)', () => {
  it('loads the skill by either parameter name and reports the available ones', async () => {
    const skillsDir = tempDir()
    mkdirSync(path.join(skillsDir, 'plan'))
    writeFileSync(
      path.join(skillsDir, 'plan', 'SKILL.md'),
      '---\nname: plan\ndescription: plan first\n---\nPlan the work before touching code.',
      'utf8',
    )
    const { getSkill } = harness(new MarkdownAssetLoader(skillsDir, 'SKILL.md'))

    expect(Object.keys(propertiesOf(getSkill))).toEqual(['skill_name'])
    expect(getSkill.definition.parameters['required']).toEqual(['skill_name'])

    const body = 'Plan the work before touching code.'
    expect(text(await getSkill.execute({ skill_name: 'plan' }, {}))).toBe(body)
    expect(text(await getSkill.execute({ name: 'plan' }, {}))).toBe(body)
    expect(text(await getSkill.execute({ skill_name: ' plan ' }, {}))).toBe(body)
    await expect(getSkill.execute({ skill_name: 'nope' }, {})).rejects.toThrow(
      "Skill 'nope' not found. Available: plan",
    )
  })
})

describe('manage_pinned_context lists pins with a one-line preview (T13)', () => {
  it('shows up to 80 characters of each pin on a single line', async () => {
    const shortTerm = new ShortTermMemory()
    const pin = createPinnedContextTool(shortTerm)
    const longContent = `${'Ship the release safely.\n'.repeat(20)}final line`
    shortTerm.pin('goal', 'Goal', longContent)
    shortTerm.pin('rule', 'Rule', 'Always\nverify')

    const lines = text(await pin.execute({ action: 'list' }, {})).split('\n')
    const item = (id: string, label: string, content: string): string =>
      tr('tool_result.pin.list_item', {
        id,
        label,
        tokens: Math.max(1, Math.ceil(content.length / 4)),
        time: shortLocalTime(shortTerm.listPinned().find((p) => p.pin_id === id)!.created_at),
        source: '',
      })
    expect(lines).toEqual([
      tr('tool_result.pin.list_title', { count: 2 }),
      item('goal', 'Goal', longContent),
      // Exactly 80 characters with line breaks flattened, then an ellipsis.
      `  ${'Ship the release safely. '.repeat(4).slice(0, 80)}...`,
      item('rule', 'Rule', 'Always\nverify'),
      '  Always verify',
      tr('tool_result.pin.total', {
        tokens: Math.ceil(longContent.length / 4) + Math.ceil('Always\nverify'.length / 4),
      }),
    ])
    expect(lines[2]).toHaveLength(85)
  })

  it('reports an unknown action through the catalog', async () => {
    const pin = createPinnedContextTool(new ShortTermMemory())
    await expect(pin.execute({ action: 'nope' }, {})).rejects.toThrow(
      tr('tool_result.common.unknown_action', { action: 'nope' }),
    )
    expect(text(await pin.execute({ action: 'list' }, {}))).toBe(tr('tool_result.pin.none'))
  })
})
