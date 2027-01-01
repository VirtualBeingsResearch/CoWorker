import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  TOOL_SERVICE,
  ToolRegistry,
  ToolScopeRegistry,
  type ScopedToolFactory,
} from '@coworker/core'
import { validatePluginManifest, type Dispose, type PluginHostContext } from '@coworker/plugin-sdk'
import {
  BrowserSessionStore,
  createBrowserScopeFactory,
  createBrowserTools,
  type BrowserDriver,
  type BrowserPage,
  createToolBrowserPlugin,
  TOOL_BROWSER_PLUGIN_ID,
} from '../src/index.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function tempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-browser-scope-'))
  dirs.push(dir)
  return dir
}

/** A fake driver whose closes are counted, standing in for Playwright. */
function fakeDriver(closed: { count: number }): { driver: BrowserDriver; page: BrowserPage } {
  const page: BrowserPage = {
    url: 'https://open.example',
    goto: async () => undefined,
    title: async () => 'Example',
    screenshot: async () => Buffer.alloc(0),
    locator: () => {
      throw new Error('not used here')
    },
    evaluate: (async () => undefined) as unknown as BrowserPage['evaluate'],
    innerText: async () => '',
    content: async () => '',
  }
  const driver: BrowserDriver = {
    async launch() {
      return {
        async newContext() {
          return { pages: [page], newPage: async () => page, close: async () => undefined }
        },
        async close() {
          closed.count += 1
        },
      }
    },
  }
  return { driver, page }
}

describe('builtin:tool-browser scoped factory', () => {
  it('validates its manifest and requires the tool service', () => {
    const plugin = createToolBrowserPlugin()
    expect(validatePluginManifest(plugin.manifest)).toEqual([])
    expect(plugin.manifest.id).toBe(TOOL_BROWSER_PLUGIN_ID)
    expect(plugin.manifest.requires).toEqual(['core:tools'])
    expect(plugin.manifest.defaultEnabled).toBe(true)
  })

  it('attaches browser tools to main and sprite scopes and closes sprite sessions with the scope', async () => {
    const root = tempRoot()
    const closed = { count: 0 }
    const { driver } = fakeDriver(closed)
    const store = new BrowserSessionStore({ screenshotsDir: path.join(root, 'shots'), driver })
    const { factory, dispose } = createBrowserScopeFactory(store)

    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(factory)

    const mainRegistry = new ToolRegistry()
    const mainHandle = toolScopes.openScope(
      { kind: 'main', scopeId: 'main', workspaceRoot: root },
      mainRegistry,
    )
    for (const name of [
      'browser_open',
      'browser_screenshot',
      'browser_action',
      'browser_get_content',
      'browser_close',
      'browser_view',
      'browser_list_sessions',
    ]) {
      expect(mainRegistry.has(name)).toBe(true)
    }
    const opened = await mainRegistry.invoke('m1', 'browser_open', { url: 'https://main.example' })
    expect(opened.is_error).toBe(false)
    const mainSession = /session_id=([0-9a-f]+)/.exec(opened.content)![1]!
    expect(store.get(mainSession)?.owner).toBe('main')

    // A sprite scope binds its own default owner without re-registering names.
    const spriteRegistry = new ToolRegistry()
    const spriteHandle = toolScopes.openScope(
      { kind: 'sprite', scopeId: 'sprite:spr_one', workspaceRoot: root },
      spriteRegistry,
    )
    const spriteOpen = await spriteRegistry.invoke('s1', 'browser_open', {
      url: 'https://sprite.example',
    })
    const spriteSession = /session_id=([0-9a-f]+)/.exec(spriteOpen.content)![1]!
    expect(store.get(spriteSession)?.owner).toBe('sprite:spr_one')

    await spriteHandle.dispose()
    expect(store.all().map((session) => session.session_id)).toEqual([mainSession])
    expect(closed.count).toBe(1)

    // Main sessions survive the sprite scope and die with the plugin teardown.
    await mainHandle.dispose()
    expect(store.all()).toEqual([])
    expect(closed.count).toBe(2)
    await dispose()
    expect(closed.count).toBe(2)
  })

  it('gives bubble scopes no duplicate tools but reclaims their sessions on scope close', async () => {
    const root = tempRoot()
    const closed = { count: 0 }
    const { driver } = fakeDriver(closed)
    const store = new BrowserSessionStore({ screenshotsDir: path.join(root, 'shots'), driver })
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createBrowserScopeFactory(store).factory)

    const registry = new ToolRegistry()
    for (const tool of createBrowserTools(store)) registry.register(tool)
    const bubbleRegistry = registry.scoped({})
    const handle = toolScopes.openScope(
      { kind: 'bubble', scopeId: 'bbl_browser_test', workspaceRoot: root },
      bubbleRegistry,
    )
    // The bubble keeps the inherited tools (zero new registrations) and names
    // itself via the tool context, so its sessions carry its owner.
    expect(bubbleRegistry.has('browser_open')).toBe(true)
    const opened = await bubbleRegistry.invoke(
      'b1',
      'browser_open',
      { url: 'https://bubble.example' },
      { owner: 'bbl_browser_test' },
    )
    const sessionId = /session_id=([0-9a-f]+)/.exec(opened.content)![1]!
    expect(store.get(sessionId)?.owner).toBe('bbl_browser_test')

    await handle.dispose()
    expect(store.get(sessionId)).toBeUndefined()
    expect(closed.count).toBe(1)
  })

  it('redacts URLs and local filesystem paths in diagnostics launch errors', async () => {
    const store = new BrowserSessionStore({
      screenshotsDir: path.join(tempRoot(), 'shots'),
      driverFactory: async () => {
        throw new Error(
          'launch failed: C:\\Users\\alice\\AppData\\Chrome.exe /home/bob/.cache/ms-playwright https://secret.example/path?token=abc',
        )
      },
    })
    await expect(store.getDriver()).rejects.toThrow()
    const diagnostic = store.diagnostics()
    expect(diagnostic.last_launch_error).toContain('[path]')
    expect(diagnostic.last_launch_error).toContain('[url]')
    expect(diagnostic.last_launch_error).not.toContain('alice')
    expect(diagnostic.last_launch_error).not.toContain('bob')
    expect(diagnostic.last_launch_error).not.toContain('secret.example')
  })

  it('awaits async browser.close() on scope disposal and runs LIFO tool teardown before store.stop()', async () => {
    const root = tempRoot()
    const events: string[] = []
    let releaseClose!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    const { page } = fakeDriver({ count: 0 })
    const asyncDriver: BrowserDriver = {
      async launch() {
        return {
          async newContext() {
            return { pages: [page], newPage: async () => page, close: async () => undefined }
          },
          async close() {
            events.push('browser.close:start')
            await closeGate
            events.push('browser.close:done')
          },
        }
      },
      async stop() {
        events.push('driver.stop')
      },
    }

    // Exercise the real plugin apply() against a LIFO cleanup stack (matching CoworkerPluginHost).
    const lifoStack: Array<() => void | Promise<void>> = []
    const toolScopes = new ToolScopeRegistry()
    const mainRegistry = new ToolRegistry()
    const mainHandle = toolScopes.openScope(
      { kind: 'main', scopeId: 'main', workspaceRoot: root },
      mainRegistry,
    )

    const plugin = createToolBrowserPlugin({ driver: asyncDriver, dataDir: root })
    const fakeCtx = {
      effect(setup: () => void | Dispose) {
        const cleanup = setup()
        if (typeof cleanup === 'function') lifoStack.push(cleanup)
        return () => undefined
      },
      extensionPoints: {
        contribute: () => () => undefined,
      },
      services: {
        optional(_token: unknown) {
          return undefined
        },
        require(token: unknown) {
          expect(token).toBe(TOOL_SERVICE)
          return {
            register() {
              return () => undefined
            },
            registerScopedFactory(factory: ScopedToolFactory) {
              const unreg = toolScopes.registerFactory(factory)
              lifoStack.push(async () => {
                events.push('factory.unregister:start')
                await unreg()
                events.push(`factory.unregister:done(hasTool=${mainRegistry.has('browser_open')})`)
              })
              return unreg
            },
          }
        },
      },
    } as unknown as PluginHostContext

    const ret = await plugin.apply(fakeCtx)
    if (typeof ret === 'function') lifoStack.push(ret)

    expect(mainRegistry.has('browser_open')).toBe(true)
    const opened = await mainRegistry.invoke('m1', 'browser_open', { url: 'https://async.example' })
    expect(opened.is_error).toBe(false)

    // Trigger plugin disable (LIFO): factory unregister + async browser.close() MUST complete
    // before driver.stop() runs, and disable must NOT resolve before browser.close() resolves.
    let teardownDone = false
    const teardownPromise = (async () => {
      for (let i = lifoStack.length - 1; i >= 0; i -= 1) {
        await lifoStack[i]!()
      }
      teardownDone = true
    })()

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(mainRegistry.has('browser_open')).toBe(false)
    expect(teardownDone).toBe(false)
    expect(events).toEqual(['factory.unregister:start', 'browser.close:start'])

    releaseClose()
    await teardownPromise
    expect(teardownDone).toBe(true)
    expect(events).toEqual([
      'factory.unregister:start',
      'browser.close:start',
      'browser.close:done',
      'factory.unregister:done(hasTool=false)',
      'driver.stop',
    ])

    await mainHandle.dispose()
  })
})
