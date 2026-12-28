import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createToolBrowserPlugin,
  TOOL_BROWSER_PLUGIN_ID,
  type BrowserDriver,
  type BrowserPage,
} from '@coworker/plugin-tool-browser'
import { TOOL_CODE_EXEC_PLUGIN_ID } from '@coworker/plugin-tool-code-exec'
import { TOOL_WEB_SEARCH_PLUGIN_ID } from '@coworker/plugin-tool-web-search'
import { createCoreProvider, loadConfig, ToolRegistry, ToolScopeRegistry } from '@coworker/core'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import { createRuntimeFromConfig } from '../src/cli.js'

const ADMIN_TOKEN = 'tool-plugin-test-token'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

describe('builtin tool plugins (browser / code-exec / web-search)', () => {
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

    // All three tool plugins start active (defaultEnabled, not critical, so a
    // user may disable them from the plugins console).
    for (const id of [
      TOOL_BROWSER_PLUGIN_ID,
      TOOL_CODE_EXEC_PLUGIN_ID,
      TOOL_WEB_SEARCH_PLUGIN_ID,
    ]) {
      const status = booted.pluginHost.getStatus(id)
      expect(status?.state, id).toBe('active')
      expect(status?.critical, id).toBe(false)
    }

    // Create a live sprite so we can verify multi-domain (main + sprite) sync.
    const sprite = booted.spriteManager.create({
      name: 'Tool Scope Sprite',
      role: 'Verifies live tool plugin propagation across domains',
      workspacePath: path.join(tmp, 'sprite-ws'),
    })

    const mainToolNames = () =>
      new Set(booted.runtime.tools.definitions().map((definition) => definition.name))
    const spriteToolNames = () =>
      new Set(sprite.runtime.tools.definitions().map((definition) => definition.name))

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

    await booted.pluginHost.disable(TOOL_BROWSER_PLUGIN_ID)
    expect(mainToolNames()).not.toContain('browser_open')
    expect(mainToolNames().has('browser_list_sessions')).toBe(false)
    expect(spriteToolNames()).not.toContain('browser_open')

    // Web search config bridges through SDK v2 host.updateConfig: live update updates
    // search_web provider choices immediately while active, and queues while disabled.
    await booted.updateWebSearchConfig({
      strategy: 'auto',
      tavilyApiKey: 'tvly-live-1',
    })
    const activeSchema = booted.runtime.tools.definitions().find((d) => d.name === 'search_web')
      ?.parameters as {
      properties?: { provider?: { enum?: string[] } }
    }
    expect(activeSchema?.properties?.provider?.enum).toContain('tavily')
    expect(activeSchema?.properties?.provider?.enum).not.toContain('bocha')

    await booted.pluginHost.disable(TOOL_WEB_SEARCH_PLUGIN_ID)
    expect(mainToolNames()).not.toContain('search_web')
    expect(mainToolNames()).not.toContain('fetch_url')
    expect(spriteToolNames()).not.toContain('search_web')

    // Updating web_search config while disabled persists desiredConfig (pending_enable)
    // and takes effect as soon as the plugin is re-enabled.
    await booted.updateWebSearchConfig({
      strategy: 'auto',
      bochaApiKey: 'bocha-live-2',
    })
    await booted.pluginHost.enable(TOOL_WEB_SEARCH_PLUGIN_ID)
    expect(mainToolNames()).toContain('search_web')
    expect(spriteToolNames()).toContain('search_web')
    const restoredSchema = booted.runtime.tools.definitions().find((d) => d.name === 'search_web')
      ?.parameters as {
      properties?: { provider?: { enum?: string[] } }
    }
    expect(restoredSchema?.properties?.provider?.enum).toContain('bocha')
    expect(restoredSchema?.properties?.provider?.enum).not.toContain('tavily')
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

    const host = new CoworkerPluginHost({ dataDir: tmp, workspaceRoot: tmp })
    cleanups.push(() => host.shutdown())
    host.register(createCoreProvider({ toolRegistry: mainRegistry, toolScopes }))
    host.register(createToolBrowserPlugin({ driver }))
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
})
