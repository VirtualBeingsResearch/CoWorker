import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  createSystemTools,
  InteractionLogger,
  InteractionLogStore,
  loadAndUpdateEnvSnapshot,
  MockLLMProvider,
  RestartRequestedError,
  ToolRegistry,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-restart-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('restart_self lifecycle and post-restart tool recovery', () => {
  it('cancels restart when preflight validation fails or times out', async () => {
    const store = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    cleanups.push(() => memory.close())

    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))

    let calledRestart = false
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools: new ToolRegistry(),
      idleSleepSeconds: 0,
    })
    cleanups.push(() => runtime.close())

    const failTools = new ToolRegistry()
    for (const t of createSystemTools({
      brain,
      shortTerm: runtime.shortTerm,
      state: runtime.state,
      inbox: runtime.inboxWatcher,
      validateBeforeRestart: async () => ({ ok: false, error: 'bad config' }),
      onRestartRequested: () => {
        calledRestart = true
      },
    })) {
      failTools.register(t)
    }

    const failed = await failTools.invoke('tc_fail', 'restart_self', {})
    expect(failed.is_error).toBe(true)
    expect(failed.content).toContain('bad config')
    expect(runtime.state.restart_requested).toBe(false)
    expect(calledRestart).toBe(false)

    const timeoutTools = new ToolRegistry()
    for (const t of createSystemTools({
      brain,
      shortTerm: runtime.shortTerm,
      state: runtime.state,
      inbox: runtime.inboxWatcher,
      validateBeforeRestart: async () => ({ ok: false, timedOut: true }),
      onRestartRequested: () => {
        calledRestart = true
      },
    })) {
      timeoutTools.register(t)
    }

    const timedOut = await timeoutTools.invoke('tc_timeout', 'restart_self', {})
    expect(timedOut.is_error).toBe(true)
    expect(runtime.state.restart_requested).toBe(false)
    expect(calledRestart).toBe(false)
  })

  it('propagates RestartRequestedError, preserves dangling tool_call on disk, and recovers tool_result on relaunch even in passiveMode', async () => {
    const tmp = makeTempDir('relaunch')
    const stDb = path.join(tmp, 'short_term_snapshot.json')

    const store1 = new SqliteMemoryStore(':memory:')
    const mem1 = new MemoryEngine({ store: store1, embedder: new NoopEmbedder() })
    await mem1.init()
    cleanups.push(() => mem1.close())

    const brain1 = new Brain('mock', 'm1')
    brain1.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: '',
        toolCalls: [{ id: 'call_restart_1', name: 'restart_self', arguments: {} }],
        stopReason: 'tool_use',
        model: 'm1',
        provider: 'mock',
        usage: { input_tokens: 10, output_tokens: 5 },
        reasoningContent: null,
      })),
    )

    let restartedHook: boolean
    const tools1 = new ToolRegistry()
    const runtime1 = new AgentRuntime({
      brain: brain1,
      memory: mem1,
      tools: tools1,
      shortTermDbPath: stDb,
      passiveMode: true,
      idleSleepSeconds: 0,
    })
    for (const t of createSystemTools({
      brain: brain1,
      shortTerm: runtime1.shortTerm,
      state: runtime1.state,
      inbox: runtime1.inboxWatcher,
      validateBeforeRestart: async () => ({ ok: true }),
      onRestartRequested: () => {
        restartedHook = true
        runtime1.requestRestart()
      },
    })) {
      tools1.register(t)
    }

    await expect(tools1.invoke('probe', 'restart_self', {})).rejects.toThrow(RestartRequestedError)
    // Reset flags cleanly before testing full AgentLoop cycle
    restartedHook = false
    runtime1.state.restart_requested = false

    runtime1.enqueue({
      sender_id: 'u1',
      content: 'please restart',
      conversation_id: null,
      source: 'rest',
    })
    runtime1.startLoop()

    // Wait for loop to execute cycle and exit cleanly on RestartRequestedError
    for (let i = 0; i < 40 && (runtime1.state.is_running || !restartedHook); i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }
    await runtime1.stopLoop()
    expect(restartedHook).toBe(true)
    expect(runtime1.state.restart_requested).toBe(true)
    expect(runtime1.state.is_running).toBe(false)

    // Verify no premature tool result or system_error was persisted before shutdown
    const tailBeforeClose = runtime1.shortTerm.all()
    const lastBeforeClose = tailBeforeClose.at(-1)
    expect(lastBeforeClose?.role).toBe('assistant')
    expect(lastBeforeClose?.tool_calls?.[0]?.['id']).toBe('call_restart_1')
    expect(tailBeforeClose.some((m) => m.source === 'system_error')).toBe(false)
    runtime1.close()

    // Simulate new worker process starting on the same shortTerm JSON snapshot in passiveMode=true
    const store2 = new SqliteMemoryStore(':memory:')
    const mem2 = new MemoryEngine({ store: store2, embedder: new NoopEmbedder() })
    await mem2.init()
    cleanups.push(() => mem2.close())

    let seenRestartToolResult = ''
    const brain2 = new Brain('mock', 'm1')
    brain2.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool')
        if (lastTool && typeof lastTool.content === 'string') {
          seenRestartToolResult = lastTool.content
        }
        return 'Back online after restart!'
      }),
    )

    const runtime2 = new AgentRuntime({
      brain: brain2,
      memory: mem2,
      tools: new ToolRegistry(),
      shortTermDbPath: stDb,
      passiveMode: true,
      idleSleepSeconds: 0,
    })
    cleanups.push(() => runtime2.close())

    expect(runtime2.recoveredFromRestartTool).toBe(true)
    const recoveredTail = runtime2.shortTerm.all().at(-1)
    expect(recoveredTail?.role).toBe('tool')
    expect(recoveredTail?.tool_call_id).toBe('call_restart_1')

    // Even in passiveMode=true, startLoop skips initial rest and completes the resumed turn
    runtime2.startLoop()
    for (let i = 0; i < 40 && !seenRestartToolResult; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }
    await runtime2.stopLoop()
    expect(
      seenRestartToolResult.includes('重启') || seenRestartToolResult.includes('Restart'),
    ).toBe(true)
    expect(runtime2.shortTerm.all().some((m) => m.content === 'Back online after restart!')).toBe(
      true,
    )
  })

  it('diffs env_snapshot.json, mirrors recovered tool results to InteractionLogger, and restores active/fallback models', async () => {
    const tmp = makeTempDir('parity')
    const stDb = path.join(tmp, 'short_term_snapshot.json')
    const logsDir = path.join(tmp, 'logs')
    const envSnapPath = path.join(tmp, 'env_snapshot.json')

    writeFileSync(
      envSnapPath,
      JSON.stringify({
        python_version: '3.14.4',
        os: 'LegacyOS 1.0',
        cwd: '/previous/workspace',
        runtime_locale: 'en',
      }),
      'utf8',
    )
    const snap = loadAndUpdateEnvSnapshot(envSnapPath, { runtimeLocale: 'zh-CN', cwd: tmp })
    expect(snap.envDiff).toContain('LegacyOS 1.0')
    expect(snap.localeDiff).toContain('en')
    expect(snap.environmentFragment.length).toBeGreaterThan(0)

    const store1 = new SqliteMemoryStore(':memory:')
    const mem1 = new MemoryEngine({ store: store1, embedder: new NoopEmbedder() })
    await mem1.init()
    cleanups.push(() => mem1.close())

    const brain1 = new Brain('mock', 'm1')
    brain1.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    brain1.registerProvider(new MockLLMProvider('backup', 'b1', () => 'ok'))

    const rt1 = new AgentRuntime({
      brain: brain1,
      memory: mem1,
      tools: new ToolRegistry(),
      shortTermDbPath: stDb,
      idleSleepSeconds: 0,
    })
    brain1.switchModel('backup', 'b1')
    brain1.restoreFallbackState('mock', 'm1')
    rt1.syncModelState()

    rt1.shortTerm.append({
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_r1', type: 'function', function: { name: 'restart_self', arguments: '{}' } },
        {
          id: 'call_s1',
          type: 'function',
          function: { name: 'sleep', arguments: '{"seconds":30}' },
        },
      ],
    })
    rt1.close()

    const store2 = new SqliteMemoryStore(':memory:')
    const mem2 = new MemoryEngine({ store: store2, embedder: new NoopEmbedder() })
    await mem2.init()
    cleanups.push(() => mem2.close())

    const brain2 = new Brain('mock', 'm1')
    brain2.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    brain2.registerProvider(new MockLLMProvider('backup', 'b1', () => 'ok'))
    const ilog2 = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))

    const rt2 = new AgentRuntime({
      brain: brain2,
      memory: mem2,
      tools: new ToolRegistry(),
      shortTermDbPath: stDb,
      interactionLog: ilog2,
      startupEnvironment: snap.environmentFragment,
      idleSleepSeconds: 0,
    })
    cleanups.push(() => rt2.close())

    expect(rt2.startupReason).toBe('restart')
    expect(rt2.recoveredFromRestartTool).toBe(true)
    expect(brain2.currentProvider).toBe('backup')
    expect(brain2.currentModel).toBe('b1')
    expect(brain2.getRecoveryTarget()).toEqual({ provider: 'mock', model: 'm1' })

    const restartToolMsg = rt2.shortTerm.all().find((m) => m.tool_call_id === 'call_r1')
    expect(typeof restartToolMsg?.content === 'string' ? restartToolMsg.content : '').toContain(
      'LegacyOS 1.0',
    )

    const logged = new InteractionLogStore(logsDir)
      .readAll()
      .filter((e) => e.type === 'tool_result')
    expect(logged.some((e) => e['id'] === 'call_r1' && e['name'] === 'restart_self')).toBe(true)
    expect(logged.some((e) => e['id'] === 'call_s1' && e['name'] === 'sleep')).toBe(true)
  })
})
