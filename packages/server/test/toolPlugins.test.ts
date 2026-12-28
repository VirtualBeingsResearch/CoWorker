import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TOOL_BROWSER_PLUGIN_ID } from '@coworker/plugin-tool-browser'
import { TOOL_CODE_EXEC_PLUGIN_ID } from '@coworker/plugin-tool-code-exec'
import { TOOL_WEB_SEARCH_PLUGIN_ID } from '@coworker/plugin-tool-web-search'
import { loadConfig } from '@coworker/core'
import { createRuntimeFromConfig } from '../src/cli.js'

const ADMIN_TOKEN = 'tool-plugin-test-token'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

describe('builtin tool plugins (browser / code-exec / web-search)', () => {
  it('boots as active business plugins and tears their tools down on disable', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-tool-plugins-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))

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

    const toolNames = () =>
      new Set(booted.runtime.tools.definitions().map((definition) => definition.name))
    expect(toolNames()).toContain('execute_code')
    expect(toolNames()).toContain('search_web')
    expect(toolNames()).toContain('browser_open')

    // Disabling a tool plugin removes its tools from the live main registry…
    await booted.pluginHost.disable(TOOL_CODE_EXEC_PLUGIN_ID)
    expect(booted.pluginHost.getStatus(TOOL_CODE_EXEC_PLUGIN_ID)?.state).toBe('disabled')
    expect(toolNames()).not.toContain('execute_code')
    expect(toolNames()).toContain('search_web')

    // …and re-enabling attaches them again through the same scope.
    await booted.pluginHost.enable(TOOL_CODE_EXEC_PLUGIN_ID)
    expect(toolNames()).toContain('execute_code')

    await booted.pluginHost.disable(TOOL_BROWSER_PLUGIN_ID)
    expect(toolNames()).not.toContain('browser_open')
    expect(toolNames().has('browser_list_sessions')).toBe(false)

    await booted.pluginHost.disable(TOOL_WEB_SEARCH_PLUGIN_ID)
    expect(toolNames()).not.toContain('search_web')
    expect(toolNames()).not.toContain('fetch_url')
  })
})
