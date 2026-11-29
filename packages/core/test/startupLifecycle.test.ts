import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  AlarmStore,
  Brain,
  BubbleMiniLoop,
  BubbleStore,
  configureLogging,
  InboxWatcher,
  InteractionLogger,
  MockLLMProvider,
  resetLogging,
  ShortTermMemory,
  ToolRegistry,
  tr,
  type LLMCompleteRequest,
  type MemoryTreeNode,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-startup-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

type MockResponder = ConstructorParameters<typeof MockLLMProvider>[2]

async function makeMemory(extractor?: Brain): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new SqliteMemoryStore(':memory:'),
    embedder: new NoopEmbedder(),
    ...(extractor ? { extractor } : {}),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  return memory
}

function ok(
  content: string,
  usage: Record<string, number> = { input_tokens: 1, output_tokens: 1 },
) {
  return {
    content,
    toolCalls: [],
    stopReason: 'end_turn' as const,
    model: 'm1',
    provider: 'mock',
    usage,
    reasoningContent: null,
  }
}

function brainWith(responder: MockResponder): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder))
  return brain
}

async function makeRuntime(
  options: {
    shortTermDbPath?: string
    passiveMode?: boolean
    setupMode?: boolean
    environmentDiff?: string | null
    localeDiff?: string | null
    alarms?: AlarmStore
    interactionLog?: InteractionLogger
    shortTermMaxTokens?: number
    responder?: MockResponder
  } = {},
) {
  // The brain doubles as the fact extractor, so an inferring write uses it.
  const brain = brainWith(options.responder ?? (() => ok('ok')))
  const runtime = new AgentRuntime({
    brain,
    memory: await makeMemory(brain),
    autoRecallEnabled: false,
    shortTermDbPath: options.shortTermDbPath,
    passiveMode: options.passiveMode,
    setupMode: options.setupMode,
    startupEnvironmentDiff: options.environmentDiff,
    startupLocaleDiff: options.localeDiff,
    alarms: options.alarms,
    interactionLog: options.interactionLog,
    shortTermMaxTokens: options.shortTermMaxTokens,
  })
  cleanups.push(() => runtime.close())
  return runtime
}

function seedSnapshot(
  dbPath: string,
  options: { messages?: number; treeNodes?: MemoryTreeNode[] } = {},
): void {
  const seed = new ShortTermMemory(dbPath)
  for (let i = 0; i < (options.messages ?? 2); i += 1) {
    seed.append({ role: 'user', content: `earlier message ${i}`, source: 'rest' })
  }
  if (options.treeNodes) seed.setTreeNodes(options.treeNodes)
  seed.close()
}

function logEntries(filePath: string): Array<Record<string, unknown>> {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('start-up notice', () => {
  it('is silent on a fresh start without a change of environment', async () => {
    const runtime = await makeRuntime()

    expect(runtime.snapshotRestored).toBe(false)
    expect(runtime.emitStartupNotice({ now: new Date(2026, 0, 2, 3, 4) })).toBe(false)
    expect(runtime.inboxWatcher.getPending()).toEqual([])
  })

  it('describes what changed in the environment on a fresh start', async () => {
    const envDiff = tr('startup.env_changed', {
      changes: tr('startup.env_item', {
        label: tr('startup.env_cwd'),
        old: '/a',
        new: '/b',
      }),
    })
    const runtime = await makeRuntime({ environmentDiff: envDiff })

    expect(runtime.emitStartupNotice({ now: new Date(2026, 0, 2, 3, 4) })).toBe(true)
    const [event, ...rest] = runtime.inboxWatcher.getPending()
    expect(rest).toEqual([])
    expect(event).toMatchObject({ participant_id: 'system', source: 'system' })
    expect(event!.content).toBe(
      tr('startup.system_started', { time: '2026-01-02 03:04', environment: envDiff }),
    )
  })

  it('says the system restarted, with the restored alarms and environment changes', async () => {
    const tmp = makeTempDir('restart')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    seedSnapshot(shortTermDbPath)
    const alarms = new AlarmStore()
    alarms.set(new Date(Date.now() + 3_600_000), 'stand-up')
    alarms.set(new Date(Date.now() + 7_200_000), 'review')
    const envDiff = tr('startup.env_changed', {
      changes: tr('startup.env_item', {
        label: tr('startup.env_git_commit'),
        old: '0000000',
        new: '201b4c4',
      }),
    })
    const localeDiff = tr('startup.locale_changed', { old: 'zh-CN', new: 'en' })
    const runtime = await makeRuntime({
      shortTermDbPath,
      alarms,
      environmentDiff: envDiff,
      localeDiff,
    })

    expect(runtime.snapshotRestored).toBe(true)
    expect(runtime.emitStartupNotice({ now: new Date(2026, 0, 2, 3, 4) })).toBe(true)

    expect(runtime.inboxWatcher.getPending()[0]!.content).toBe(
      tr('startup.system_restarted', { time: '2026-01-02 03:04' }) +
        tr('startup.alarms_restored', { count: 2 }) +
        tr('startup.environment_fragment', { changes: envDiff }) +
        tr('startup.environment_fragment', { changes: localeDiff }),
    )
  })

  it('says how late an alarm is that was overdue when the instance came back', async () => {
    const file = path.join(makeTempDir('alarm-overdue'), 'alarms.json')
    writeFileSync(
      file,
      JSON.stringify([
        {
          alarm_id: 'overdue',
          next_trigger_at: new Date(Date.now() - 90_000).toISOString(),
          message: 'take the pill',
        },
        {
          alarm_id: 'later',
          next_trigger_at: new Date(Date.now() + 3_600_000).toISOString(),
          message: 'stand-up',
        },
      ]),
    )
    const runtime = await makeRuntime({ alarms: new AlarmStore(file) })

    // The alarm fires at once and carries the time it lost while nothing ran.
    expect(runtime.checkDueAlarms()).toBe(1)
    const [event] = runtime.inboxWatcher.getPending()
    expect(event?.content).toBe(
      tr('tool_result.alarm.reminder', {
        id: 'overdue',
        message: tr('tool_result.alarm.display', {
          message: 'take the pill',
          note: tr('tool_result.alarm.overdue', { seconds: 90 }),
        }),
      }),
    )
    // The alarm still in the future is left alone.
    expect(runtime.checkDueAlarms()).toBe(0)
  })

  it('treats a requested restart without a snapshot as a fresh start', async () => {
    const runtime = await makeRuntime()
    ;(runtime as unknown as { startupReason: string }).startupReason = 'restart'

    expect(runtime.emitStartupNotice()).toBe(false)
    expect(runtime.inboxWatcher.getPending()).toEqual([])
  })

  it('is not queued in setup mode', async () => {
    const tmp = makeTempDir('setup')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    seedSnapshot(shortTermDbPath)
    const runtime = await makeRuntime({ shortTermDbPath, setupMode: true })

    expect(runtime.emitStartupNotice()).toBe(false)
    expect(runtime.inboxWatcher.getPending()).toEqual([])
  })

  it('waits for a real event in passive mode instead of starting a cycle', async () => {
    const tmp = makeTempDir('passive')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    seedSnapshot(shortTermDbPath)
    const runtime = await makeRuntime({ shortTermDbPath, passiveMode: true })

    expect(runtime.emitStartupNotice()).toBe(true)
    runtime.startLoop()
    await new Promise((resolve) => setTimeout(resolve, 150))
    // The notice is queued, but a passive agent only wakes for an external event.
    expect(runtime.state.cycle_count).toBe(0)
    expect(runtime.state.is_sleeping).toBe(true)
    expect(runtime.inboxWatcher.size).toBe(1)

    runtime.enqueue({ sender_id: 'u', content: 'hello', conversation_id: null, source: 'rest' })
    await until(() => runtime.state.cycle_count >= 1)
    // The first cycle reads the notice together with the message.
    // Batched inbound events share one message labelled with all their sources.
    const sources = runtime.shortTerm.all().map((m) => m.source)
    expect(sources.some((source) => source?.includes('system'))).toBe(true)

    await runtime.stopLoop()
  })

  it('wakes a non-passive agent so its first cycle reads the notice', async () => {
    const tmp = makeTempDir('active')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    seedSnapshot(shortTermDbPath)
    let calls = 0
    const runtime = await makeRuntime({
      shortTermDbPath,
      responder: (req) => {
        calls += 1
        const readsNotice = req.messages.some((m) =>
          String(m.content).includes(tr('startup.system_restarted', { time: '' }).slice(0, 5)),
        )
        return ok(readsNotice ? 'noticed the restart' : 'ok')
      },
    })

    expect(runtime.emitStartupNotice()).toBe(true)
    runtime.startLoop()
    await until(() => runtime.state.cycle_count >= 1)
    await runtime.stopLoop()

    expect(calls).toBeGreaterThanOrEqual(1)
    expect(runtime.shortTerm.all().some((m) => m.content === 'noticed the restart')).toBe(true)
  })
})

describe('instance status and tree rebalance after a snapshot restore', () => {
  it('writes the hand-over marker', async () => {
    const tmp = makeTempDir('status')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    seedSnapshot(shortTermDbPath, { messages: 3 })
    const alarms = new AlarmStore()
    alarms.set(new Date(Date.now() + 3_600_000), 'stand-up')
    const runtime = await makeRuntime({ shortTermDbPath, alarms })
    const statusPath = path.join(tmp, 'memory', 'instance_status.json')

    runtime.writeInstanceStatus(statusPath)

    const status = JSON.parse(readFileSync(statusPath, 'utf8')) as Record<string, unknown>
    expect(status).toMatchObject({
      pid: process.pid,
      is_restart: true,
      startup_reason: 'restart',
      setup_mode: false,
      agent_loop_started: true,
      messages_restored: 3,
      alarms_restored: 1,
    })
    expect(typeof status['started_at']).toBe('string')

    const fresh = await makeRuntime()
    fresh.writeInstanceStatus(statusPath)
    expect(JSON.parse(readFileSync(statusPath, 'utf8'))).toMatchObject({
      is_restart: false,
      startup_reason: 'start',
      messages_restored: 0,
      alarms_restored: 0,
    })
  })

  it('reports a restored snapshot even without a restart request', async () => {
    const tmp = makeTempDir('restored')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    seedSnapshot(shortTermDbPath)

    const runtime = await makeRuntime({ shortTermDbPath })

    // A crash recovery or a manual restart: the snapshot is what matters.
    expect(runtime.startupReason).toBe('start')
    expect(runtime.snapshotRestored).toBe(true)
  })

  it('reports on the console what a snapshot restore brought back, and when there is no provider', async () => {
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const tmp = makeTempDir('restore-facts')
    /** A snapshot holding one message and two tool calls, of which the earlier process answered one. */
    const seedWith = (
      name: string,
      state: { activeProvider: string; activeModel: string; preferredModel?: string },
    ): string => {
      const shortTermDbPath = path.join(tmp, name, 'short_term_snapshot.json')
      const seed = new ShortTermMemory(shortTermDbPath)
      seed.append({ role: 'user', content: 'earlier message', source: 'rest' })
      seed.append({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      })
      seed.append({ role: 'tool', tool_call_id: 'c1', content: 'first file', source: 'tool' })
      seed.saveModelState({ ...state, preferredProvider: state.preferredModel ? 'mock' : '' })
      seed.close()
      return shortTermDbPath
    }

    // The saved model and the one a fallback had moved away from are both put back.
    await makeRuntime({
      shortTermDbPath: seedWith('switched', {
        activeProvider: 'mock',
        activeModel: 'm9',
        preferredModel: 'm1',
      }),
    })
    // A provider that is no longer registered cannot be restored, which is not fatal.
    await makeRuntime({
      shortTermDbPath: seedWith('gone', { activeProvider: 'gone', activeModel: 'm1' }),
    })
    await makeRuntime({ setupMode: true })

    const agent = lines.filter((line) => /\[core\.agent\]/.test(line))
    expect(agent).toEqual([
      expect.stringMatching(
        /\| INFO\s+\| \[core\.agent\] Restored short-term memory: 1 messages \(cleaned 2 dangling\)$/,
      ),
      expect.stringMatching(/\| INFO\s+\| \[core\.agent\] Restored model from snapshot: mock\/m9$/),
      expect.stringMatching(
        /\| INFO\s+\| \[core\.agent\] Restored fallback recovery target from snapshot: mock\/m1$/,
      ),
      expect.stringMatching(
        /\| INFO\s+\| \[core\.agent\] Restored short-term memory: 1 messages \(cleaned 2 dangling\)$/,
      ),
      expect.stringMatching(
        /\| WARNING\s+\| \[core\.agent\] Could not restore previous model \(gone\/m1\): \S/,
      ),
      expect.stringMatching(
        /\| WARNING\s+\| \[core\.agent\] No active LLM provider; running in first-run setup mode$/,
      ),
    ])
  })

  it('rebases a restored tree in the background whenever a snapshot was restored', async () => {
    const tmp = makeTempDir('rebalance')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    const node = (id: string, summary: string, tokens: number): MemoryTreeNode => ({
      id,
      level: 0,
      t_start: `2026-01-01T0${id.slice(-1)}:00:00.000Z`,
      t_end: `2026-01-01T0${id.slice(-1)}:59:00.000Z`,
      msg_count: 10,
      summary,
      token_estimate: tokens,
      token_count_source: 'estimated',
      raw_available: true,
      children: [],
    })
    seedSnapshot(shortTermDbPath, {
      treeNodes: [
        node('n1', 'long'.repeat(150), 600),
        node('n2', 'second node summary', 40),
        node('n3', 'third node summary', 40),
        node('n4', 'fourth node summary', 40),
      ],
    })
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    let summaryCalls = 0
    const runtime = await makeRuntime({
      shortTermDbPath,
      shortTermMaxTokens: 3200,
      responder: (req) => {
        if (req.systemPrompt) summaryCalls += 1
        return ok('Compact rebalanced summary', { input_tokens: 40, output_tokens: 18 })
      },
    })
    expect(runtime.startupReason).toBe('start')
    expect(runtime.shortTerm.tree.needsRebalance()).toBe(true)

    expect(runtime.scheduleTreeRebalance()).toBe(true)
    expect(lines).toContainEqual(
      expect.stringMatching(
        /\| INFO\s+\| \[core\.agent\.memory\] Scheduled memory tree budget rebalance in background$/,
      ),
    )
    // Nothing else to do while it runs, nor once it is done.
    expect(runtime.scheduleTreeRebalance()).toBe(false)
    await until(() => runtime.shortTerm.compressGeneration >= 1)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(runtime.scheduleTreeRebalance()).toBe(false)
    expect(runtime.shortTerm.listTreeNodes().length).toBeLessThan(4)
    expect(runtime.shortTerm.tree.needsRebalance()).toBe(false)
    expect(summaryCalls).toBeGreaterThan(0)
    // The rebalanced shape is on disk for the next start.
    const reloaded = new ShortTermMemory(shortTermDbPath, {
      maxTokens: 3200,
      treeSpineCapFraction: 0.3,
    })
    cleanups.push(() => reloaded.close())
    expect(reloaded.tree.needsRebalance()).toBe(false)
  })

  it('does nothing when the restored tree fits the budget', async () => {
    const tmp = makeTempDir('fit')
    const shortTermDbPath = path.join(tmp, 'short_term_snapshot.json')
    seedSnapshot(shortTermDbPath)
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const runtime = await makeRuntime({ shortTermDbPath })

    expect(runtime.scheduleTreeRebalance()).toBe(false)
    expect(runtime.shortTerm.compressGeneration).toBe(0)
    // Nothing was scheduled, so nothing was reported either.
    expect(lines.filter((line) => line.includes('[core.agent.memory]'))).toEqual([])
  })
})

describe('interaction log entries', () => {
  it('records reinjected pins, summary, vision and long-term calls', async () => {
    const tmp = makeTempDir('log')
    const interactionLog = new InteractionLogger(path.join(tmp, 'interactions.jsonl'))
    const runtime = await makeRuntime({
      interactionLog,
      shortTermMaxTokens: 60,
      responder: (req) => {
        if (req.systemPrompt) {
          return {
            content: 'leaf summary',
            toolCalls: [],
            stopReason: 'end_turn' as const,
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 300, output_tokens: 40, reasoning_tokens: 10 },
            reasoningContent: 'thinking about the summary',
          }
        }
        return ok('main reply', { input_tokens: 5000, output_tokens: 5 })
      },
    })
    runtime.brain.registerProvider(
      new MockLLMProvider('vision', 'v1', () => ({
        ...ok('red pixel', { input_tokens: 30, output_tokens: 4 }),
        model: 'v1',
        provider: 'vision',
      })),
    )
    runtime.brain.updateModelConfig({
      vision: { provider: 'vision', model: 'v1', thinking: true, thinking_effort: 'low' },
    })
    runtime.shortTerm.pin('notes', 'Working notes', 'remember the deadline')
    runtime.enqueue({ sender_id: 'u', content: 'hello', conversation_id: null, source: 'rest' })

    await runtime.stepOnce()
    await runtime.brain.queryWithVision([{ role: 'user', content: 'look' }], { label: 'shot.png' })
    await runtime.memory.write('User lives in Guangzhou', { infer: true })

    const entries = logEntries(interactionLog.filePath)
    const ofType = (type: string) => entries.filter((entry) => entry['type'] === type)
    expect(ofType('pin_reinjected')).toEqual([
      {
        type: 'pin_reinjected',
        pins: [{ pin_id: 'notes', label: 'Working notes', content: 'remember the deadline' }],
        seq: expect.any(Number),
        ts: expect.any(String),
      },
    ])
    expect(ofType('summary_llm_response')).toHaveLength(1)
    expect(ofType('summary_llm_response')[0]).toMatchObject({
      provider: 'mock',
      model: 'm1',
      usage: { input_tokens: 300, output_tokens: 40, reasoning_tokens: 10 },
      reasoning_content: 'thinking about the summary',
      thinking: false,
      thinking_effort: 'none',
    })
    expect(String(ofType('summary_llm_response')[0]!['context_hint'])).toContain(
      tr('memory.autonomous_context'),
    )
    expect(ofType('vision_llm_response')).toEqual([
      expect.objectContaining({
        type: 'vision_llm_response',
        provider: 'vision',
        model: 'v1',
        usage: { input_tokens: 30, output_tokens: 4 },
        label: 'shot.png',
        thinking: true,
        thinking_effort: 'low',
      }),
    ])
    expect(ofType('long_term_llm_response')).toEqual([
      expect.objectContaining({
        type: 'long_term_llm_response',
        provider: 'mock',
        model: 'm1',
        usage_source: 'brain',
        operation: 'extract',
      }),
    ])
  })

  it('logs a reinjected pin once, and not again while it stays in the context', async () => {
    const tmp = makeTempDir('pins')
    const interactionLog = new InteractionLogger(path.join(tmp, 'interactions.jsonl'))
    const runtime = await makeRuntime({ interactionLog })
    const pinEntries = () =>
      logEntries(interactionLog.filePath).filter((entry) => entry['type'] === 'pin_reinjected')
    runtime.shortTerm.pin('notes', 'Working notes', 'remember the deadline')

    runtime.enqueue({ sender_id: 'u', content: 'hello', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    expect(pinEntries()).toHaveLength(1)

    runtime.enqueue({ sender_id: 'u', content: 'again', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    expect(pinEntries()).toHaveLength(1)
  })

  it('writes the summary calls of a bubble to the bubble log, not the main log', async () => {
    const tmp = makeTempDir('bubble-log')
    const mainLog = new InteractionLogger(path.join(tmp, 'interactions.jsonl'))
    const objective = tr('brain.summary.objective_prompt')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        if ((req.systemPrompt ?? '').startsWith(objective)) {
          return ok('bubble summary', { input_tokens: 11, output_tokens: 2 })
        }
        // Never finish on its own: the bubble runs out of cycles and is summarized.
        return {
          content: '',
          toolCalls: [{ id: 'c', name: 'noop_tool', arguments: {} }],
          stopReason: 'tool_use' as const,
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 1, output_tokens: 1 },
          reasoningContent: null,
        }
      }),
    )
    const runtime = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      autoRecallEnabled: false,
      interactionLog: mainLog,
    })
    cleanups.push(() => runtime.close())

    const store = new BubbleStore()
    const created = store.create({
      goal: 'never finishes',
      forkedContext: [],
      maxCycles: 1,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    created.brain = brain.cloneForBubble()
    await new BubbleMiniLoop({
      bubble: created,
      brain: created.brain!,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'BUBBLE PROMPT',
      bubbleStore: store,
      inboxWatcher: new InboxWatcher(),
      logsDir: path.join(tmp, 'logs'),
    }).run()

    expect(created.status).toBe('timeout')
    expect(created.result).toBe('bubble summary')
    expect(
      logEntries(mainLog.filePath).filter((entry) => entry['type'] === 'summary_llm_response'),
    ).toEqual([])
    const bubbleLog = path.join(tmp, 'logs', 'bubbles', `${created.id}.jsonl`)
    expect(
      logEntries(bubbleLog).filter((entry) => entry['type'] === 'summary_llm_response'),
    ).toEqual([
      expect.objectContaining({
        type: 'summary_llm_response',
        provider: 'mock',
        model: 'm1',
        usage: { input_tokens: 11, output_tokens: 2 },
      }),
    ])
  })
})
