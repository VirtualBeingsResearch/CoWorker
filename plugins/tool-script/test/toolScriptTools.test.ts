import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { configureLocale, withLocale } from '@coworker/i18n'
import { trToolScript as tr } from '../src/i18n.js'
import type { ToolCall } from '@coworker/contracts'
import { FileMemoryStore, MemoryEngine, NoopEmbedder, resolvePython } from '@coworker/memory'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Brain,
  BubbleMiniLoop,
  BubbleStore,
  createFileTools,
  InboxWatcher,
  InteractionLogger,
  MockLLMProvider,
  SpriteManager,
  ToolRegistry,
  UsageStatsStore,
  type Tool,
  type ToolContext,
  ToolScopeRegistry,
  createScopedToolInvoker,
  createToolInvocationObserver,
} from '@coworker/core'
import {
  createToolScriptTool,
  createToolScriptScopeFactory,
  TOOL_SCRIPT_FORBIDDEN_TOOLS,
} from '../src/index.js'
import {
  BrowserSessionStore,
  createBrowserTools,
  type BrowserDriver,
  type BrowserPage,
} from '@coworker/plugin-tool-browser'
import { createWebTools } from '@coworker/plugin-tool-web-search'
import type { ToolScriptToolOptions } from '../src/toolScriptTools.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-tool-script-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

function isError(out: unknown): boolean {
  return typeof out === 'string' ? false : (out as { is_error?: boolean }).is_error === true
}

function recalled(out: unknown): string[] {
  return (out as { recalled_memory_ids?: string[] }).recalled_memory_ids ?? []
}

type TestTool = Omit<Tool, 'execute'> & {
  execute(args: Record<string, unknown>, context?: ToolContext): ReturnType<Tool['execute']>
}

function withDefaultContext(tool: Tool): TestTool {
  return {
    ...tool,
    execute: (args, context = {}) => tool.execute(args, context),
  }
}

interface Harness {
  registry: ToolRegistry
  cwd: string
  script: TestTool
}

function makeHarness(
  options: {
    registry?: ToolRegistry
    cwd?: string
    script?: Partial<ToolScriptToolOptions>
  } = {},
): Harness {
  const registry = options.registry ?? new ToolRegistry()
  const cwd = options.cwd ?? tempDir()
  const script = createToolScriptTool({
    getTools: () => createScopedToolInvoker(registry),
    cwd,
    ...options.script,
  })
  return { registry, cwd, script: withDefaultContext(script) }
}

function registerBaseTools(registry: ToolRegistry): void {
  const simple = (name: string, execute: Tool['execute']): void => {
    registry.register({
      definition: { name, description: name, parameters: { type: 'object' } },
      execute,
    })
  }
  simple('echo', async (args) => JSON.stringify(args))
  simple('fail', async () => ({ content: 'boom', is_error: true }))
  simple('delayed_echo', async (args) => {
    const delay = typeof args['delay'] === 'number' ? args['delay'] : 0
    await new Promise((resolve) => setTimeout(resolve, delay))
    return String(args['value'] ?? '')
  })
  simple('owner_probe', async (_args, ctx) => ctx.owner ?? 'main')
  simple('memory_tool', async () => ({
    content: 'remembered',
    recalled_memory_ids: ['m1', 'm2'],
  }))
  simple('get_skill', async (args) => `skill:${String(args['name'] ?? '')}`)
  simple('write_file', async (args) => `written:${String(args['path'] ?? '')}`)
  simple('persona', async (args) => `persona:${String(args['action'] ?? '')}`)
  simple('task_create', async (args) => `task:${String(args['description'] ?? '')}`)
}

function pythonAvailable(): boolean {
  const python = resolvePython({ cwd: process.cwd() })
  const probe = spawnSync(python, ['--version'], { encoding: 'utf8', windowsHide: true })
  return probe.status === 0
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, arguments: args }
}

function toolResponse(...toolCalls: ToolCall[]) {
  return {
    content: '',
    toolCalls,
    stopReason: 'tool_use' as const,
    model: 'm',
    provider: 'mock',
    usage: { input_tokens: 1, output_tokens: 1 },
    reasoningContent: null,
  }
}

async function createMemory(dataDir: string): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new FileMemoryStore(path.join(dataDir, 'memory')),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  return memory
}

const HAS_PYTHON = pythonAvailable()

describe('tool_script JS execution', () => {
  it.each(['tools.list()', 'await tools.list()', 'const names = await tools.list()'])(
    'does not implicitly output the JS expression %s',
    async (code) => {
      const harness = makeHarness()
      registerBaseTools(harness.registry)
      const out = await harness.script.execute({ code })
      expect(isError(out)).toBe(false)
      expect(text(out).split('\n---\n')[0]).toBe(tr('tool_result.tool_script.no_output'))
    },
  )

  it.each(['return await tools.list()', 'console.log(JSON.stringify(await tools.list()))'])(
    'outputs current tool names with %s',
    async (code) => {
      const harness = makeHarness()
      registerBaseTools(harness.registry)
      const out = await harness.script.execute({ code })
      expect(isError(out)).toBe(false)
      expect(JSON.parse(text(out).split('\n---\n')[0]!)).toEqual([...harness.registry.toolNames()])
    },
  )

  it('returns an empty array when the scope has no callable tools', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({ code: 'return await tools.list()' })
    expect(isError(out)).toBe(false)
    expect(JSON.parse(text(out).split('\n---\n')[0]!)).toEqual([])
  })

  it('supports top-level await, Promise.all, tools.call, tools.list and return values', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      code: `
        const [a, b] = await Promise.all([
          tools.echo({ value: 'a' }),
          tools.call('echo', { value: 'b' }),
        ])
        console.log('js-console')
        const names = await tools.list()
        return { a, b, hasEcho: names.includes('echo') }
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('js-console')
    expect(body).toContain('"hasEcho": true')
    expect(body).toContain('"content": "{\\"value\\":\\"a\\"}"')
    expect(body).toContain('"content": "{\\"value\\":\\"b\\"}"')
    expect(body).not.toContain('"type":"done"')
    expect(body).toContain('[script_summary] language=js status=ok')
  })

  it('runs Node with its default permissions and can require node:fs in cwd', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    writeFileSync(path.join(harness.cwd, 'note.txt'), 'native-read', 'utf8')
    const out = await harness.script.execute({
      code: `
        const required = require('node:fs').readFileSync('note.txt', 'utf8')
        const imported = (await import('node:fs')).readFileSync('note.txt', 'utf8')
        return required + '|' + imported
      `,
    })
    expect(text(out)).toContain('native-read|native-read')
    expect(isError(out)).toBe(false)
  })

  it('lets a script handle a failed child tool without failing the script', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        const result = await tools.fail({})
        return { caught: result.is_error, content: result.content }
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('"caught": true')
    expect(body).toContain('"content": "boom"')
    expect(body).toContain('error=1')
  })

  it('rejects blank code before starting a process', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({ code: '   ' })
    expect(isError(out)).toBe(true)
    expect(text(out)).toBe(tr('tool_result.tool_script.code_required'))
  })

  it('rejects unsupported languages before starting a process', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({ language: 'bash', code: 'echo hi' })
    expect(isError(out)).toBe(true)
    expect(text(out)).toBe(tr('tool_result.tool_script.unsupported_language', { language: 'bash' }))
  })
})

describe('tool_script governance', () => {
  it('lists only allowed, non-intercepted tools', async () => {
    const registry = new ToolRegistry({ secret: 'blocked here' })
    registerBaseTools(registry)
    registry.register({
      definition: { name: 'secret', description: 'secret', parameters: { type: 'object' } },
      async execute() {
        return 'secret value'
      },
    })
    const harness = makeHarness({ registry })
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        const names = await tools.list()
        const secret = await tools.call('secret', {})
        return { names, secret }
      `,
    })
    const body = text(out)
    const parsed = JSON.parse(body.slice(0, body.indexOf('\n---\n'))) as {
      names: string[]
      secret: { content: string; is_error: boolean }
    }
    expect(parsed.names).toContain('echo')
    expect(parsed.names).not.toContain('secret')
    expect(parsed.names).not.toContain('tool_script')
    expect(parsed.names).not.toContain('restart_self')
    expect(parsed.secret.content).toBe('blocked here')
    expect(parsed.secret.is_error).toBe(true)
  })

  it('refuses every permanently forbidden tool before it executes', async () => {
    const registry = new ToolRegistry()
    const executed: string[] = []
    for (const name of TOOL_SCRIPT_FORBIDDEN_TOOLS) {
      registry.register({
        definition: { name, description: name, parameters: { type: 'object' } },
        async execute() {
          executed.push(name)
          return 'should not run'
        },
      })
    }
    const harness = makeHarness({ registry })
    const names = [...TOOL_SCRIPT_FORBIDDEN_TOOLS]
    const out = await harness.script.execute({
      on_error: 'return',
      code: `return await Promise.all(${JSON.stringify(names)}.map((name) => tools.call(name, {})))`,
    })
    const body = text(out)
    expect(executed).toEqual([])
    for (const name of names) {
      expect(body).toContain(tr('tool_result.tool_script.tool_forbidden', { name }))
    }
    expect(body).toContain(`calls=0`)
  })

  it('enforces maxCalls under concurrent calls without exceeding the quota', async () => {
    const harness = makeHarness({ script: { maxCalls: 2 } })
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        const results = await Promise.all(
          Array.from({ length: 5 }, (_value, index) => tools.echo({ index }))
        )
        return results
      `,
    })
    const body = text(out)
    const results = JSON.parse(body.slice(0, body.indexOf('\n---\n'))) as Array<{
      ok: boolean
      content: string
    }>
    expect(results.filter((result) => result.ok)).toHaveLength(2)
    expect(
      results.filter((result) =>
        result.content.includes(tr('tool_result.tool_script.call_limit', { max: 2 })),
      ),
    ).toHaveLength(3)
    expect(body).toContain('calls=2')
    expect(body).toContain('blocked=call_limit:3')
  })

  it('uses the same total budget for writes and read-only calls', async () => {
    const harness = makeHarness({ script: { maxCalls: 2 } })
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        const first = await tools.write_file({ path: 'a.txt' })
        const card = await tools.persona({ action: 'card' })
        const second = await tools.write_file({ path: 'b.txt' })
        return { first, card, second }
      `,
    })
    const body = text(out)
    const parsed = JSON.parse(body.slice(0, body.indexOf('\n---\n'))) as {
      first: { ok: boolean; content: string }
      card: { ok: boolean; content: string }
      second: { ok: boolean; content: string }
    }
    expect(parsed.first).toMatchObject({ ok: true, content: 'written:a.txt' })
    expect(parsed.card).toMatchObject({ ok: true, content: 'persona:card' })
    expect(parsed.second.ok).toBe(false)
    expect(parsed.second.content).toBe(tr('tool_result.tool_script.call_limit', { max: 2 }))
    expect(body).toContain('calls=2')
    expect(body).toContain('blocked=call_limit:1')
  })

  it('keeps concurrent child calls within maxConcurrency', async () => {
    const registry = new ToolRegistry()
    let active = 0
    let maxActive = 0
    registry.register({
      definition: { name: 'slow_probe', description: 'slow', parameters: { type: 'object' } },
      async execute() {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 40))
        active -= 1
        return 'done'
      },
    })
    const harness = makeHarness({ registry, script: { maxConcurrency: 3 } })
    const out = await harness.script.execute({
      code: `return await Promise.all(Array.from({ length: 9 }, () => tools.slow_probe({})))`,
    })
    expect(isError(out)).toBe(false)
    expect(maxActive).toBeLessThanOrEqual(3)
    expect(maxActive).toBeGreaterThan(1)
  })

  it('kills a runaway script on timeout', async () => {
    const harness = makeHarness()
    const started = Date.now()
    const out = await harness.script.execute({
      code: 'while (true) {}',
      timeout_seconds: 1,
    })
    const body = text(out)
    expect(isError(out)).toBe(true)
    expect(body).toContain(tr('tool_result.tool_script.timed_out', { seconds: 1 }))
    expect(body).toContain('status=timed_out')
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('kills a runaway script when the outer signal aborts', async () => {
    const harness = makeHarness()
    const controller = new AbortController()
    const pending = harness.script.execute(
      { code: 'while (true) {}' },
      { signal: controller.signal },
    )
    setTimeout(() => controller.abort(), 100)
    const out = await pending
    const body = text(out)
    expect(isError(out)).toBe(true)
    expect(body).toContain(tr('tool_result.tool_script.aborted'))
    expect(body).toContain('status=aborted')
  })

  it('truncates the body to output_limit and saves a run bundle split by stream', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({
      code: `console.log('x'.repeat(5000))`,
      output_limit: 100,
    })
    const body = text(out)
    const dir = path.join(harness.cwd, '.coworker', 'tool_script')
    const bundles = readdirSync(dir)
    expect(bundles).toHaveLength(1)
    expect(bundles[0]).toMatch(/^\d{6}-\d{6}-[a-f0-9]{6}$/)
    const bundleDir = path.join(dir, bundles[0]!)
    const files = readdirSync(bundleDir).sort()
    expect(files).toEqual(['meta.json', 'stdout.log'])
    const expectedFiles = [
      tr('tool_result.tool_script.spill_file_entry', {
        name: 'stdout.log',
        chars: 5001,
        lines: 1,
      }),
      tr('tool_result.tool_script.spill_meta_entry'),
    ].join('\n')
    const notice = tr('tool_result.tool_script.truncated_saved', {
      shown: 100,
      total: 5001,
      path: bundleDir,
      files: expectedFiles,
    })
    expect(body).toContain(notice)
    expect(body.indexOf('[script_summary]')).toBeGreaterThan(body.indexOf(notice))
    expect(body).toContain('language=js status=ok')
    const full = readFileSync(path.join(bundleDir, 'stdout.log'), 'utf8')
    expect(full).toBe('x'.repeat(5000) + '\n')
    const meta = JSON.parse(readFileSync(path.join(bundleDir, 'meta.json'), 'utf8'))
    expect(meta).toMatchObject({
      schema_version: 1,
      language: 'js',
      status: 'ok',
      calls: { total: 0, ok: 0, error: 0, tools: {} },
      emitted_blocks: { count: 0, bytes: 0 },
      files: {
        stdout: { name: 'stdout.log', format: 'text', chars: 5001, lines: 1, bytes: 5001 },
      },
    })
  })

  it('spills output larger than the in-memory preview without truncating the file', async () => {
    const harness = makeHarness()
    const marker = 'SPILL-TAIL-MARKER'
    const out = await harness.script.execute({
      code: `console.log('x'.repeat(1100000) + ${JSON.stringify(marker)})`,
      output_limit: 80,
    })
    expect(isError(out)).toBe(false)
    expect(text(out)).toContain('x'.repeat(80))
    const dir = path.join(harness.cwd, '.coworker', 'tool_script')
    const bundles = readdirSync(dir)
    expect(bundles).toHaveLength(1)
    const full = readFileSync(path.join(dir, bundles[0]!, 'stdout.log'), 'utf8')
    expect(full.length).toBeGreaterThan(1_100_000)
    expect(full).toContain(marker)
    expect(full).not.toContain(tr('tool_result.tool_script.output_truncated'))
  })

  it('prunes old spill bundles and legacy log files by age and count', async () => {
    const spillDir = path.join(tempDir(), 'spills')
    mkdirSync(spillDir, { recursive: true })
    const oldLog = path.join(spillDir, 'run-old.log')
    const oldBundle = path.join(spillDir, '250101-000000-abcdef')
    const freshHexLog = path.join(spillDir, 'a1b2c3d4e5f6.log')
    const unrelatedDir = path.join(spillDir, 'keep-custom')
    mkdirSync(oldBundle, { recursive: true })
    mkdirSync(unrelatedDir, { recursive: true })
    writeFileSync(oldLog, 'old', 'utf8')
    writeFileSync(path.join(oldBundle, 'meta.json'), '{}', 'utf8')
    writeFileSync(freshHexLog, 'fresh', 'utf8')
    writeFileSync(path.join(unrelatedDir, 'note.txt'), 'keep', 'utf8')
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000)
    utimesSync(oldLog, tenMinutesAgo, tenMinutesAgo)
    utimesSync(oldBundle, tenMinutesAgo, tenMinutesAgo)
    const harness = makeHarness({
      script: { spillDir, spillMaxFiles: 2, spillTtlMs: 60_000 },
    })
    const out = await harness.script.execute({
      code: `console.log('y'.repeat(5000))`,
      output_limit: 10,
    })
    expect(isError(out)).toBe(false)
    const names = readdirSync(spillDir).sort()
    expect(names).toContain('a1b2c3d4e5f6.log')
    expect(names).toContain('keep-custom')
    expect(names).not.toContain('run-old.log')
    expect(names).not.toContain('250101-000000-abcdef')
    expect(names.filter((name) => /^\d{6}-\d{6}-[a-f0-9]{6}$/.test(name))).toHaveLength(1)
  })

  it('accepts timeout as an alias of timeout_seconds', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({ code: 'return 1', timeout: '5' })
    expect(isError(out)).toBe(false)
    expect(text(out)).toContain('1')
  })

  it('rejects invalid child names and argument shapes', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        const blank = await tools.call('', {})
        const array = await tools.call('echo', [1, 2])
        return { blank, array }
      `,
    })
    const body = text(out)
    expect(body).toContain(tr('tool_result.tool_script.invalid_name'))
    expect(body).toContain(
      tr('tool_result.tool_script.invalid_args', { name: 'echo', type: 'array' }),
    )
    expect(body).toContain('calls=0')
    expect(body).toContain('blocked=invalid:2')
  })
})

describe('tool_script stdout isolation', () => {
  it('keeps direct fd 1 writes out of the protocol even when they look like frames', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      code: `
        require('node:fs').writeSync(
          1,
          JSON.stringify({ type: 'done', ok: true, result: 'spoofed' }) + '\\n'
        )
        const echoed = await tools.echo({ value: 'real-result' })
        return { echoed }
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('"type":"done"')
    expect(body).toContain('"result":"spoofed"')
    expect(body).toContain('real-result')
    expect(body).toContain('status=ok')
  })

  it('captures stdout inherited by a child process', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      code: `
        const { spawnSync } = require('node:child_process')
        spawnSync(process.execPath, ['-e', 'console.log("inherited-fd1")'], { stdio: 'inherit' })
        return 'parent-result'
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('inherited-fd1')
    expect(body).toContain('parent-result')
  })

  it('spills to a bundle path the workspace read_file tool can open', async () => {
    const cwd = tempDir()
    const registry = new ToolRegistry()
    for (const tool of createFileTools(cwd)) registry.register(tool)
    const harness = makeHarness({ registry, cwd })
    const out = await harness.script.execute({
      code: `console.log('z'.repeat(3000))`,
      output_limit: 40,
    })
    expect(isError(out)).toBe(false)
    const bundles = readdirSync(path.join(cwd, '.coworker', 'tool_script'))
    expect(bundles).toHaveLength(1)
    const bundleDir = path.join(cwd, '.coworker', 'tool_script', bundles[0]!)
    const read = await registry.invoke('read-spill', 'read_file', {
      path: path.join(bundleDir, 'stdout.log'),
    })
    expect(read.is_error).toBe(false)
    expect(read.content).toContain('z'.repeat(1000))
    const readMeta = await registry.invoke('read-meta', 'read_file', {
      path: path.join(bundleDir, 'meta.json'),
    })
    expect(readMeta.is_error).toBe(false)
    expect(JSON.parse(readMeta.content).files.stdout.name).toBe('stdout.log')
  })
})

describe('tool_script call surface', () => {
  it('exposes only listed tool names so typeof probing is truthful', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        const probe = {
          echo: typeof tools.echo,
          nope: typeof tools.nope,
          inEcho: 'echo' in tools,
          inNope: 'nope' in tools,
          hasEcho: tools.has('echo'),
          hasNope: tools.has('nope'),
          namesEcho: tools.names.includes('echo'),
          keysEcho: Object.keys(tools).includes('echo'),
          keysNope: Object.keys(tools).includes('nope'),
          callType: typeof tools.call,
        }
        let unknownError = ''
        try {
          await tools.nope({})
        } catch (error) {
          unknownError = String(error && error.message)
        }
        const viaCall = await tools.call('nope', {})
        return { probe, unknownError, viaCall }
      `,
    })
    const body = text(out)
    const parsed = JSON.parse(body.slice(0, body.indexOf('\n---\n'))) as {
      probe: Record<string, unknown>
      unknownError: string
      viaCall: { is_error: boolean }
    }
    expect(parsed.probe.echo).toBe('function')
    expect(parsed.probe.nope).toBe('undefined')
    expect(parsed.probe.inEcho).toBe(true)
    expect(parsed.probe.inNope).toBe(false)
    expect(parsed.probe.hasEcho).toBe(true)
    expect(parsed.probe.hasNope).toBe(false)
    expect(parsed.probe.namesEcho).toBe(true)
    expect(parsed.probe.keysEcho).toBe(true)
    expect(parsed.probe.keysNope).toBe(false)
    expect(parsed.probe.callType).toBe('function')
    expect(parsed.unknownError).toContain('tools.nope is not a function')
    expect(parsed.viaCall.is_error).toBe(true)
  })

  it('aborts by default on the first failed child call', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      code: `
        await tools.fail({})
        return 'after-failure'
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(true)
    expect(body).toContain('boom')
    expect(body).not.toContain('after-failure')
    expect(body).toContain('status=error')
  })

  it('returns a serialization error instead of hanging on unserializable arguments', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        const circular = {}
        circular.self = circular
        const result = await tools.echo(circular)
        return { isError: result.is_error, content: result.content }
      `,
      timeout_seconds: 5,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('"isError": true')
    expect(body).toContain(tr('tool_result.tool_script.args_serialization_failed'))
    expect(body).toContain('status=ok')
  })

  it('stops at the first failure with tools.require and with on_error=throw', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)

    const required = await harness.script.execute({
      code: `
        let caught = ''
        try {
          await tools.require('fail', {})
        } catch (error) {
          caught = String(error && error.message)
        }
        return { caught }
      `,
    })
    const requiredBody = text(required)
    expect(isError(required)).toBe(false)
    expect(requiredBody).toContain('boom')
    expect(requiredBody).toContain('"caught"')

    const thrown = await harness.script.execute({
      on_error: 'throw',
      code: `
        await tools.fail({})
        return 'after-failure'
      `,
    })
    const thrownBody = text(thrown)
    expect(isError(thrown)).toBe(true)
    expect(thrownBody).toContain('boom')
    expect(thrownBody).not.toContain('after-failure')
    expect(thrownBody).toContain('status=error')
  })

  it('rejects an unsupported on_error mode before starting a process', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({ code: 'return 1', on_error: 'ignore' })
    expect(isError(out)).toBe(true)
    expect(text(out)).toBe(tr('tool_result.tool_script.unsupported_on_error', { value: 'ignore' }))
  })

  it('aborts after too many refused calls in tolerant mode', async () => {
    const harness = makeHarness({ script: { maxRefusedCalls: 2 } })
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        await tools.call('nope', {})
        await tools.call('nope', {})
        await tools.call('nope', {})
        return 'after'
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(true)
    expect(body).toContain(tr('tool_result.tool_script.refused_limit', { max: 2 }))
    expect(body).toContain('status=error')
    expect(body).toContain('blocked=rejected:2')
  })

  it('keeps quota-refused calls visible when the script ignores the reply', async () => {
    const harness = makeHarness({ script: { maxCalls: 1 } })
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
        await tools.write_file({ path: 'a.txt' })
        await tools.write_file({ path: 'b.txt' })
        await tools.write_file({ path: 'c.txt' })
        return 'finished'
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('finished')
    expect(body).toContain('blocked=call_limit:2')
    expect(body).toContain(tr('tool_result.tool_script.call_limit', { max: 1 }))
    expect(body).toContain(tr('tool_result.tool_script.errors_header'))
    expect(body).toContain('- write_file: call_limit')
  })
})

describe.skipIf(!HAS_PYTHON)('tool_script Python execution', () => {
  it.each(['tools.list()', 'names = tools.list()'])(
    'does not implicitly output the Python expression %s',
    async (code) => {
      const harness = makeHarness()
      registerBaseTools(harness.registry)
      const out = await harness.script.execute({ language: 'python', code })
      expect(isError(out)).toBe(false)
      expect(text(out).split('\n---\n')[0]).toBe(tr('tool_result.tool_script.no_output'))
    },
  )

  it.each(['result = tools.list()', 'import json; print(json.dumps(tools.list()))'])(
    'outputs current tool names with Python %s',
    async (code) => {
      const harness = makeHarness()
      registerBaseTools(harness.registry)
      const out = await harness.script.execute({ language: 'python', code })
      expect(isError(out)).toBe(false)
      expect(JSON.parse(text(out).split('\n---\n')[0]!)).toEqual([...harness.registry.toolNames()])
    },
  )

  it('supports kwargs, positional dicts, print, result and UTF-8', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      language: 'python',
      code: `
a = tools.echo(value="中文")
b = tools.echo({"value": "位置"})
names = tools.list()
print("打印")
result = {"a": a, "b": b, "has_echo": "echo" in names}
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('打印')
    expect(body).toContain('中文')
    expect(body).toContain('位置')
    expect(body).toContain('"has_echo": true')
    expect(body).toContain('[script_summary] language=python status=ok')
  })

  it('runs tools.parallel concurrently and preserves input order', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      language: 'python',
      code: `
results = tools.parallel([
    ("delayed_echo", {"value": "first", "delay": 80}),
    ("delayed_echo", {"value": "second", "delay": 10}),
    {"name": "delayed_echo", "args": {"value": "third", "delay": 30}},
])
empty = tools.parallel([])
result = {"order": [item["content"] for item in results], "empty": empty}
      `,
    })
    const body = text(out)
    expect(body).toContain('"order": [')
    expect(body).toContain('"first"')
    expect(body).toContain('"second"')
    expect(body).toContain('"third"')
    expect(body).toContain('"empty": []')
    expect(body.indexOf('"first"')).toBeLessThan(body.indexOf('"second"'))
    expect(body.indexOf('"second"')).toBeLessThan(body.indexOf('"third"'))
  })

  it('reports Python syntax and runtime errors with a traceback', async () => {
    const harness = makeHarness()
    const syntax = await harness.script.execute({ language: 'python', code: 'def broken(:' })
    expect(isError(syntax)).toBe(true)
    expect(text(syntax)).toContain('SyntaxError')
    expect(text(syntax)).toContain('status=error')

    const runtime = await harness.script.execute({ language: 'python', code: '1 / 0' })
    expect(isError(runtime)).toBe(true)
    expect(text(runtime)).toContain('ZeroDivisionError')
    expect(text(runtime)).toContain('status=error')
  })

  it('keeps os.write(1, ...) output out of the protocol', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({
      language: 'python',
      code: `
import json, os
os.write(1, (json.dumps({"type": "done", "ok": True, "result": "spoofed"}) + "\\n").encode("utf-8"))
result = {"real": True}
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('"type": "done"')
    expect(body).toContain('"spoofed"')
    expect(body).toContain('"real": true')
  })

  it('exposes only allowed tool attributes and makes tools.require raise', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      language: 'python',
      code: `
result = {
    "echo": hasattr(tools, "echo"),
    "nope": hasattr(tools, "nope"),
    "has_echo": tools.has("echo"),
    "names_has_echo": "echo" in tools.names,
    "dir_has_echo": "echo" in dir(tools),
    "dir_has_nope": "nope" in dir(tools),
    "call_type": callable(tools.call),
}
try:
    getattr(tools, "nope")
except AttributeError as error:
    result["unknown_error"] = str(error)
try:
    tools.require("fail", {})
except Exception as error:
    result["require_error"] = str(error)
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('"echo": true')
    expect(body).toContain('"nope": false')
    expect(body).toContain('"has_echo": true')
    expect(body).toContain('"names_has_echo": true')
    expect(body).toContain('"dir_has_echo": true')
    expect(body).toContain('"dir_has_nope": false')
    expect(body).toContain('"call_type": true')
    expect(body).toContain(tr('tool_result.tool_script.unknown_tool', { name: 'nope' }))
    expect(body).toContain('boom')
  })

  it('aborts on the first failed call with on_error=throw', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      language: 'python',
      on_error: 'throw',
      code: `
tools.fail({})
result = "after-failure"
      `,
    })
    expect(isError(out)).toBe(true)
    expect(text(out)).toContain('boom')
    expect(text(out)).not.toContain('after-failure')
    expect(text(out)).toContain('status=error')
  })

  it('returns a serialization error instead of hanging on unserializable arguments', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      language: 'python',
      on_error: 'return',
      code: `
circular = {}
circular["self"] = circular
result = tools.echo(circular)
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('"is_error": true')
    expect(body).toContain(tr('tool_result.tool_script.args_serialization_failed'))
    expect(body).toContain('status=ok')
  })

  it('keeps print and os.write output in call order', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({
      language: 'python',
      code: `
import os
print("first", end="")
os.write(1, b"-direct")
print("-last")
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body.indexOf('first')).toBeLessThan(body.indexOf('-direct'))
    expect(body.indexOf('-direct')).toBeLessThan(body.indexOf('-last'))
  })

  it('reports quota-refused writes in the summary', async () => {
    const harness = makeHarness({ script: { maxCalls: 1 } })
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      language: 'python',
      on_error: 'return',
      code: `
tools.write_file({"path": "a.txt"})
tools.write_file({"path": "b.txt"})
result = "finished"
      `,
    })
    const body = text(out)
    expect(isError(out)).toBe(false)
    expect(body).toContain('finished')
    expect(body).toContain('blocked=call_limit:1')
    expect(body).toContain(tr('tool_result.tool_script.call_limit', { max: 1 }))
  })
})

describe('tool_script Python interpreter startup', () => {
  it('reports a missing Python interpreter in a localized error', async () => {
    const missing = path.join(tempDir(), 'definitely-missing-python')
    const harness = makeHarness({ script: { pythonExecutable: missing } })
    const out = await harness.script.execute({ language: 'python', code: 'print(1)' })
    const body = text(out)
    expect(isError(out)).toBe(true)
    expect(body).toContain('definitely-missing-python')
    expect(body).toContain('status=error')
  })
})

describe('tool_script runtime integration', () => {
  it('makes web tools wait inline instead of handing a slow fetch to the inbox', async () => {
    const inbox = new InboxWatcher()
    const fetchImpl = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 60))
      return new Response('<html><body><p>inline web result</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    }) as typeof fetch
    const tools = createWebTools({}, fetchImpl, { inbox, inlineWaitMs: 10, maxAttempts: 1 })
    const fetchTool = tools.find((tool) => tool.definition.name === 'fetch_url')!
    const registry = new ToolRegistry()
    registry.register(fetchTool)
    const harness = makeHarness({ registry })
    const out = await harness.script.execute({
      code: `return await tools.fetch_url({ url: 'https://example.com/page' })`,
    })
    expect(text(out)).toContain('inline web result')
    expect(isError(out)).toBe(false)
    expect(inbox.size).toBe(0)
  })

  it('forwards the caller owner to browser tools, keeping main and bubble sessions apart', async () => {
    const page = {
      goto: async () => {},
      url: 'https://example.com',
      title: async () => 'Example',
    } as unknown as BrowserPage
    const driver: BrowserDriver = {
      async launch() {
        return {
          async newContext() {
            return {
              pages: [page],
              newPage: async () => page,
              close: async () => {},
            }
          },
          async close() {},
        }
      },
    }
    const store = new BrowserSessionStore({ driver, screenshotsDir: tempDir() })
    const main = await store.open({ url: 'https://main.example', owner: 'main' })
    const bubble = await store.open({ url: 'https://bubble.example', owner: 'bubble-1' })
    const registry = new ToolRegistry()
    for (const tool of createBrowserTools(store)) registry.register(tool)
    const harness = makeHarness({ registry })

    const mainOut = await harness.script.execute({
      code: `return await tools.browser_list_sessions({})`,
    })
    expect(text(mainOut)).toContain(main.session.session_id)
    expect(text(mainOut)).not.toContain(bubble.session.session_id)

    const bubbleOut = await harness.script.execute(
      { code: `return await tools.browser_list_sessions({})` },
      { owner: 'bubble-1' },
    )
    expect(text(bubbleOut)).toContain(bubble.session.session_id)
    expect(text(bubbleOut)).not.toContain(main.session.session_id)
    await store.stop()
  })

  it('collects and deduplicates recalled memory ids from child calls', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      code: `
        await tools.memory_tool({})
        await tools.memory_tool({})
        return 'done'
      `,
    })
    expect(recalled(out)).toEqual(['m1', 'm2'])
  })

  it('logs child calls with derived ids and records usage under the configured scope', async () => {
    const dir = tempDir()
    const interactionLog = new InteractionLogger(path.join(dir, 'interactions.jsonl'))
    const usageStats = new UsageStatsStore(path.join(dir, 'usage.json'))
    const registry = new ToolRegistry()
    const harness = makeHarness({
      registry,
      script: {
        getTools: () =>
          createScopedToolInvoker(
            registry,
            createToolInvocationObserver({ interactionLog, usageStats, scope: 'bubble' }),
          ),
      },
    })
    registerBaseTools(harness.registry)
    harness.registry.register(withDefaultContext(harness.script) as Tool)

    const result = await harness.registry.invoke(
      'outer',
      'tool_script',
      {
        on_error: 'return',
        code: `
          await tools.echo({ value: 1 })
          await tools.fail({})
          await tools.get_skill({ name: 'demo' })
        `,
      },
      {},
    )
    expect(result.is_error).toBe(false)

    const entries = readFileSync(path.join(dir, 'interactions.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const calls = entries.filter((entry) => entry['type'] === 'tool_call')
    const results = entries.filter((entry) => entry['type'] === 'tool_result')
    expect(calls.map((entry) => entry['id'])).toEqual([
      'outer:script:1',
      'outer:script:2',
      'outer:script:3',
    ])
    expect(results.map((entry) => entry['id'])).toEqual([
      'outer:script:1',
      'outer:script:2',
      'outer:script:3',
    ])
    expect(calls.map((entry) => entry['name'])).toEqual(['echo', 'fail', 'get_skill'])

    const report = usageStats.report()
    const scope = report.lifetime.by_scope['bubble']!
    expect(scope.tool_calls).toBe(3)
    expect(scope.tool_errors).toBe(1)
    expect(scope.tools['echo']).toBe(1)
    expect(scope.skills['demo']?.explicit_attempts).toBe(1)
  })
})

describe('tool_script bubble integration', () => {
  it('binds the scoped registry, owner, isolated workspace and bubble log', async () => {
    const mainDir = tempDir()
    const bubbleDir = tempDir()
    const logsDir = tempDir()
    const registry = new ToolRegistry()
    let seenOwner: string | undefined
    registry.register({
      definition: { name: 'probe_owner', description: 'owner', parameters: { type: 'object' } },
      async execute(_args, ctx) {
        seenOwner = ctx.owner
        return ctx.owner ?? 'main'
      },
    })
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createToolScriptScopeFactory())

    const brain = new Brain('mock', 'm1')
    let turn = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        turn += 1
        if (turn === 1) {
          return toolResponse(
            toolCall('c1', 'tool_script', {
              language: 'js',
              code: `
                const owner = await tools.probe_owner({})
                const names = await tools.list()
                const write = await tools.write_file({
                  path: 'bubble.txt',
                  content: 'from bubble',
                })
                return { owner, names, write }
              `,
            }),
          )
        }
        return toolResponse(toolCall('c2', 'bubble_done', { result: 'ok' }))
      }),
    )

    const store = new BubbleStore()
    const created = store.create({
      goal: 'run tool_script',
      forkedContext: [],
      maxCycles: 3,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    created.brain = brain.cloneForBubble()
    created.workspace_path = bubbleDir
    created.workspace_mode = 'tempdir'
    const usageStats = new UsageStatsStore(path.join(tempDir(), 'usage.json'))

    await new BubbleMiniLoop({
      bubble: created,
      brain: created.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: store,
      inboxWatcher: new InboxWatcher(),
      logsDir,
      toolScopes,
      workspaceRoot: mainDir,
      usageStats,
    }).run()

    expect(created.status).toBe('done')
    expect(seenOwner).toBe(created.id)
    expect(readFileSync(path.join(bubbleDir, 'bubble.txt'), 'utf8')).toBe('from bubble')
    expect(existsSync(path.join(mainDir, 'bubble.txt'))).toBe(false)

    const log = readFileSync(path.join(logsDir, 'bubbles', `${created.id}.jsonl`), 'utf8')
    expect(log).toContain('"name":"probe_owner"')
    expect(log).toContain(':script:')
    const report = usageStats.report()
    const scope = report.lifetime.by_scope['bubble']!
    expect(scope.tools['probe_owner']).toBe(1)
    expect(scope.tools['write_file']).toBe(1)
  })
})

describe('tool_script live scoped registry', () => {
  it('refreshes tools.list during a script while names and has retain their startup snapshot', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    harness.registry.register({
      definition: {
        name: 'remove_echo',
        description: 'remove echo',
        parameters: { type: 'object' },
      },
      async execute() {
        harness.registry.unregister('echo')
        return 'removed'
      },
    })
    const out = await harness.script.execute({
      code: `
        const before = await tools.list()
        await tools.remove_echo({})
        return { before, after: await tools.list(), names: tools.names, has: tools.has('echo') }
      `,
    })
    expect(isError(out)).toBe(false)
    const result = JSON.parse(text(out).split('\n---\n')[0]!)
    expect(result.before).toContain('echo')
    expect(result.after).not.toContain('echo')
    expect(result.names).toContain('echo')
    expect(result.has).toBe(true)
  })

  it('discovers inherited plugin tools and follows plugin removal and scope interception', async () => {
    const parent = new ToolRegistry()
    registerBaseTools(parent)
    const scoped = parent.scoped({
      intercepts: { write_file: 'scope refuses writes' },
      hideIntercepted: true,
    })
    const { script } = makeHarness({ registry: scoped })
    const first = await script.execute({
      language: 'js',
      code: `return { names: await tools.list(), result: await tools.echo({ value: 'inherited' }) }`,
    })
    const firstBody = text(first)
    const parsed = JSON.parse(firstBody.slice(0, firstBody.indexOf('\n---\n')))
    expect(parsed.names).toContain('echo')
    expect(parsed.names).not.toContain('write_file')
    expect(parsed.result.ok).toBe(true)
    expect(parsed.result.content).toContain('inherited')
    parent.unregister('echo')
    const second = await script.execute({
      language: 'js',
      code: `return { names: await tools.list(), type: typeof tools.echo }`,
    })
    const secondBody = text(second)
    const removed = JSON.parse(secondBody.slice(0, secondBody.indexOf('\n---\n')))
    expect(removed.names).not.toContain('echo')
    expect(removed.type).toBe('undefined')
  })
})

describe('tool_script sprite integration', () => {
  it('runs JS and Python in the sprite workspace and keeps its own logs and stats', async () => {
    const dataDir = tempDir()
    const workspace = path.join(dataDir, 'work')
    mkdirSync(workspace, { recursive: true })
    const memory = await createMemory(dataDir)
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ack'))
    const privateDir = path.join(workspace, 'private')
    mkdirSync(privateDir, { recursive: true })
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createToolScriptScopeFactory())
    const manager = new SpriteManager({
      toolScopes,
      dataDir,
      memory,
      brain,
      workspaceRoot: dataDir,
      hostName: 'Main',
      startLoops: false,
    })
    const sprite = manager.create({ name: 'Script Sprite', workspacePath: workspace })
    const toolScript = sprite.runtime.tools.get('tool_script')
    expect(toolScript).toBeDefined()

    const jsOut = await toolScript!.execute(
      {
        language: 'js',
        code: `
          const names = await tools.list()
          const task = await tools.task_create({ description: 'sprite task' })
          require('node:fs').writeFileSync('native.txt', 'native-ok')
          return {
            cwd: process.cwd(),
            names,
            task,
            native: require('node:fs').readFileSync('native.txt', 'utf8'),
          }
        `,
      },
      {},
    )
    const jsBody = text(jsOut)
    const jsResult = JSON.parse(jsBody.slice(0, jsBody.indexOf('\n---\n'))) as {
      cwd: string
      names: string[]
      task: { ok: boolean; content: string }
      native: string
    }
    expect(isError(jsOut)).toBe(false)
    expect(path.resolve(jsResult.cwd)).toBe(path.resolve(workspace))
    expect(jsResult.names).toContain('write_file')
    expect(jsResult.names).not.toContain('restart_self')
    expect(jsResult.names).not.toContain('tool_script')
    expect(jsResult.task.ok).toBe(true)
    expect(jsResult.native).toBe('native-ok')

    // Sprite file tools follow the current shared-process permissions. Native
    // script IO uses the same OS account and workspace as the scoped tools.
    const sharedPath = path.join(privateDir, 'shared.txt')
    const sharedWrite = await toolScript!.execute(
      {
        language: 'js',
        code: `return await tools.write_file({ path: ${JSON.stringify(sharedPath)}, content: 'shared-ok' })`,
      },
      {},
    )
    expect(isError(sharedWrite)).toBe(false)
    expect(readFileSync(sharedPath, 'utf8')).toBe('shared-ok')

    if (HAS_PYTHON) {
      const pyOut = await toolScript!.execute(
        {
          language: 'python',
          code: 'print("精灵")\nresult = {"cwd": __import__("os").getcwd()}',
        },
        {},
      )
      const pyBody = text(pyOut)
      expect(isError(pyOut)).toBe(false)
      expect(pyBody).toContain('精灵')
      expect(pyBody).toContain('status=ok')
    }

    const report = sprite.usageStats!.report()
    expect(report.lifetime.by_scope['main']?.tools['task_create']).toBe(1)
    const interactionLog = readFileSync(
      path.join(sprite.directory, 'logs', 'interactions.jsonl'),
      'utf8',
    )
    expect(interactionLog).toContain(':script:')

    await manager.stopAll()
    await memory.close()
  })
})

describe('tool_script i18n', () => {
  it('provides the schema and error text in both locales', () => {
    configureLocale('zh-CN')
    const zhDescription = tr('tool_schema.description.tool_script')
    const zhForbidden = tr('tool_result.tool_script.tool_forbidden', { name: 'x' })
    const enDescription = withLocale('en', () => tr('tool_schema.description.tool_script'))
    const enForbidden = withLocale('en', () =>
      tr('tool_result.tool_script.tool_forbidden', { name: 'x' }),
    )
    expect(zhDescription).toContain('tools.list()')
    expect(enDescription).toContain('tools.list()')
    for (const description of [zhDescription, enDescription]) {
      expect(description).toContain('return await tools.list()')
      expect(description).toContain('result = tools.list()')
      expect(description).toContain('Promise')
    }
    expect(zhDescription).not.toBe(enDescription)
    expect(zhForbidden).toContain('x')
    expect(enForbidden).toContain('x')
    expect(zhForbidden).not.toBe(enForbidden)
    expect(tr('tool_schema.parameter.tool_script.language')).not.toBe(
      'tool_schema.parameter.tool_script.language',
    )
  })
})

describe('ToolRegistry support for tool_script', () => {
  it('lists tool names in order and forwards the outer call id to execute', async () => {
    const registry = new ToolRegistry()
    let seen: ToolContext | undefined
    registry.register({
      definition: { name: 'probe', description: 'probe', parameters: { type: 'object' } },
      async execute(_args, ctx) {
        seen = ctx
        return 'ok'
      },
    })
    registry.register({
      definition: { name: 'second', description: 'second', parameters: { type: 'object' } },
      async execute() {
        return 'ok'
      },
    })
    expect([...registry.toolNames()]).toEqual(['probe', 'second'])

    await registry.invoke('call-1', 'probe', {})
    expect(seen?.toolCallId).toBe('call-1')

    await registry.invoke('call-2', 'probe', {}, { toolCallId: 'explicit' })
    expect(seen?.toolCallId).toBe('explicit')
  })
})

describe('tool_script exports', () => {
  it('restricts lifecycle controls while allowing scoped orchestration', () => {
    expect(TOOL_SCRIPT_FORBIDDEN_TOOLS.has('tool_script')).toBe(true)
    expect(TOOL_SCRIPT_FORBIDDEN_TOOLS.has('view_image')).toBe(false)
    for (const name of [
      'get_code_result',
      'execute_code',
      'kill_code_job',
      'call_client_tool',
      'communicate',
      'sprite',
      'bubble_spawn',
      'bubble_cancel',
      'bubble_control',
      'manage_pinned_context',
    ])
      expect(TOOL_SCRIPT_FORBIDDEN_TOOLS.has(name)).toBe(false)
  })
})

describe('tool script expanded scope capabilities', () => {
  it('allows more than twenty writes under the shared default budget', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const out = await harness.script.execute({
      code: 'for (let i = 0; i < 60; i++) await tools.write_file({path: `${i}.txt`})',
    })
    expect(isError(out)).toBe(false)
    expect(text(out)).toContain('calls=60')
  })

  it.each(['js', ...(HAS_PYTHON ? ['python'] : [])])(
    'preserves structured blocks in %s and forwards them to the owning model',
    async (language) => {
      const harness = makeHarness()
      const blocks = [
        {
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: 'image/png', data: 'aGVsbG8=' },
        },
      ]
      harness.registry.register({
        definition: { name: 'view_image', description: 'image', parameters: {} },
        async execute() {
          return { content: 'image ready', content_blocks: blocks }
        },
      })
      const out = await harness.script.execute({
        language,
        code:
          language === 'js'
            ? 'const r = await tools.view_image({}); await tools.emit(r); return r.content_blocks[0].type'
            : 'r = tools.view_image({}); tools.emit(r); result = r["content_blocks"][0]["type"]',
      })
      expect(isError(out)).toBe(false)
      expect(text(out)).toContain('image')
      expect(out).toMatchObject({ content_blocks: [{ type: 'text', text: text(out) }, ...blocks] })
    },
  )

  it('does not discard blocks from a successful call when a later call fails', async () => {
    const harness = makeHarness()
    registerBaseTools(harness.registry)
    const blocks = [{ type: 'text' as const, text: 'structured result' }]
    harness.registry.register({
      definition: { name: 'browser_view', description: 'view', parameters: {} },
      async execute() {
        return { content: 'ready', content_blocks: blocks }
      },
    })
    const out = await harness.script.execute({
      code: 'await tools.emit(await tools.browser_view({})); await tools.fail({})',
    })
    expect(isError(out)).toBe(true)
    expect(out).toMatchObject({ content_blocks: [{ type: 'text', text: text(out) }, ...blocks] })
  })
  it('keeps spilled JSON results parseable in result.json even alongside stdout and stderr', async () => {
    const harness = makeHarness()
    const value = {
      note: 'debug',
      rows: ['r0', 'r1', 'r2'],
      body: '正文\n'.repeat(1000),
    }
    const out = await harness.script.execute({
      code: `console.log('stdout-banner'); console.error('stderr-warn'); return ${JSON.stringify(value)}`,
      output_limit: 40,
    })
    const dir = path.join(harness.cwd, '.coworker', 'tool_script')
    const bundleDir = path.join(dir, readdirSync(dir)[0]!)
    expect(readdirSync(bundleDir).sort()).toEqual([
      'meta.json',
      'result.json',
      'stderr.log',
      'stdout.log',
    ])
    const resultFull = readFileSync(path.join(bundleDir, 'result.json'), 'utf8')
    expect(JSON.parse(resultFull)).toEqual(value)
    expect(resultFull).not.toContain('[script_summary]')
    expect(readFileSync(path.join(bundleDir, 'stdout.log'), 'utf8')).toBe('stdout-banner\n')
    expect(readFileSync(path.join(bundleDir, 'stderr.log'), 'utf8')).toBe('stderr-warn\n')
    const meta = JSON.parse(readFileSync(path.join(bundleDir, 'meta.json'), 'utf8'))
    expect(meta.files.result.outline).toBe('object {note, rows[3], body}')
    expect(text(out)).toContain('result.json')
    expect(text(out)).toContain('object {note, rows[3], body}')
    expect(text(out)).toContain('stdout.log')
    expect(text(out)).toContain('stderr.log')
  })

  it('writes plain string return values to result.txt and reports bilingual bundle notices', async () => {
    const harness = makeHarness()
    const zhOut = await withLocale('zh-CN', () =>
      harness.script.execute({
        code: `return 'line\\n'.repeat(500)`,
        output_limit: 40,
      }),
    )
    const dir = path.join(harness.cwd, '.coworker', 'tool_script')
    const firstBundle = path.join(dir, readdirSync(dir)[0]!)
    expect(readdirSync(firstBundle).sort()).toEqual(['meta.json', 'result.txt'])
    expect(readFileSync(path.join(firstBundle, 'result.txt'), 'utf8')).toBe('line\n'.repeat(500))
    expect(text(zhOut)).toContain('result.txt')
    expect(text(zhOut)).toContain('字符')

    const enOut = await withLocale('en', () =>
      harness.script.execute({
        code: `return Array.from({ length: 120 }, (_, i) => ({ id: i, title: 'item-' + i }))`,
        output_limit: 80,
      }),
    )
    expect(text(enOut)).toContain('result.json')
    expect(text(enOut)).toContain('array[120] of object {id, title}')
    expect(text(enOut)).toContain('meta.json: execution summary and file index')
  })

  it('preserves stderr tail and error message in inline previews when stdout overflows', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({
      code: `console.log('S'.repeat(5000)); console.error('E'.repeat(10000) + 'STDERR-TAIL-NEEDLE'); throw new Error('BOOM-ROOT-CAUSE')`,
      output_limit: 400,
    })
    expect(isError(out)).toBe(true)
    const body = text(out)
    const noticeStart = body.search(/\n\[(?:输出已截断|output truncated)/)
    expect(noticeStart).toBeGreaterThan(0)
    const previewPart = body.slice(0, noticeStart)
    expect(previewPart.length).toBeLessThanOrEqual(400)
    expect(previewPart).toContain('STDERR-TAIL-NEEDLE')
    expect(previewPart).toContain('BOOM-ROOT-CAUSE')
    const dir = path.join(harness.cwd, '.coworker', 'tool_script')
    const bundleDir = path.join(dir, readdirSync(dir)[0]!)
    expect(readdirSync(bundleDir).sort()).toEqual([
      'error.txt',
      'meta.json',
      'stderr.log',
      'stdout.log',
    ])
    expect(readFileSync(path.join(bundleDir, 'error.txt'), 'utf8')).toContain('BOOM-ROOT-CAUSE')
    const meta = JSON.parse(readFileSync(path.join(bundleDir, 'meta.json'), 'utf8'))
    expect(meta.status).toBe('error')
    expect(meta.error).toContain('BOOM-ROOT-CAUSE')
  })

  it('preserves stderr tail without duplicating the header when stderr alone overflows', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({
      code: `console.error('HEAD-MARK-' + 'E'.repeat(10000) + '-TAIL-MARK'); throw new Error('STDERR-ONLY-BOOM')`,
      output_limit: 300,
    })
    expect(isError(out)).toBe(true)
    const body = text(out)
    const noticeStart = body.search(/\n\[(?:输出已截断|output truncated)/)
    expect(noticeStart).toBeGreaterThan(0)
    const previewPart = body.slice(0, noticeStart)
    expect(previewPart.length).toBeLessThanOrEqual(300)
    expect(previewPart).toContain('HEAD-MARK-')
    expect(previewPart).toContain('-TAIL-MARK')
    expect(previewPart).toContain('STDERR-ONLY-BOOM')
    expect(previewPart.match(/\[stderr\]/g)).toHaveLength(1)
  })

  it('surfaces a concise return value in inline previews when verbose stdout overflows', async () => {
    const harness = makeHarness()
    const out = await harness.script.execute({
      code: `console.log('L'.repeat(5000)); return { ok: true, found: 7 }`,
      output_limit: 300,
    })
    expect(isError(out)).toBe(false)
    const body = text(out)
    const noticeStart = body.search(/\n\[(?:输出已截断|output truncated)/)
    expect(noticeStart).toBeGreaterThan(0)
    const previewPart = body.slice(0, noticeStart)
    expect(previewPart.length).toBeLessThanOrEqual(300)
    expect(previewPart).toContain('[result]')
    expect(previewPart).toContain('"found": 7')
  })

  it('uses unique timestamped bundle directories for concurrent spills and leaves unrelated files alone', async () => {
    const harness = makeHarness({ script: { spillMaxFiles: 50 } })
    const dir = path.join(harness.cwd, '.coworker', 'tool_script')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'notes.log'), 'keep')
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        harness.script.execute({ code: `return '${index}:'.repeat(100)`, output_limit: 5 }),
      ),
    )
    expect(results.every((result) => !isError(result))).toBe(true)
    const bundles = readdirSync(dir).filter((name) => /^\d{6}-\d{6}-[a-f0-9]{6}$/.test(name))
    expect(bundles).toHaveLength(12)
    expect(new Set(bundles).size).toBe(12)
    expect(readFileSync(path.join(dir, 'notes.log'), 'utf8')).toBe('keep')
  })

  it.each(['js', ...(HAS_PYTHON ? ['python'] : [])])(
    'requires explicit selection and enforces native block budgets in %s',
    async (language) => {
      const blocks = [
        { type: 'text' as const, text: 'first' },
        { type: 'text' as const, text: 'second' },
      ]
      const harness = makeHarness({ script: { maxContentBlocks: 1 } })
      harness.registry.register({
        definition: { name: 'image', description: 'image', parameters: {} },
        async execute() {
          return { content: 'ready', content_blocks: blocks }
        },
      })
      const unselected = await harness.script.execute({
        language,
        code:
          language === 'js'
            ? 'const r = await tools.image({}); return r.content_blocks.length'
            : 'r = tools.image({}); result = len(r["content_blocks"])',
      })
      expect(isError(unselected)).toBe(false)
      expect(unselected).not.toHaveProperty('content_blocks')
      const selected = await harness.script.execute({
        language,
        output_limit: 1,
        code:
          language === 'js'
            ? 'const r = await tools.image({}); await tools.emit(r, [1, 1]); await tools.emit(r, [1]); return "selected"'
            : 'r = tools.image({}); tools.emit(r, [1, 1]); tools.emit(r, [1]); result = "selected"',
      })
      expect(isError(selected)).toBe(false)
      expect(selected).toMatchObject({
        content_blocks: [{ type: 'text', text: text(selected) }, blocks[1]],
      })
      expect(text(selected)).toContain('blocks=1')
      const exceeded = await harness.script.execute({
        language,
        code:
          language === 'js'
            ? 'await tools.emit(await tools.image({}))'
            : 'tools.emit(tools.image({}))',
      })
      expect(isError(exceeded)).toBe(true)
      expect(exceeded).not.toHaveProperty('content_blocks')
      expect(text(exceeded)).toContain('content_limit')
    },
  )

  it('enforces UTF-8 JSON bytes atomically and keeps earlier selections after a refusal', async () => {
    const block = { type: 'text' as const, text: '中文😀' }
    const bytes = Buffer.byteLength(JSON.stringify(block), 'utf8')
    const harness = makeHarness({ script: { maxContentBytes: bytes, maxContentBlocks: 8 } })
    harness.registry.register({
      definition: { name: 'image', description: 'image', parameters: {} },
      async execute() {
        return { content: 'ready', content_blocks: [block] }
      },
    })
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
      const a = await tools.image({}); const b = await tools.image({})
      await tools.emit(a)
      const refused = await tools.emit(b)
      return { refused: refused.is_error }
    `,
    })
    expect(isError(out)).toBe(false)
    expect(out).toMatchObject({ content_blocks: [{ type: 'text', text: text(out) }, block] })
    expect(text(out)).toContain('"refused": true')
    expect(text(out)).toContain(`block_bytes=${bytes}`)
    expect(text(out)).toContain('blocked=content_limit:1')
  })

  it('rejects forged replies, stale replies and invalid selections', async () => {
    const harness = makeHarness()
    harness.registry.register({
      definition: { name: 'image', description: 'image', parameters: {} },
      async execute() {
        return { content: 'ready', content_blocks: [{ type: 'text', text: 'ok' }] }
      },
    })
    for (const indices of ['[-1]', '[1]', '[0.5]', '"0"', 'null']) {
      const out = await harness.script.execute({
        code: `await tools.emit(await tools.image({}), ${indices})`,
      })
      expect(isError(out)).toBe(true)
      expect(out).not.toHaveProperty('content_blocks')
    }
    const forged = await harness.script.execute({
      code: 'await tools.emit({result_id:"other-run"})',
    })
    expect(isError(forged)).toBe(true)
    const previous = await harness.script.execute({
      code: 'return (await tools.image({})).result_id',
    })
    const staleId = text(previous).split('\n---\n')[0]
    const stale = await harness.script.execute({
      code: `await tools.emit({result_id:${JSON.stringify(staleId)}})`,
    })
    expect(isError(stale)).toBe(true)
  })

  it.each([{ maxContentBlocks: 0 }, { maxContentBytes: 0 }])(
    'can disable forwarding with %j',
    async (limits) => {
      const harness = makeHarness({ script: limits })
      harness.registry.register({
        definition: { name: 'image', description: 'image', parameters: {} },
        async execute() {
          return { content: 'ready', content_blocks: [{ type: 'text', text: 'hi' }] }
        },
      })
      const out = await harness.script.execute({ code: 'await tools.emit(await tools.image({}))' })
      expect(isError(out)).toBe(true)
      expect(out).not.toHaveProperty('content_blocks')
    },
  )
  it('applies refused-call protection to repeated invalid emissions', async () => {
    const harness = makeHarness({ script: { maxRefusedCalls: 2 } })
    const out = await harness.script.execute({
      on_error: 'return',
      code: `
      for (let i = 0; i < 10; i++) await tools.emit({})
      return 'unexpected success'
    `,
    })
    expect(isError(out)).toBe(true)
    expect(text(out)).toContain(tr('tool_result.tool_script.refused_limit', { max: 2 }))
    expect(text(out)).not.toContain('unexpected success')
  })
})
