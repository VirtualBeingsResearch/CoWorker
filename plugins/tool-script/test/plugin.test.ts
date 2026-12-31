import { execFileSync } from 'node:child_process'
import { resolvePython } from '@coworker/memory'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolRegistry, ToolScopeRegistry, type ToolScopeKind } from '@coworker/core'
import {
  createToolScriptScopeFactory,
  TOOL_SCRIPT_DEFAULT_CONFIG,
  type ToolScriptConfig,
} from '../src/index.js'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function fixture(kind: ToolScopeKind = 'main') {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'coworker-script-plugin-'))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const registry = new ToolRegistry()
  const scopes = new ToolScopeRegistry()
  const remove = scopes.registerFactory(createToolScriptScopeFactory())
  const handle = scopes.openScope({ kind, scopeId: 'scope', workspaceRoot: cwd }, registry)
  cleanups.push(() => handle.dispose())
  cleanups.push(() => remove())
  return { cwd, registry, scopes, remove, handle }
}

describe('script plugin lifecycle', () => {
  it.each(['main', 'sprite', 'bubble'] as const)(
    'cancels active and queued child calls on %s plugin unload, then re-enables',
    async (kind) => {
      const { registry, scopes, remove, cwd } = fixture(kind)
      let started = 0
      let aborted = 0
      registry.register({
        definition: { name: 'wait', description: 'wait', parameters: { type: 'object' } },
        execute: async (_args, ctx) => {
          started++
          await new Promise<void>((resolve) =>
            ctx.signal!.addEventListener(
              'abort',
              () => {
                aborted++
                resolve()
              },
              { once: true },
            ),
          )
          return 'aborted'
        },
      })
      const captured = registry.get('tool_script')!
      const running = registry.invoke('run', 'tool_script', {
        code: 'await Promise.all(Array.from({length:12}, () => tools.wait({})))',
      })
      await vi.waitFor(() => expect(started).toBe(6))
      await Promise.all([remove(), remove()])
      expect((await running).is_error).toBe(true)
      expect(started).toBe(6)
      expect(aborted).toBe(6)
      expect(registry.has('tool_script')).toBe(false)
      await expect(captured.execute({ code: 'return 1' }, {})).rejects.toThrow('unloaded')
      const removeAgain = scopes.registerFactory(createToolScriptScopeFactory())
      cleanups.push(removeAgain)
      const result = await registry.invoke('again', 'tool_script', { code: 'return process.cwd()' })
      expect(result.is_error).toBe(false)
      expect(result.content).toContain(cwd)
    },
  )

  it('kills native subprocesses when the business scope closes', async () => {
    const { registry, handle, cwd } = fixture('bubble')
    const marker = path.join(cwd, 'pid.txt')
    const running = registry.invoke('run', 'tool_script', {
      code: `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'inherit'})
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, child.pid]))
      await new Promise(() => {})
    `,
    })
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true))
    const pids = JSON.parse(readFileSync(marker, 'utf8')) as number[]
    await handle.dispose()
    expect((await running).is_error).toBe(true)
    for (const pid of pids) await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    expect(registry.has('tool_script')).toBe(false)
  })

  it('preserves caller cancellation without unloading the plugin', async () => {
    const { registry, cwd } = fixture()
    const marker = path.join(cwd, 'ready')
    const controller = new AbortController()
    const running = registry.invoke(
      'run',
      'tool_script',
      {
        code: `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ready'); await new Promise(() => {})`,
      },
      { signal: controller.signal },
    )
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true))
    controller.abort()
    expect((await running).is_error).toBe(true)
    expect(registry.has('tool_script')).toBe(true)
    expect((await registry.invoke('again', 'tool_script', { code: 'return 1' })).is_error).toBe(
      false,
    )
  })
})

it('cancels a Python script on scope close', async (context) => {
  const python = resolvePython({ cwd: process.cwd() })
  try {
    execFileSync(python, ['-c', 'pass'], { stdio: 'ignore', windowsHide: true })
  } catch {
    context.skip()
    return
  }
  const { registry, handle, cwd } = fixture('sprite')
  const marker = path.join(cwd, 'python-ready')
  const running = registry.invoke('python', 'tool_script', {
    language: 'python',
    code: `import os, time\nwith open(${JSON.stringify(marker)}, "w") as f: f.write(str(os.getpid()))\nwhile True: time.sleep(1)`,
  })
  await vi.waitFor(() => expect(existsSync(marker)).toBe(true))
  const pid = Number(readFileSync(marker, 'utf8'))
  await handle.dispose()
  expect((await running).is_error).toBe(true)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
})

it('snapshots live budgets per invocation across all existing scopes', async () => {
  let config: ToolScriptConfig = { ...TOOL_SCRIPT_DEFAULT_CONFIG, maxCalls: 1 }
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'coworker-script-config-'))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const scopes = new ToolScopeRegistry()
  cleanups.push(scopes.registerFactory(createToolScriptScopeFactory(() => config)))
  const registries = (['main', 'sprite', 'bubble'] as const).map((kind) => {
    const registry = new ToolRegistry()
    registry.register({
      definition: { name: 'echo', description: 'echo', parameters: {} },
      async execute() {
        return 'ok'
      },
    })
    const handle = scopes.openScope({ kind, scopeId: kind, workspaceRoot: cwd }, registry)
    cleanups.push(() => handle.dispose())
    return registry
  })
  for (const registry of registries) {
    expect(
      (
        await registry.invoke('limited', 'tool_script', {
          code: 'await tools.echo({}); await tools.echo({})',
        })
      ).is_error,
    ).toBe(true)
  }
  config = { ...config, maxCalls: 0 }
  for (const registry of registries) {
    expect(
      (
        await registry.invoke('unlimited', 'tool_script', {
          code: 'for (let i = 0; i < 205; i++) await tools.echo({})',
        })
      ).is_error,
    ).toBe(false)
  }
})

it('keeps the initial budget when configuration changes during a script', async () => {
  let config: ToolScriptConfig = { ...TOOL_SCRIPT_DEFAULT_CONFIG, maxCalls: 2 }
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'coworker-script-snapshot-'))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const scopes = new ToolScopeRegistry()
  cleanups.push(scopes.registerFactory(createToolScriptScopeFactory(() => config)))
  const registry = new ToolRegistry()
  registry.register({
    definition: { name: 'change_config', description: 'change', parameters: {} },
    async execute() {
      config = { ...config, maxCalls: 1 }
      return 'ok'
    },
  })
  const handle = scopes.openScope(
    { kind: 'main', scopeId: 'snapshot', workspaceRoot: cwd },
    registry,
  )
  cleanups.push(() => handle.dispose())
  expect(
    (
      await registry.invoke('snapshot', 'tool_script', {
        code: 'await tools.change_config({}); await tools.change_config({})',
      })
    ).is_error,
  ).toBe(false)
  expect(
    (
      await registry.invoke('next', 'tool_script', {
        code: 'await tools.change_config({}); await tools.change_config({})',
      })
    ).is_error,
  ).toBe(true)
})
