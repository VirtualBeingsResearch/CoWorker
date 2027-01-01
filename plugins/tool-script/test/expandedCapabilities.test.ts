import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolRegistry, ToolScopeRegistry, type ToolScopeKind } from '@coworker/core'
import { createCodeExecScopeFactory } from '@coworker/plugin-tool-code-exec'
import { OpenAIChannel, createClientTool } from '@coworker/plugin-channel-openai-compat'
import { createToolScriptScopeFactory } from '../src/index.js'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function scope(kind: ToolScopeKind) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'coworker-script-expanded-'))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const registry = new ToolRegistry()
  const scopes = new ToolScopeRegistry()
  cleanups.push(scopes.registerFactory(createCodeExecScopeFactory()))
  cleanups.push(scopes.registerFactory(createToolScriptScopeFactory()))
  const handle = scopes.openScope(
    { kind, scopeId: kind, workspaceRoot: cwd, codeHardTimeoutMs: 30_000 },
    registry,
  )
  cleanups.push(() => handle.dispose())
  return registry
}

describe('script code-job orchestration', () => {
  it.each(['main', 'sprite', 'bubble'] as const)(
    'starts, polls and cancels jobs in the %s runner',
    async (kind) => {
      const registry = scope(kind)
      const result = await registry.invoke('jobs', 'tool_script', {
        code: `
        const started = (await tools.execute_code({ code: "setInterval(() => {}, 1000)" })).content
        const jobId = started.match(/job_id=([^\\s]+)/)[1]
        const before = await tools.get_code_result({ job_id: jobId })
        const killed = await tools.kill_code_job({ job_id: jobId })
        const after = await tools.get_code_result({ job_id: jobId })
        return { jobId, before: before.content, killed: killed.content, after: after.content }
      `,
      })
      expect(result.is_error, result.content).toBe(false)
      expect(result.content).toContain('[running]')
      expect(result.content).toContain('calls=4')
      const isolated = scope(kind)
      const missing = await isolated.invoke('missing', 'get_code_result', {
        job_id: (JSON.parse(result.content.split('\n---\n')[0]!) as { jobId: string }).jobId,
      })
      expect(missing.is_error).toBe(true)
    },
  )

  it('retains background jobs after successful script completion', async () => {
    const registry = scope('main')
    const result = await registry.invoke('start', 'tool_script', {
      code: 'return (await tools.execute_code({code: "setInterval(() => {}, 1000)"})).content.match(/job_id=([^\\s]+)/)[1]',
    })
    expect(result.is_error, result.content).toBe(false)
    const id = result.content.split('\n---\n')[0]!
    const snapshot = await registry.invoke('poll', 'get_code_result', { job_id: id })
    expect(snapshot.is_error).toBe(false)
    expect(snapshot.content).toContain('[running]')
    expect((await registry.invoke('kill', 'kill_code_job', { job_id: id })).is_error).toBe(false)
  })
})

it('dispatches a client tool and returns its acknowledgment without inventing the client result', async () => {
  const registry = scope('main')
  const channel = new OpenAIChannel({ timeoutMs: 2000 })
  registry.register(createClientTool(channel))
  const turn = await channel.startUserTurn({
    participantId: 'openai:api',
    conversationId: 'script',
    userText: 'weather',
    catalog: new Map([['get_weather', { name: 'get_weather' }]]),
    stream: false,
  })
  const result = await registry.invoke('client', 'tool_script', {
    code: 'return await tools.call_client_tool({ participant_id: "openai:api", conversation_id: "script", name: "get_weather", arguments: { city: "Guangzhou" } })',
  })
  expect(result.is_error, result.content).toBe(false)
  const completion = await turn.completion
  expect(completion.kind).toBe('tool_calls')
  expect(completion.toolCalls).toMatchObject([
    { name: 'get_weather', arguments: '{"city":"Guangzhou"}' },
  ])
  expect(result.content).toContain('get_weather')
})

it('preserves scope interception for tools removed from the script blacklist', async () => {
  const parent = scope('main')
  const child = parent.scoped({ intercepts: { execute_code: 'scope denied' } })
  const { createToolScriptTool } = await import('../src/index.js')
  const { createScopedToolInvoker } = await import('@coworker/core')
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'coworker-script-intercept-'))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const script = createToolScriptTool({ cwd, getTools: () => createScopedToolInvoker(child) })
  const result = await script.execute(
    { code: 'await tools.call("execute_code", {code: "return 1"})' },
    {},
  )
  expect(result).toMatchObject({ is_error: true })
})
