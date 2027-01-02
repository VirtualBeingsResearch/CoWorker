import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WireMessage } from '@coworker/contracts'
import { tr, withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Brain,
  configureLogging,
  createPinnedContextTool,
  createSystemTools,
  estimateTextTokens,
  InboxWatcher,
  MarkdownAssetLoader,
  MockLLMProvider,
  resetLogging,
  ShortTermMemory,
  type AgentState,
} from '../src/index.js'
import type { SystemToolsOptions } from '../src/tools/systemTools.js'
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

describe('switch_model advertises the registered providers via runtimeState while keeping a static schema (T13)', () => {
  it('keeps provider schema static, reflects live registrations in runtimeState, and reports available providers on unknown input', async () => {
    const { switchModel, brain, state } = harness()
    const beforeSchema = JSON.stringify(switchModel.definition)
    expect(propertiesOf(switchModel)['provider']).toMatchObject({ type: 'string' })
    expect(propertiesOf(switchModel)['provider']).not.toHaveProperty('enum')
    expect(switchModel.runtimeState?.()).toContain('mock')

    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => 'ok'))
    expect(JSON.stringify(switchModel.definition)).toBe(beforeSchema)
    expect(switchModel.runtimeState?.()).toContain('mock, backup')
    expect(switchModel.definition.parameters['required']).toEqual(['provider'])

    await expect(switchModel.execute({ provider: 'ghost' }, {})).rejects.toThrow(/mock, backup/)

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
        tokens: estimateTextTokens(content),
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
        tokens: estimateTextTokens(longContent) + estimateTextTokens('Always\nverify'),
      }),
    ])
    expect(lines[2]).toHaveLength(85)
  })

  it('estimates pin token counts in list with the same estimator used by pin and budget checks', async () => {
    const shortTerm = new ShortTermMemory()
    const pin = createPinnedContextTool(shortTerm)
    const cjkContent = '项目迁移计划'.repeat(50)
    const expectedTokens = estimateTextTokens(cjkContent)
    expect(expectedTokens).toBe(300)
    expect(expectedTokens).not.toBe(Math.ceil(cjkContent.length / 4))

    for (const locale of ['zh-CN', 'en'] as const) {
      await withLocale(locale, async () => {
        const saved = text(
          await pin.execute(
            { action: 'pin', pin_id: 'cjk', label: 'CJK Notes', content: cjkContent },
            {},
          ),
        )
        expect(saved).toContain(String(expectedTokens))

        const listed = text(await pin.execute({ action: 'list' }, {}))
        expect(listed).toContain(tr('tool_result.pin.total', { tokens: expectedTokens }))
        expect(listed).toContain(
          tr('tool_result.pin.list_item', {
            id: 'cjk',
            label: 'CJK Notes',
            tokens: expectedTokens,
            time: shortLocalTime(
              shortTerm.listPinned().find((p) => p.pin_id === 'cjk')!.created_at,
            ),
            source: '',
          }),
        )
      })
    }
  })

  it('reports an unknown action through the catalog', async () => {
    const pin = createPinnedContextTool(new ShortTermMemory())
    await expect(pin.execute({ action: 'nope' }, {})).rejects.toThrow(
      tr('tool_result.common.unknown_action', { action: 'nope' }),
    )
    expect(text(await pin.execute({ action: 'list' }, {}))).toBe(tr('tool_result.pin.none'))
  })
})

describe('clear_short_term_memory compresses in the background (T10)', () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  /** How long the mock summary model takes; the tool must not wait that long. */
  const SUMMARY_DELAY_MS = 250
  type PreCompressCall = [compressing: WireMessage[], fullSnapshot: WireMessage[]]

  // The subconscious hook receives the harness's brain and memory, so it is built by a factory.
  function compressionHarness(
    makeOnPreCompress?: (ctx: {
      brain: Brain
      shortTerm: ShortTermMemory
    }) => SystemToolsOptions['onPreCompress'],
  ): {
    brain: Brain
    shortTerm: ShortTermMemory
    inbox: InboxWatcher
    clear: Tool
  } {
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', async () => {
        await sleep(SUMMARY_DELAY_MS)
        return 'A summary of the earlier conversation.'
      }),
    )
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
      cycle_count: 0,
      setup_mode: false,
      restart_requested: false,
    }
    const onPreCompress = makeOnPreCompress?.({ brain, shortTerm })
    const clear = createSystemTools({ brain, shortTerm, state, inbox, onPreCompress }).find(
      (tool) => tool.definition.name === 'clear_short_term_memory',
    )!
    return { brain, shortTerm, inbox, clear }
  }

  /** The assistant tool call that is asking for the compression; it must survive it. */
  const openTail: WireMessage = {
    role: 'assistant',
    content: '',
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: { name: 'clear_short_term_memory', arguments: '{}' },
      },
    ],
  }
  const earlier = (index: number): WireMessage => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `message ${index}`,
  })
  const fill = (shortTerm: ShortTermMemory, count: number): void => {
    for (let index = 0; index < count; index += 1) shortTerm.append(earlier(index))
    shortTerm.append(openTail)
  }

  async function waitForCompression(shortTerm: ShortTermMemory): Promise<void> {
    await vi.waitFor(
      () => {
        expect(shortTerm.compressionInProgress).toBe(false)
      },
      { timeout: 10_000, interval: 20 },
    )
  }

  /** The completion notice for `count` messages, with its timing relaxed. */
  function completionNotice(count: number): RegExp {
    const literal = tr('notification.full_compression_done', { count, seconds: 'SECONDS' })
    return new RegExp(
      `^${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('SECONDS', '\\d+\\.\\d')}$`,
    )
  }

  it('reports nothing to compress before busy, without notifying the subconscious', async () => {
    const calls: PreCompressCall[] = []
    const { clear, shortTerm } = compressionHarness(() => async (...args) => {
      calls.push(args)
    })

    expect(text(await clear.execute({}, {}))).toBe(tr('tool_result.system.compress_empty'))
    // The tool's own open tool call is kept, so on its own there is nothing to compress.
    shortTerm.append(openTail)
    expect(text(await clear.execute({}, {}))).toBe(tr('tool_result.system.compress_empty'))
    expect(calls).toEqual([])
  })

  it('returns compress_started at once, then reports the finished pass to the inbox', async () => {
    const calls: PreCompressCall[] = []
    const { clear, shortTerm, inbox } = compressionHarness(() => async (...args) => {
      calls.push(args)
    })
    fill(shortTerm, 4)

    const started = Date.now()
    expect(text(await clear.execute({}, {}))).toBe(tr('tool_result.system.compress_started'))
    // The summary model needs 250 ms, so the tool must not have waited for it.
    expect(Date.now() - started).toBeLessThan(SUMMARY_DELAY_MS)
    expect(shortTerm.compressionInProgress).toBe(true)
    expect(shortTerm.all()).toHaveLength(5)
    expect(inbox.size).toBe(0)

    // The stable prefix goes to the subconscious; the full snapshot includes the open tail.
    expect(calls).toHaveLength(1)
    const [compressing, fullSnapshot] = calls[0]!
    expect(compressing.map((message) => message.content)).toEqual([
      'message 0',
      'message 1',
      'message 2',
      'message 3',
    ])
    expect(fullSnapshot).toHaveLength(5)
    expect(fullSnapshot.at(-1)).toBe(shortTerm.all().at(-1))

    // Asking again while the pass runs is refused.
    expect(text(await clear.execute({}, {}))).toBe(tr('tool_result.system.compress_busy'))

    await waitForCompression(shortTerm)
    // Only the open tool-call tail is left; the result of this call is appended after it.
    expect(shortTerm.all()).toHaveLength(1)
    expect(shortTerm.all()[0]).toMatchObject({ role: 'assistant', tool_calls: openTail.tool_calls })
    const events = inbox.getPending()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ participant_id: 'system', source: 'memory_compression' })
    expect(events[0]?.content).toMatch(completionNotice(4))
  })

  it('still compresses when the subconscious notification fails', async () => {
    const { clear, shortTerm, inbox } = compressionHarness(() => async () => {
      throw new Error('subconscious offline')
    })
    fill(shortTerm, 3)
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })

    try {
      expect(text(await clear.execute({}, {}))).toBe(tr('tool_result.system.compress_started'))
      await waitForCompression(shortTerm)
    } finally {
      resetLogging()
    }
    expect(shortTerm.all()).toHaveLength(1)
    expect(inbox.getPending()[0]?.content).toMatch(completionNotice(3))
    // The failure only kept the subconscious out of the compression: a warning with its cause.
    expect(lines).toContainEqual(
      expect.stringMatching(
        /WARNING +\| \[core\.tools\.system\] Pre-compress subconscious notification failed: subconscious offline$/,
      ),
    )
  })

  it('reports a failed background compression with its cause, and still tells the inbox', async () => {
    const { clear, shortTerm, inbox } = compressionHarness()
    fill(shortTerm, 3)
    vi.spyOn(shortTerm, 'compressMessages').mockRejectedValue(new Error('summary model down'))
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })

    // `getPending()` drains the inbox, so the notice is kept as soon as it is there.
    let notices: string[] = []
    try {
      expect(text(await clear.execute({}, {}))).toBe(tr('tool_result.system.compress_started'))
      await vi.waitFor(() => {
        notices = inbox.getPending().map((event) => event.content)
        expect(notices).toHaveLength(1)
      })
    } finally {
      resetLogging()
      vi.restoreAllMocks()
    }
    const notice = tr('memory.full_compression_failed', { error: 'Error: summary model down' })
    expect(notices).toEqual([notice])
    expect(lines).toContainEqual(
      expect.stringMatching(new RegExp(`WARNING +\\| \\[core\\.tools\\.system\\] ${notice}`)),
    )
  })

  it('gives way when the notification itself already compressed everything', async () => {
    const { clear, shortTerm, inbox } = compressionHarness(({ brain, shortTerm }) => async () => {
      // A subconscious mode that starts its own full pass while being notified.
      await shortTerm.compressMessages(brain, { trigger: 'automatic', keepTailCount: 0 })
    })
    fill(shortTerm, 3)

    const out = text(await clear.execute({}, {}))
    expect(out).toBe(tr('tool_result.system.compress_empty'))
    expect(inbox.size).toBe(0)
    await waitForCompression(shortTerm)
  })
})

describe('sleep says what it is waiting for', () => {
  it('requires a valid sleep state and reports sleep transitions in both locales', async () => {
    const { brain, shortTerm, state } = harness()
    const inbox = new InboxWatcher()
    const events: string[] = []
    const sleep = createSystemTools({
      brain,
      shortTerm,
      state,
      inbox,
      onSleepEnter: (sleepState) => events.push(`enter:${sleepState}:${state.sleep_state}`),
      onSleepExit: (sleepState, outcome) =>
        events.push(`exit:${sleepState}:${outcome}:${String(state.sleep_state)}`),
    }).find((tool) => tool.definition.name === 'sleep')!

    expect(sleep.definition.parameters.required).toContain('state')
    await expect(withLocale('zh-CN', () => sleep.execute({ seconds: 10 }, {}))).rejects.toThrow(
      'idle 或 waiting',
    )
    await expect(
      withLocale('en', () => sleep.execute({ state: 'deep', seconds: 10 }, {})),
    ).rejects.toThrow('idle or waiting')

    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })

    try {
      // Outside passive mode, sleeping until the next event means nothing.
      await sleep.execute({ state: 'idle', seconds: 0 }, {})
      const waiting = sleep.execute({ state: 'waiting', seconds: 30 }, {})
      inbox.push({ participant_id: 'u1', content: 'wake up', source: 'test' })
      await waiting
    } finally {
      resetLogging()
    }
    expect(lines).toEqual([
      expect.stringMatching(
        /INFO +\| \[core\.tools\.system\] sleep\(0\) ignored \(not in passive mode\)$/,
      ),
      expect.stringMatching(
        /INFO +\| \[core\.tools\.system\] Entering sleep mode \(waiting\) for 30s$/,
      ),
    ])
    expect(events).toEqual(['enter:waiting:waiting', 'exit:waiting:woken:null'])
    expect(state.is_sleeping).toBe(false)
    expect(state.sleep_state).toBeNull()
  })
})
