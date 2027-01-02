import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createToolBrowserPlugin,
  TOOL_BROWSER_PLUGIN_ID,
  type BrowserDriver,
  type BrowserPage,
} from '@coworker/plugin-tool-browser'
import { TOOL_SCRIPT_PLUGIN_ID, TOOL_SCRIPT_DEFAULT_CONFIG } from '@coworker/plugin-tool-script'
import { WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import { TOOL_CODE_EXEC_PLUGIN_ID } from '@coworker/plugin-tool-code-exec'
import { TOOL_WEB_SEARCH_PLUGIN_ID } from '@coworker/plugin-tool-web-search'
import {
  createCoreProvider,
  flushLogging,
  loadConfig,
  resetLogging,
  runCommandProbe,
  ToolRegistry,
  ToolScopeRegistry,
} from '@coworker/core'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import { createRuntimeFromConfig } from '../src/cli.js'
import { createServerProvider, ServerPluginDispatchers } from '../src/plugins/index.js'

const ADMIN_TOKEN = 'tool-plugin-test-token'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await flushLogging()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  await flushLogging()
  resetLogging()
})

describe('builtin tool plugins (browser / code-exec / script / web-search)', () => {
  it('boots as active business plugins, syncs across main and sprite domains, kills running jobs, and bridges web_search config', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-tool-plugins-'))
    cleanups.push(() =>
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    )

    const config = loadConfig({
      COWORKER_DATA_DIR: tmp,
      COWORKER_PROFILE: 'desktop',
      COWORKER_ENABLE_MOCK_PROVIDER: '1',
      MEMORY__BACKEND: 'file',
      ADMIN__TOKEN: ADMIN_TOKEN,
    })

    const booted = await createRuntimeFromConfig(config)
    cleanups.push(() => booted.close())

    // All four tool plugins start active (defaultEnabled, not critical, so a
    // user may disable them from the plugins console).
    for (const id of [
      TOOL_BROWSER_PLUGIN_ID,
      TOOL_CODE_EXEC_PLUGIN_ID,
      TOOL_SCRIPT_PLUGIN_ID,
      TOOL_WEB_SEARCH_PLUGIN_ID,
    ]) {
      const status = booted.pluginHost.getStatus(id)
      expect(status?.state, id).toBe('active')
      expect(status?.critical, id).toBe(false)
    }

    const scriptSettings = booted.pluginHost.extensionPoints
      .listEntries(WEB_UI_EXTENSION_POINT)
      .find((entry) => entry.pluginId === TOOL_SCRIPT_PLUGIN_ID)?.contribution
    expect(scriptSettings?.surface).toBe('admin')
    expect(scriptSettings?.declarativeConfig?.binding).toEqual({
      mode: 'plugin_config',
      pluginId: TOOL_SCRIPT_PLUGIN_ID,
    })
    const budgetFields = scriptSettings?.declarativeConfig?.cards[0]?.fields
    expect(budgetFields?.map((field) => field.key)).toEqual(Object.keys(TOOL_SCRIPT_DEFAULT_CONFIG))
    for (const field of budgetFields ?? []) {
      expect(field.type).toBe('integer')
      expect(field.hotReload).toBe(true)
      expect(field.defaultValue).toBe(
        TOOL_SCRIPT_DEFAULT_CONFIG[field.key as keyof typeof TOOL_SCRIPT_DEFAULT_CONFIG],
      )
      for (const locale of ['en', 'zh-CN'] as const) {
        expect(scriptSettings?.locales?.[locale]?.[field.labelKey]).toBeTruthy()
        expect(scriptSettings?.locales?.[locale]?.[field.hintKey!]).toBeTruthy()
      }
    }
    // Create a live sprite so we can verify multi-domain (main + sprite) sync.
    mkdirSync(path.join(tmp, 'sprite-ws'), { recursive: true })
    const sprite = booted.spriteManager.create({
      name: 'Tool Scope Sprite',
      role: 'Verifies live tool plugin propagation across domains',
      workspacePath: path.join(tmp, 'sprite-ws'),
    })

    const mainToolNames = () =>
      new Set(booted.runtime.tools.definitions().map((definition) => definition.name))
    const spriteToolNames = () =>
      new Set(sprite.runtime.tools.definitions().map((definition) => definition.name))

    expect(mainToolNames()).toContain('tool_script')
    expect(spriteToolNames()).toContain('tool_script')
    const scriptResult = await sprite.runtime.tools.invoke('script-plugin', 'tool_script', {
      code: 'return await tools.task_list({})',
    })
    expect(scriptResult.is_error, scriptResult.content).toBe(false)
    await booted.pluginHost.updateConfig(TOOL_SCRIPT_PLUGIN_ID, { maxCalls: 1 })
    const limitedScript = await sprite.runtime.tools.invoke('script-limited', 'tool_script', {
      code: 'await tools.task_list({}); await tools.task_list({})',
    })
    expect(limitedScript.is_error).toBe(true)
    await booted.pluginHost.updateConfig(TOOL_SCRIPT_PLUGIN_ID, { maxCalls: 0 })
    expect(
      (
        await sprite.runtime.tools.invoke('script-unlimited', 'tool_script', {
          code: 'await tools.task_list({}); await tools.task_list({})',
        })
      ).is_error,
    ).toBe(false)
    await booted.pluginHost.disable(TOOL_SCRIPT_PLUGIN_ID)
    expect(mainToolNames()).not.toContain('tool_script')
    expect(spriteToolNames()).not.toContain('tool_script')
    expect(mainToolNames()).toContain('execute_code')
    await booted.pluginHost.enable(TOOL_SCRIPT_PLUGIN_ID)
    expect(mainToolNames()).toContain('tool_script')
    expect(spriteToolNames()).toContain('tool_script')

    expect(mainToolNames()).toContain('execute_code')
    expect(mainToolNames()).toContain('search_web')
    expect(mainToolNames()).toContain('browser_open')
    expect(spriteToolNames()).toContain('execute_code')
    expect(spriteToolNames()).toContain('search_web')
    expect(spriteToolNames()).toContain('browser_open')

    // Start a long-running job on the main domain, then disable the code-exec plugin:
    // the job must be killed and published to codeJobs, and tools vanish from main & sprite.
    const finishedJobs: Array<{ id: string; status: string }> = []
    const unsubCodeJobs = booted.runtime.codeJobs?.onJobFinished((snap) => {
      finishedJobs.push({ id: snap.job_id, status: snap.status })
    })
    cleanups.push(() => unsubCodeJobs?.())

    const started = await booted.runtime.tools.invoke('c1', 'execute_code', {
      language: 'node',
      code: 'setTimeout(() => {}, 15_000)',
    })
    expect(started.is_error).toBe(false)
    const jobId = /job_id=([0-9a-f]{8})/.exec(started.content)?.[1]
    expect(jobId).toBeTruthy()

    await booted.pluginHost.disable(TOOL_CODE_EXEC_PLUGIN_ID)
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.state).toBe('disabled')
    expect(mainToolNames()).not.toContain('execute_code')
    expect(spriteToolNames()).not.toContain('execute_code')
    expect(mainToolNames()).toContain('search_web')
    await vi.waitFor(() => expect(finishedJobs).toContainEqual({ id: jobId, status: 'killed' }), {
      timeout: 5_000,
    })

    // Re-enabling attaches code tools again across BOTH main and sprite scopes.
    await booted.pluginHost.enable(TOOL_CODE_EXEC_PLUGIN_ID)
    expect(mainToolNames()).toContain('execute_code')
    expect(spriteToolNames()).toContain('execute_code')

    // Disabling code-exec must NOT break core OS process primitives used by CommandProbeTriggerSource.
    await booted.pluginHost.disable(TOOL_CODE_EXEC_PLUGIN_ID)
    const probeResult = await runCommandProbe(
      {
        kind: 'command_probe',
        language: 'node',
        command: "console.log('probe-ok')",
        interval_seconds: 60,
        mode: 'stdout_match',
        expect_pattern: 'probe-ok',
      },
      { cwd: tmp, timeoutMs: 5_000, maxOutputBytes: 4096 },
    )
    expect(probeResult.exitCode).toBe(0)
    expect(probeResult.stdout).toContain('probe-ok')
    await booted.pluginHost.enable(TOOL_CODE_EXEC_PLUGIN_ID)

    await booted.pluginHost.disable(TOOL_BROWSER_PLUGIN_ID)
    expect(mainToolNames()).not.toContain('browser_open')
    expect(mainToolNames().has('browser_list_sessions')).toBe(false)
    expect(spriteToolNames()).not.toContain('browser_open')

    // Re-enabling builtin:tool-browser restores browser_* across main & sprite scopes.
    await booted.pluginHost.enable(TOOL_BROWSER_PLUGIN_ID)
    expect(mainToolNames()).toContain('browser_open')
    expect(spriteToolNames()).toContain('browser_open')

    // Web search config bridges through SDK v2 host.updateConfig: live update updates
    // search_web runtimeState immediately while keeping its JSON schema byte-static,
    // and queues updates while disabled.
    const initialSchemaJson = JSON.stringify(
      booted.runtime.tools.definitions().find((d) => d.name === 'search_web'),
    )
    await booted.pluginHost.updateConfig(TOOL_WEB_SEARCH_PLUGIN_ID, {
      strategy: 'auto',
      tavilyApiKey: 'tvly-live-1',
    })
    const activeSchema = booted.runtime.tools.definitions().find((d) => d.name === 'search_web')
    expect(JSON.stringify(activeSchema)).toBe(initialSchemaJson)
    expect(
      (activeSchema?.parameters as { properties?: { provider?: Record<string, unknown> } })
        ?.properties?.provider,
    ).not.toHaveProperty('enum')
    const activeState = booted.runtime.tools.get('search_web')?.runtimeState?.() ?? ''
    expect(activeState).toContain('tavily')
    expect(activeState).not.toContain('bocha')

    await booted.pluginHost.disable(TOOL_WEB_SEARCH_PLUGIN_ID)
    expect(mainToolNames()).not.toContain('search_web')
    expect(mainToolNames()).not.toContain('fetch_url')
    expect(spriteToolNames()).not.toContain('search_web')

    // Updating web_search config while disabled persists desiredConfig (pending_enable)
    // and takes effect as soon as the plugin is re-enabled.
    await booted.pluginHost.updateConfig(TOOL_WEB_SEARCH_PLUGIN_ID, {
      strategy: 'auto',
      bochaApiKey: 'bocha-live-2',
    })
    await booted.pluginHost.enable(TOOL_WEB_SEARCH_PLUGIN_ID)
    expect(mainToolNames()).toContain('search_web')
    expect(spriteToolNames()).toContain('search_web')
    const restoredSchema = booted.runtime.tools.definitions().find((d) => d.name === 'search_web')
    expect(JSON.stringify(restoredSchema)).toBe(initialSchemaJson)
    const restoredState = booted.runtime.tools.get('search_web')?.runtimeState?.() ?? ''
    expect(restoredState).toContain('bocha')
    expect(restoredState).not.toContain('tavily')
  })

  it('tears down builtin:tool-browser in LIFO order inside CoworkerPluginHost (tools unregistered before store stop)', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-browser-host-lifo-'))
    cleanups.push(() =>
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    )

    const events: string[] = []
    const page: BrowserPage = {
      url: 'https://lifo.example',
      goto: async () => undefined,
      title: async () => 'LIFO',
      screenshot: async () => Buffer.alloc(0),
      locator: () => {
        throw new Error('unused')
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
            await new Promise((resolve) => setTimeout(resolve, 20))
            events.push(`browser.close(hasTool=${mainRegistry.has('browser_open')})`)
          },
        }
      },
      async stop() {
        events.push(`driver.stop(hasTool=${mainRegistry.has('browser_open')})`)
      },
    }

    const toolScopes = new ToolScopeRegistry()
    const mainRegistry = new ToolRegistry()
    const mainScope = toolScopes.openScope(
      { kind: 'main', scopeId: 'main', workspaceRoot: tmp },
      mainRegistry,
    )
    const bubbleRegistry = mainRegistry.scoped()
    const bubbleScope = toolScopes.openScope(
      { kind: 'bubble', scopeId: 'bbl_lifo', workspaceRoot: tmp },
      bubbleRegistry,
    )

    const host = new CoworkerPluginHost({})
    cleanups.push(() => host.shutdown())
    host.register(createCoreProvider({ toolRegistry: mainRegistry, toolScopes }))
    host.register(createToolBrowserPlugin({ driver, dataDir: tmp }))
    await host.start()

    expect(
      (await mainRegistry.invoke('m1', 'browser_open', { url: 'https://lifo.example' })).is_error,
    ).toBe(false)
    expect(
      (
        await bubbleRegistry.invoke(
          'b1',
          'browser_open',
          { url: 'https://lifo.example' },
          { owner: 'bbl_lifo' },
        )
      ).is_error,
    ).toBe(false)

    await host.disable(TOOL_BROWSER_PLUGIN_ID)
    expect(mainRegistry.has('browser_open')).toBe(false)
    expect(bubbleRegistry.has('browser_open')).toBe(false)
    // Both scope sessions closed AFTER browser_* tools were unregistered, and BEFORE driver.stop().
    expect(events).toEqual([
      'browser.close(hasTool=false)',
      'browser.close(hasTool=false)',
      'driver.stop(hasTool=false)',
    ])

    await bubbleScope.dispose()
    await mainScope.dispose()
  })

  it('closes in-flight browser launches and rejects closed-bubble or unloaded-plugin stale tool references', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-browser-inflight-'))
    cleanups.push(() =>
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    )

    let releaseLaunch!: () => void
    let browserClosed = 0
    const page: BrowserPage = {
      url: 'https://slow.example',
      goto: async () => undefined,
      title: async () => 'Slow',
      screenshot: async () => Buffer.alloc(0),
      locator: () => {
        throw new Error('unused')
      },
      evaluate: (async () => undefined) as unknown as BrowserPage['evaluate'],
      innerText: async () => '',
      content: async () => '',
    }
    const driver: BrowserDriver = {
      async launch() {
        await new Promise<void>((resolve) => {
          releaseLaunch = resolve
        })
        return {
          async newContext() {
            return { pages: [page], newPage: async () => page, close: async () => undefined }
          },
          async close() {
            browserClosed += 1
          },
        }
      },
    }

    const toolScopes = new ToolScopeRegistry()
    const mainRegistry = new ToolRegistry()
    const mainScope = toolScopes.openScope(
      { kind: 'main', scopeId: 'main', workspaceRoot: tmp },
      mainRegistry,
    )
    const bubbleRegistry = mainRegistry.scoped()
    const bubbleScope = toolScopes.openScope(
      { kind: 'bubble', scopeId: 'bbl_slow', workspaceRoot: tmp },
      bubbleRegistry,
    )

    const host = new CoworkerPluginHost({})
    cleanups.push(() => host.shutdown())
    host.register(createCoreProvider({ toolRegistry: mainRegistry, toolScopes }))
    host.register(createToolBrowserPlugin({ driver, dataDir: tmp }))
    await host.start()

    const capturedOpen = mainRegistry.get('browser_open')!
    expect(capturedOpen).toBeDefined()

    // Start an in-flight browser_open from the bubble, close the bubble before
    // driver.launch resolves, and verify the launched Chromium closes without leaking.
    const inflight = bubbleRegistry.invoke(
      'b1',
      'browser_open',
      { url: 'https://slow.example' },
      { owner: 'bbl_slow' },
    )
    await vi.waitFor(() => expect(typeof releaseLaunch).toBe('function'))
    await bubbleScope.dispose()
    releaseLaunch()
    const inflightResult = await inflight
    expect(inflightResult.is_error).toBe(true)
    expect(browserClosed).toBe(1)

    // Calling browser_open on a closed bubble owner fails fast.
    const afterBubbleClose = await bubbleRegistry.invoke(
      'b2',
      'browser_open',
      { url: 'https://slow.example' },
      { owner: 'bbl_slow' },
    )
    expect(afterBubbleClose.is_error).toBe(true)
    expect(afterBubbleClose.content).toMatch(/was closed/i)

    // Disabling the plugin must reject stale captured Tool references even while main scope stays open!
    await host.disable(TOOL_BROWSER_PLUGIN_ID)
    await expect(capturedOpen.execute({ url: 'https://stale.example' }, {})).rejects.toThrow(
      /owning plugin was unloaded/i,
    )

    await mainScope.dispose()
  })

  it('resolves browser screenshot storage from NODE_HOST_ENV_SERVICE when no explicit dataDir option is passed', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-browser-hostenv-'))
    cleanups.push(() =>
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    )

    let capturedScreenshotPath: string | undefined
    const page: BrowserPage = {
      url: 'https://hostenv.example',
      goto: async () => undefined,
      title: async () => 'HostEnv',
      screenshot: async (opts) => {
        capturedScreenshotPath = opts?.path
        return Buffer.from('fake-png-bytes')
      },
      locator: () => {
        throw new Error('unused')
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
            return undefined
          },
        }
      },
    }

    const toolScopes = new ToolScopeRegistry()
    const mainRegistry = new ToolRegistry()
    const mainScope = toolScopes.openScope(
      { kind: 'main', scopeId: 'main', workspaceRoot: tmp },
      mainRegistry,
    )
    cleanups.push(() => mainScope.dispose())

    const host = new CoworkerPluginHost()
    cleanups.push(() => host.shutdown())
    host.register(createCoreProvider({ toolRegistry: mainRegistry, toolScopes }))
    host.register(
      createServerProvider({
        dispatchers: new ServerPluginDispatchers(),
        dataDir: tmp,
        workspaceRoot: tmp,
        serverInfo: {
          identityName: () => 'HostEnvTest',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
        },
      }),
    )
    host.register(createToolBrowserPlugin({ driver }))
    await host.start()

    const opened = await mainRegistry.invoke('o1', 'browser_open', {
      url: 'https://hostenv.example',
    })
    expect(opened.is_error).toBe(false)
    const sessionId = /session_id=([0-9a-f]+)/.exec(opened.content)?.[1]
    expect(sessionId).toBeTruthy()

    const shot = await mainRegistry.invoke('s1', 'browser_screenshot', {
      session_id: sessionId!,
    })
    expect(shot.is_error).toBe(false)
    const expectedDir = path.join(tmp, 'plugins', 'builtin_tool-browser', 'browser_screenshots')
    const expectedFile = path.resolve(expectedDir, `${sessionId}_1.png`)
    expect(existsSync(expectedDir)).toBe(true)
    expect(capturedScreenshotPath).toBe(expectedFile)
    expect(shot.content).toContain(expectedFile)
  })
})
