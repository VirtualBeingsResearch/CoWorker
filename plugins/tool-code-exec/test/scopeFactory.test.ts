import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodeJobEventHub, ToolRegistry, ToolScopeRegistry } from '@coworker/core'
import { PLUGIN_API_VERSION, validatePluginManifest } from '@coworker/plugin-sdk'
import {
  createCodeExecScopeFactory,
  createToolCodeExecPlugin,
  TOOL_CODE_EXEC_PLUGIN_ID,
} from '../src/index.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function tempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-code-exec-scope-'))
  dirs.push(dir)
  return dir
}

function jobIdOf(content: string): string {
  const id = /job_id=([0-9a-f]{8})/.exec(content)?.[1]
  expect(id).toBeTruthy()
  return id!
}

describe('builtin:tool-code-exec scoped factory', () => {
  it('validates its manifest and requires the tool service', () => {
    const plugin = createToolCodeExecPlugin()
    expect(validatePluginManifest(plugin.manifest)).toEqual([])
    expect(plugin.manifest.id).toBe(TOOL_CODE_EXEC_PLUGIN_ID)
    expect(plugin.manifest.apiVersion).toBe(PLUGIN_API_VERSION)
    expect(plugin.manifest.requires).toEqual(['core:tools'])
    expect(plugin.manifest.defaultEnabled).toBe(true)
  })

  it('attaches per-scope code tools and kills the scope runner when either side closes', async () => {
    const root = tempRoot()
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createCodeExecScopeFactory())

    const hub = new CodeJobEventHub()
    const published: string[] = []
    hub.onJobFinished((snapshot) => published.push(`${snapshot.job_id}:${snapshot.status}`))

    const mainRegistry = new ToolRegistry()
    const handle = toolScopes.openScope(
      {
        kind: 'main',
        scopeId: 'main',
        workspaceRoot: root,
        codeHardTimeoutMs: 20_000,
        codeJobDone: (snapshot) => hub.publish(snapshot),
      },
      mainRegistry,
    )
    expect(mainRegistry.has('execute_code')).toBe(true)
    expect(mainRegistry.has('get_code_result')).toBe(true)
    expect(mainRegistry.has('kill_code_job')).toBe(true)

    // A still-running job dies with the scope, and its finish lands on the hub.
    const started = await mainRegistry.invoke('t1', 'execute_code', {
      language: 'node',
      code: 'setTimeout(() => {}, 10_000)',
    })
    expect(started.is_error).toBe(false)
    const jobId = jobIdOf(started.content)

    await handle.dispose()
    expect(mainRegistry.has('execute_code')).toBe(false)
    expect(published).toContain(`${jobId}:killed`)
  })

  it('gives bubble scopes blocking tools without an inbox and reports sprite jobs by owner', async () => {
    const root = tempRoot()
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createCodeExecScopeFactory())

    const bubbleRegistry = new ToolRegistry()
    const bubbleHandle = toolScopes.openScope(
      { kind: 'bubble', scopeId: 'bbl_scope_test', workspaceRoot: root, codeHardTimeoutMs: 20_000 },
      bubbleRegistry,
    )
    // A bubble has no inbox, so a finished quick job returns inline instead of
    // announcing; `block=true` is accepted in this domain.
    const quick = await bubbleRegistry.invoke('b1', 'execute_code', {
      language: 'node',
      code: 'console.log("bubble-ok")',
    })
    expect(quick.is_error).toBe(false)
    expect(quick.content).toContain('bubble-ok')
    await bubbleHandle.dispose()
    expect(bubbleRegistry.has('execute_code')).toBe(false)

    // A sprite scope publishes its finished jobs to the sprite's own hub, so
    // the sprite's lifecycle triggers never observe another domain's jobs.
    const spriteRegistry = new ToolRegistry()
    const spriteHub = new CodeJobEventHub()
    const spriteJobs: string[] = []
    spriteHub.onJobFinished((snapshot) => spriteJobs.push(snapshot.job_id))
    const spriteHandle = toolScopes.openScope(
      {
        kind: 'sprite',
        scopeId: 'sprite:spr_scope_test',
        workspaceRoot: root,
        codeHardTimeoutMs: 20_000,
        codeJobDone: (snapshot) => spriteHub.publish(snapshot),
      },
      spriteRegistry,
    )
    const started = await spriteRegistry.invoke('s1', 'execute_code', {
      language: 'node',
      code: 'setTimeout(() => {}, 10_000)',
    })
    const spriteJobId = jobIdOf(started.content)
    await spriteRegistry.invoke('s2', 'kill_code_job', { job_id: spriteJobId })
    await vi.waitFor(() => expect(spriteJobs).toEqual([spriteJobId]), { timeout: 5_000 })
    await spriteHandle.dispose()
  })
})
