import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, withLocale } from '@coworker/i18n'
import { describe, expect, it } from 'vitest'
import { configureLogging, flushLogging, resetLogging } from '../src/logger.js'
import {
  RestartRequestedError,
  ToolRegistry,
  ToolRegistrationError,
  ToolScopeRegistry,
  type ScopedToolInvoker,
  type Tool,
} from '../src/tools/registry.js'

function echoTool(name = 'echo', text = 'hi'): Tool {
  return {
    definition: { name, description: `echo ${name}`, parameters: { type: 'object' } },
    async execute() {
      return text
    },
  }
}

describe('ToolRegistry intercepts only affect execution, like Python (T11)', () => {
  it('keeps intercepted tools visible in definitions() and returns the reason on invoke', async () => {
    const registry = new ToolRegistry()
    registry.register(echoTool())

    const blocked = registry.scoped({ intercepts: { echo: 'blocked here' } })
    expect(blocked.definitions().map((d) => d.name)).toEqual(['echo'])

    const result = await blocked.invoke('1', 'echo', {})
    expect(result).toMatchObject({ tool_call_id: '1', content: 'blocked here', is_error: true })

    // The parent registry is unaffected.
    expect(registry.definitions().map((d) => d.name)).toEqual(['echo'])
    expect(await registry.invoke('2', 'echo', {})).toMatchObject({ content: 'hi', is_error: false })
  })

  it('still applies vision capability filtering alongside intercepts', () => {
    const registry = new ToolRegistry()
    registry.registerMany([
      echoTool(),
      { ...echoTool('see'), visionModelOnly: true },
      { ...echoTool('describe'), textModelOnly: true },
    ])
    const view = registry.scoped({ intercepts: { see: 'no eyes' } })

    expect(view.definitions({ modelHasVision: true }).map((d) => d.name)).toEqual(['echo', 'see'])
    expect(view.definitions({ modelHasVision: false }).map((d) => d.name)).toEqual([
      'describe',
      'echo',
    ])
  })
})

describe('ToolRegistry registration validation (T12)', () => {
  it('rejects a duplicate name instead of silently overwriting the first tool', () => {
    const registry = new ToolRegistry()
    const original = echoTool()
    registry.register(original)

    expect(() => registry.register(echoTool())).toThrow(ToolRegistrationError)
    expect(() => registry.register(echoTool())).toThrow("name 'echo' is already registered")
    expect(registry.get('echo')).toBe(original)
  })

  it('reports every issue of a batch and commits none of it', () => {
    const registry = new ToolRegistry()
    registry.register(echoTool())

    let error: unknown
    try {
      registry.registerMany([echoTool('echo'), echoTool('twin'), echoTool('twin')])
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(ToolRegistrationError)
    const issues = (error as ToolRegistrationError).issues
    expect(issues).toHaveLength(2)
    expect(issues[0]).toContain("name 'echo' is already registered")
    expect(issues[1]).toContain("name 'twin' duplicates item 2")
    expect(registry.definitions().map((d) => d.name)).toEqual(['echo'])
  })

  it('rejects empty, blank and whitespace-padded names', () => {
    const registry = new ToolRegistry()
    const bad = (name: string): Tool => ({
      definition: { name, description: 'x', parameters: { type: 'object' } },
      async execute() {
        return ''
      },
    })

    expect(() => registry.register(bad(''))).toThrow('name is required')
    expect(() => registry.register(bad('   '))).toThrow('name is required')
    expect(() => registry.register(bad(' padded'))).toThrow('must not have surrounding whitespace')
    expect(() => registry.register(bad('padded\t'))).toThrow('must not have surrounding whitespace')
    const numbered = {
      definition: { name: 42, description: 'x', parameters: { type: 'object' } },
      async execute() {
        return ''
      },
    }
    expect(() => registry.register(numbered as unknown as Tool)).toThrow('name must be a string')
    expect(() => registry.register({} as Tool)).toThrow('must be a Tool')
    expect(registry.definitions()).toEqual([])
  })

  it('scoped() inherits the parent intercepts and merges new ones on top', async () => {
    const registry = new ToolRegistry({ sleep: 'no sleeping', write_file: 'no writing' })
    registry.registerMany([echoTool('sleep'), echoTool('write_file'), echoTool('echo')])

    const child = registry.scoped({ intercepts: { write_file: 'still no writing', echo: 'new' } })

    expect((await child.invoke('1', 'sleep', {})).content).toBe('no sleeping')
    expect((await child.invoke('2', 'write_file', {})).content).toBe('still no writing')
    expect((await child.invoke('3', 'echo', {})).content).toBe('new')
    expect(child.definitions().map((d) => d.name)).toEqual(['echo', 'sleep', 'write_file'])

    // Without new intercepts the parent's set is carried over unchanged.
    const plain = registry.scoped()
    expect((await plain.invoke('4', 'write_file', {})).content).toBe('no writing')
    expect((await plain.invoke('5', 'echo', {})).content).toBe('hi')
  })

  it('scoped() replaces same-named tools and rejects an invalid replacement batch', async () => {
    const registry = new ToolRegistry()
    registry.register(echoTool())
    const replacement = echoTool('echo', 'replaced')

    const child = registry.scoped({ replacements: [replacement, echoTool('extra')] })
    expect(child.definitions().map((d) => d.name)).toEqual(['echo', 'extra'])
    expect((await child.invoke('1', 'echo', {})).content).toBe('replaced')
    expect((await registry.invoke('2', 'echo', {})).content).toBe('hi')

    expect(() => registry.scoped({ replacements: [echoTool('a'), echoTool('a')] })).toThrow(
      ToolRegistrationError,
    )
    expect(() => registry.scoped({ replacements: [echoTool(' ')] })).toThrow(ToolRegistrationError)
  })
})

describe('ToolRegistry error reporting is localized (T12)', () => {
  it.each(['zh-CN', 'en'] as const)(
    'reports an unknown tool through tools.framework.unknown in %s',
    async (locale) => {
      const registry = new ToolRegistry()
      const result = await withLocale(locale, () => registry.invoke('x', 'ghost', {}))
      expect(result).toMatchObject({
        tool_call_id: 'x',
        is_error: true,
        content: withLocale(locale, () => tr('tools.framework.unknown', { name: 'ghost' })),
      })
      expect(result.content).toContain('ghost')
    },
  )

  it('wraps tool exceptions in tools.framework.execution_error but rethrows restart requests', async () => {
    const registry = new ToolRegistry()
    registry.register({
      definition: { name: 'boom', description: '', parameters: { type: 'object' } },
      async execute() {
        throw new Error('tool exploded')
      },
    })
    registry.register({
      definition: { name: 'string_error', description: '', parameters: { type: 'object' } },
      async execute() {
        throw 'raw failure'
      },
    })
    registry.register({
      definition: { name: 'restart', description: '', parameters: { type: 'object' } },
      async execute() {
        throw new RestartRequestedError()
      },
    })

    const failed = await registry.invoke('1', 'boom', {})
    expect(failed).toMatchObject({
      is_error: true,
      content: tr('tools.framework.execution_error', { error: 'tool exploded' }),
    })
    expect(failed.content).toContain('tool exploded')
    expect((await registry.invoke('2', 'string_error', {})).content).toContain('raw failure')
    await expect(registry.invoke('3', 'restart', {})).rejects.toThrow(RestartRequestedError)
  })

  it('reports a tool that raised with its cause, and keeps registrations in the file', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-registry-log-'))
    const logFile = path.join(dir, 'runtime.log')
    const lines: string[] = []
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    try {
      const registry = new ToolRegistry()
      registry.register({
        definition: { name: 'boom', description: '', parameters: { type: 'object' } },
        async execute() {
          throw new Error('tool exploded')
        },
      })
      await registry.invoke('1', 'boom', {})

      // A tool may throw to hand the model an error result, so the registry
      // reports a handled failure rather than a crash.
      expect(lines).toEqual([
        expect.stringMatching(
          /WARNING +\| \[core\.tools\.registry\] Tool 'boom' raised: tool exploded$/,
        ),
      ])
      // Registering is startup detail: debug, so only the file has it.
      await flushLogging()
      const file = readFileSync(logFile, 'utf8')
      expect(file).toContain('DEBUG    | core.tools.registry | Registered tool: boom')
    } finally {
      resetLogging()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('honours is_error on a structured tool output without discarding its content', async () => {
    const registry = new ToolRegistry()
    registry.register({
      definition: { name: 'partial', description: '', parameters: { type: 'object' } },
      async execute() {
        return { content: 'half of the output', is_error: true }
      },
    })
    registry.register({
      definition: { name: 'blocks', description: '', parameters: { type: 'object' } },
      async execute() {
        return {
          content: 'with image',
          is_error: false,
          content_blocks: [{ type: 'text', text: 'with image' }],
        }
      },
    })

    expect(await registry.invoke('1', 'partial', {})).toEqual({
      tool_call_id: '1',
      content: 'half of the output',
      is_error: true,
    })
    expect(await registry.invoke('2', 'blocks', {})).toEqual({
      tool_call_id: '2',
      content: 'with image',
      content_blocks: [{ type: 'text', text: 'with image' }],
      is_error: false,
    })
  })

  it('offers each batch to every tool that prepares for it, once per tool', () => {
    const seen: Array<[string, number]> = []
    const batchTool = (name: string): Tool => ({
      ...echoTool(name),
      prepareBatch(calls) {
        seen.push([name, calls.length])
      },
    })
    const registry = new ToolRegistry()
    registry.register(batchTool('first'))
    registry.register(batchTool('second'))
    registry.register(echoTool('plain'))

    registry.prepareBatch([
      { name: 'first', arguments: { n: 1 } },
      { name: 'plain', arguments: {} },
      { name: 'second', arguments: {} },
      { name: 'first', arguments: { n: 2 } },
      { name: 'missing' },
    ])

    expect(seen).toEqual([
      ['first', 5],
      ['second', 5],
    ])
  })

  it('keeps scoped() views live-synced with parent register/unregister while preserving replacements and intercepts', async () => {
    const parent = new ToolRegistry({ blocked_parent: 'no parent' })
    parent.registerMany([
      echoTool('keep', 'parent-keep'),
      echoTool('replace_me', 'parent-orig'),
      echoTool('removable', 'parent-removable'),
      echoTool('blocked_parent', 'never'),
    ])

    const view = parent.scoped({
      replacements: [echoTool('replace_me', 'child-override'), echoTool('child_only', 'child')],
      intercepts: { keep: 'blocked in child' },
    })

    // Parent adds a new tool AFTER scoped() was created -> existing view sees it immediately!
    parent.register(echoTool('late_added', 'fresh'))
    expect(view.get('late_added')).toBeDefined()
    expect(view.definitions().map((d) => d.name)).toContain('late_added')
    expect((await view.invoke('1', 'late_added', {})).content).toBe('fresh')

    // Parent unregisters `removable` -> existing view immediately loses it!
    parent.unregister('removable')
    expect(view.get('removable')).toBeUndefined()
    expect(view.definitions().map((d) => d.name)).not.toContain('removable')
    expect((await view.invoke('2', 'removable', {})).is_error).toBe(true)

    // Child replacement survives even if parent unregisters original, and intercepts stay intact.
    expect((await view.invoke('3', 'replace_me', {})).content).toBe('child-override')
    expect((await view.invoke('4', 'keep', {})).content).toBe('blocked in child')
    expect((await view.invoke('5', 'blocked_parent', {})).content).toBe('no parent')
    expect((await view.invoke('6', 'child_only', {})).content).toBe('child')
  })

  it('ToolScopeRegistry manages main/sprite/bubble tool factories with double-end idempotent teardown', async () => {
    const scopeRegistry = new ToolScopeRegistry()
    const mainTools = new ToolRegistry()
    const spriteTools = new ToolRegistry()
    const bubbleTools = new ToolRegistry()
    const disposedScopes: string[] = []

    const mainHandle = scopeRegistry.openScope({ kind: 'main', scopeId: 'main' }, mainTools)
    const spriteHandle = scopeRegistry.openScope({ kind: 'sprite', scopeId: 'sp1' }, spriteTools)

    const unregisterFactory = scopeRegistry.registerFactory((scope) => ({
      tools: [echoTool(`scoped_${scope.kind}`, `${scope.kind}:${scope.scopeId}`)],
      dispose: () => {
        disposedScopes.push(`${scope.kind}:${scope.scopeId}`)
      },
    }))

    // Existing open scopes received the factory immediately.
    expect(mainTools.get('scoped_main')).toBeDefined()
    expect(spriteTools.get('scoped_sprite')).toBeDefined()

    // Newly opened bubble scope also receives active factories.
    const bubbleHandle = scopeRegistry.openScope({ kind: 'bubble', scopeId: 'b1' }, bubbleTools)
    expect(bubbleTools.get('scoped_bubble')).toBeDefined()

    // Closing bubble scope disposes ONLY bubble's resources.
    await bubbleHandle.dispose()
    expect(bubbleTools.get('scoped_bubble')).toBeUndefined()
    expect(disposedScopes).toEqual(['bubble:b1'])

    // Concurrent scope close + factory unregister runs each disposer strictly once!
    await Promise.all([spriteHandle.dispose(), unregisterFactory(), mainHandle.dispose()])
    expect(mainTools.get('scoped_main')).toBeUndefined()
    expect(spriteTools.get('scoped_sprite')).toBeUndefined()
    expect([...disposedScopes].sort()).toEqual(['bubble:b1', 'main:main', 'sprite:sp1'])
  })

  it('ToolScopeRegistry allows overriding inherited parent tools and rolls back atomically on partial attach failure', async () => {
    const scopeRegistry = new ToolScopeRegistry()
    const mainTools = new ToolRegistry()
    mainTools.register(echoTool('browser_open', 'main-browser'))

    const bubbleTools = mainTools.scoped()
    const bubbleHandle = scopeRegistry.openScope(
      { kind: 'bubble', scopeId: 'b-shadow' },
      bubbleTools,
    )

    // Register a scoped factory that overrides parent's `browser_open` in bubble scope.
    const unregisterBrowser = scopeRegistry.registerFactory((scope) =>
      scope.kind === 'bubble'
        ? { tools: [echoTool('browser_open', `bubble-browser:${scope.scopeId}`)] }
        : null,
    )

    expect((await mainTools.invoke('1', 'browser_open', {})).content).toBe('main-browser')
    expect((await bubbleTools.invoke('2', 'browser_open', {})).content).toBe(
      'bubble-browser:b-shadow',
    )

    // Unregistering the scoped factory cleanly restores the parent's tool in the child view.
    await unregisterBrowser()
    expect((await bubbleTools.invoke('3', 'browser_open', {})).content).toBe('main-browser')

    // Partial failure rollback in registerFactory(): 2nd scope fails -> 1st scope rolls back & factory is not kept.
    const otherTools = new ToolRegistry()
    otherTools.register(echoTool('dup_local', 'existing-local'))
    const otherHandle = scopeRegistry.openScope({ kind: 'sprite', scopeId: 'sp-dup' }, otherTools)
    const rolledBack: string[] = []
    expect(() =>
      scopeRegistry.registerFactory((scope) => ({
        tools: [echoTool('dup_local', `from:${scope.scopeId}`)],
        dispose: () => {
          rolledBack.push(`${scope.kind}:${scope.scopeId}`)
        },
      })),
    ).toThrow(/already registered/)
    // Both the already-attached bubble binding and the colliding sprite bundle must be disposed!
    expect(bubbleTools.get('dup_local')).toBeUndefined()
    expect([...rolledBack].sort()).toEqual(['bubble:b-shadow', 'sprite:sp-dup'])

    // Partial failure rollback in openScope(): 2nd factory throws -> 1st factory rolls back & scope key stays free.
    const openRolledBack: string[] = []
    const unregGood = scopeRegistry.registerFactory((scope) =>
      scope.scopeId === 'b-fail-open'
        ? {
            tools: [echoTool('good_tool', 'ok')],
            dispose: () => {
              openRolledBack.push('good')
            },
          }
        : null,
    )
    let shouldFail = true
    const unregFlaky = scopeRegistry.registerFactory((scope) => {
      if (scope.scopeId === 'b-fail-open' && shouldFail) {
        throw new Error('factory boom')
      }
      return null
    })

    const flakyTools = new ToolRegistry()
    expect(() =>
      scopeRegistry.openScope({ kind: 'bubble', scopeId: 'b-fail-open' }, flakyTools),
    ).toThrow(/factory boom/)
    expect(flakyTools.get('good_tool')).toBeUndefined()
    expect(openRolledBack).toEqual(['good'])

    // Scope key was rolled back, so reopening after fixing the factory succeeds cleanly.
    shouldFail = false
    const reopened = scopeRegistry.openScope({ kind: 'bubble', scopeId: 'b-fail-open' }, flakyTools)
    expect(flakyTools.get('good_tool')).toBeDefined()

    await reopened.dispose()
    await unregFlaky()
    await unregGood()
    await otherHandle.dispose()
    await bubbleHandle.dispose()
  })

  it('ToolScopeRegistry shares in-flight async disposal so concurrent callers both await completion once', async () => {
    const scopeRegistry = new ToolScopeRegistry()
    const mainTools = new ToolRegistry()
    let disposeCalls = 0
    let finished = false
    let releaseDispose!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseDispose = resolve
    })

    const unregisterFactory = scopeRegistry.registerFactory(() => ({
      tools: [echoTool('slow_tool', 'ok')],
      dispose: async () => {
        disposeCalls += 1
        await gate
        finished = true
      },
    }))

    const handle = scopeRegistry.openScope({ kind: 'main', scopeId: 'main' }, mainTools)
    expect(mainTools.has('slow_tool')).toBe(true)

    // Start scope disposal first, then immediately unregister the factory while disposal is still pending.
    let scopeResolved = false
    let factoryResolved = false
    const pScope = handle.dispose().then(() => {
      scopeResolved = true
    })
    // Tool is already removed synchronously before the async bundle teardown finishes.
    expect(mainTools.has('slow_tool')).toBe(false)

    const pFactory = unregisterFactory().then(() => {
      factoryResolved = true
    })

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(disposeCalls).toBe(1)
    expect(scopeResolved).toBe(false)
    expect(factoryResolved).toBe(false)
    expect(finished).toBe(false)

    releaseDispose()
    await Promise.all([pScope, pFactory])
    expect(disposeCalls).toBe(1)
    expect(finished).toBe(true)
    expect(scopeResolved).toBe(true)
    expect(factoryResolved).toBe(true)
  })

  it('rejects captured tool references on plugin unload or scope close and coalesces concurrent factory unregisters', async () => {
    const scopeRegistry = new ToolScopeRegistry()
    const mainTools = new ToolRegistry()
    mainTools.register({
      textModelOnly: true,
      definition: { name: 'text_only_helper', description: 'text', parameters: { type: 'object' } },
      execute: async () => 'text-ok',
    })
    let seenToolNames: ReadonlySet<string> | undefined
    let releaseDispose!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseDispose = resolve
    })
    let disposeCalls = 0
    const unregisterFactory = scopeRegistry.registerFactory((scope) => {
      seenToolNames = scope.toolNames?.()
      return {
        tools: [echoTool('guarded_tool', 'live')],
        dispose: async () => {
          disposeCalls += 1
          await gate
        },
      }
    })
    const handle = scopeRegistry.openScope({ kind: 'main', scopeId: 'main' }, mainTools)
    // `toolNames()` includes textModelOnly tools as well.
    expect(seenToolNames?.has('text_only_helper')).toBe(true)

    const captured = mainTools.get('guarded_tool')!
    expect(await captured.execute({}, {})).toBe('live')

    // Two concurrent unregisterFactory calls must both await the same async disposal.
    let firstDone = false
    let secondDone = false
    const p1 = unregisterFactory().then(() => {
      firstDone = true
    })
    const p2 = unregisterFactory().then(() => {
      secondDone = true
    })
    // Captured tool fails fast immediately upon plugin unload even while scope stays open!
    await expect(captured.execute({}, {})).rejects.toThrow(/owning plugin was unloaded/i)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(firstDone).toBe(false)
    expect(secondDone).toBe(false)

    releaseDispose()
    await Promise.all([p1, p2])
    expect(disposeCalls).toBe(1)
    expect(firstDone).toBe(true)
    expect(secondDone).toBe(true)

    // Scope-close liveness rejection still works on newly attached tools too.
    const unregister2 = scopeRegistry.registerFactory(() => ({
      tools: [echoTool('scope_guarded', 'ok')],
    }))
    const captured2 = mainTools.get('scope_guarded')!
    await handle.dispose()
    await expect(captured2.execute({}, {})).rejects.toThrow(/tool scope was closed/i)
    await unregister2()
  })
})

describe('scoped nested tool invocation', () => {
  it('discovers live inherited tools, applies interceptions, preserves context, observes results, and revokes captured invokers', async () => {
    const parent = new ToolRegistry()
    const registry = parent.scoped({ intercepts: { blocked: 'blocked in bubble' } })
    parent.register(echoTool('blocked'))
    const scopes = new ToolScopeRegistry()
    let tools!: ScopedToolInvoker
    const events: string[] = []
    const remove = scopes.registerFactory((scope) => {
      tools = scope.tools!
      return { tools: [] }
    })
    const handle = scopes.openScope(
      {
        kind: 'bubble',
        scopeId: 'b',
        toolObserver: {
          onCall: (id, name) => {
            events.push(`call:${id}:${name}`)
          },
          onResult: (id, name, _args, result) => {
            events.push(`result:${id}:${name}:${result.is_error}`)
          },
        },
      },
      registry,
    )
    expect(tools.names()).not.toContain('blocked')
    expect(tools.isAvailable('blocked')).toBe(false)
    parent.register({
      definition: { name: 'echo', description: 'echo', parameters: {} },
      execute: async (_args, ctx) =>
        JSON.stringify({ owner: ctx.owner, inline: ctx.inline, id: ctx.toolCallId }),
    })
    expect(tools.names()).toContain('echo')
    const result = await tools.invoke('nested', 'echo', {}, { owner: 'b', inline: true })
    expect(JSON.parse(result.content)).toEqual({ owner: 'b', inline: true, id: 'nested' })
    expect((await tools.invoke('denied', 'blocked', {})).content).toBe('blocked in bubble')
    parent.unregister('echo')
    expect(tools.isAvailable('echo')).toBe(false)
    expect((await tools.invoke('missing', 'echo', {})).is_error).toBe(true)
    expect(events).toEqual([
      'call:nested:echo',
      'result:nested:echo:false',
      'call:denied:blocked',
      'result:denied:blocked:true',
      'call:missing:echo',
      'result:missing:echo:true',
    ])
    await remove()
    expect(tools.names()).toEqual([])
    await expect(tools.invoke('late', 'blocked', {})).rejects.toThrow()
    await handle.dispose()
  })

  it('aborts nested invocations when their owning factory is removed or the scope closes', async () => {
    for (const closeScope of [false, true]) {
      const scopes = new ToolScopeRegistry()
      const registry = new ToolRegistry()
      let tools!: ScopedToolInvoker
      let started!: () => void
      const ready = new Promise<void>((resolve) => {
        started = resolve
      })
      registry.register({
        definition: { name: 'wait', description: 'wait', parameters: {} },
        execute: async (_args, ctx) => {
          started()
          await new Promise<void>((resolve) =>
            ctx.signal!.addEventListener('abort', () => resolve(), { once: true }),
          )
          return 'cancelled'
        },
      })
      const remove = scopes.registerFactory((scope) => {
        tools = scope.tools!
        return { tools: [] }
      })
      const handle = scopes.openScope({ kind: 'main', scopeId: 'main' }, registry)
      const running = tools.invoke('nested', 'wait', {})
      await ready
      await (closeScope ? handle.dispose() : remove())
      expect((await running).content).toBe('cancelled')
      await expect(tools.invoke('late', 'wait', {})).rejects.toThrow()
      await handle.dispose()
      await remove()
    }
  })

  it('preserves activityKind metadata on definitions and forwards it to scoped observers', async () => {
    const registry = new ToolRegistry()
    registry.register({
      definition: { name: 'look', description: 'look', parameters: {}, activityKind: 'explore' },
      execute: async () => 'ok',
    })
    expect(registry.definitions().find((def) => def.name === 'look')?.activityKind).toBe('explore')
    expect(registry.activityKindFor('look')).toBe('explore')
    expect(registry.activityKindFor('missing')).toBeUndefined()

    const scopes = new ToolScopeRegistry()
    const observed: Array<string | undefined> = []
    let tools!: ScopedToolInvoker
    const remove = scopes.registerFactory((scope) => {
      tools = scope.tools!
      return { tools: [] }
    })
    const handle = scopes.openScope(
      {
        kind: 'main',
        scopeId: 'main',
        toolObserver: {
          onCall: (_id, _name, _args, activityKind) => observed.push(activityKind),
          onResult: () => undefined,
        },
      },
      registry,
    )
    await tools.invoke('nested-look', 'look', {})
    expect(observed).toEqual(['explore'])
    await handle.dispose()
    await remove()
  })

  it('sorts tools deterministically by (tier, ownerId, name) across disable/enable/reload and preserves parent slots in scoped()', () => {
    const registry = new ToolRegistry()
    // Register out of order across tiers and owners.
    registry.register(echoTool('ext_b'), { tier: 2, ownerId: 'local:z-plugin' })
    registry.register(echoTool('builtin_z'), { tier: 1, ownerId: 'builtin:b-plugin' })
    registry.register(echoTool('core_z'))
    registry.register(echoTool('ext_a'), { tier: 2, ownerId: 'local:a-plugin' })
    registry.register(echoTool('builtin_a'), { tier: 1, ownerId: 'builtin:a-plugin' })
    registry.register(echoTool('core_a'))
    registry.register(echoTool('builtin_b'), { tier: 1, ownerId: 'builtin:a-plugin' })

    const expectedOrder = [
      'core_a',
      'core_z',
      'builtin_a',
      'builtin_b',
      'builtin_z',
      'ext_a',
      'ext_b',
    ]
    expect(registry.definitions().map((d) => d.name)).toEqual(expectedOrder)

    // Unregistering and re-registering a middle builtin tool restores the exact slot.
    registry.unregister('builtin_a')
    registry.register(echoTool('builtin_a', 'reloaded'), { tier: 1, ownerId: 'builtin:a-plugin' })
    expect(registry.definitions().map((d) => d.name)).toEqual(expectedOrder)

    // `scoped({ replacements })` inherits the parent's (tier, ownerId) slot so a child
    // override stays byte-identical in order to the parent registry.
    const child = registry.scoped({
      replacements: [echoTool('builtin_z', 'scoped-override'), echoTool('ext_a', 'scoped-ext')],
    })
    expect(child.definitions().map((d) => d.name)).toEqual(expectedOrder)

    // ToolScopeRegistry propagates (tier, ownerId) metadata regardless of attach order.
    const scopes = new ToolScopeRegistry()
    const regA = new ToolRegistry()
    const regB = new ToolRegistry()
    const hA = scopes.openScope({ kind: 'main', scopeId: 'a' }, regA)
    const unreg2 = scopes.registerFactory(() => ({ tools: [echoTool('p_two')] }), {
      tier: 2,
      ownerId: 'local:two',
    })
    const unreg1 = scopes.registerFactory(() => ({ tools: [echoTool('p_one')] }), {
      tier: 1,
      ownerId: 'builtin:one',
    })
    regA.register(echoTool('c_core'))

    regB.register(echoTool('c_core'))
    const hB = scopes.openScope({ kind: 'sprite', scopeId: 'b' }, regB)

    expect(regA.definitions().map((d) => d.name)).toEqual(['c_core', 'p_one', 'p_two'])
    expect(regB.definitions().map((d) => d.name)).toEqual(['c_core', 'p_one', 'p_two'])

    void Promise.all([hA.dispose(), hB.dispose(), unreg1(), unreg2()])
  })
})
