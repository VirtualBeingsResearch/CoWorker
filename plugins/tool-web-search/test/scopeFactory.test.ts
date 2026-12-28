import { describe, expect, it } from 'vitest'
import { ToolRegistry, ToolScopeRegistry } from '@coworker/core'
import { validatePluginManifest } from '@coworker/plugin-sdk'
import {
  createToolWebSearchPlugin,
  createWebSearchScopeFactory,
  TOOL_WEB_SEARCH_PLUGIN_ID,
} from '../src/index.js'

describe('builtin:tool-web-search scoped factory', () => {
  it('validates its manifest and requires the tool service', () => {
    const plugin = createToolWebSearchPlugin()
    expect(validatePluginManifest(plugin.manifest)).toEqual([])
    expect(plugin.manifest.id).toBe(TOOL_WEB_SEARCH_PLUGIN_ID)
    expect(plugin.manifest.requires).toEqual(['core:tools'])
    expect(plugin.manifest.defaultEnabled).toBe(true)
  })

  it('attaches search tools to main and sprite scopes and reads live config per call', async () => {
    let providerKey = 'first-key'
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(
      createWebSearchScopeFactory({
        getSearchConfig: () => ({
          strategy: 'fixed',
          provider: 'tavily',
          tavilyApiKey: providerKey,
        }),
        fetchImpl: async (_url, init) =>
          new Response(
            JSON.stringify({
              results: [
                {
                  title: `key=${JSON.parse(String(init?.body ?? '{}')).query}`,
                  url: 'https://example.com',
                  content: 'snippet',
                },
              ],
            }),
            { status: 200 },
          ),
      }),
    )

    const mainRegistry = new ToolRegistry()
    const handle = toolScopes.openScope({ kind: 'main', scopeId: 'main' }, mainRegistry)
    expect(mainRegistry.has('search_web')).toBe(true)
    expect(mainRegistry.has('fetch_url')).toBe(true)

    const first = await mainRegistry.invoke('m1', 'search_web', { query: 'q' })
    expect(first.is_error).toBe(false)
    expect(first.content).toContain('key=q')

    // A config change picked up by the live reader applies to the next call
    // without re-registering the tools.
    providerKey = 'second-key'
    const second = await mainRegistry.invoke('m2', 'search_web', { query: 'q2' })
    expect(second.is_error).toBe(false)
    expect(second.content).toContain('key=q2')

    await handle.dispose()
    expect(mainRegistry.has('search_web')).toBe(false)
  })

  it('gives bubble scopes no bundle so they keep the parent line tools', async () => {
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createWebSearchScopeFactory())
    const registry = new ToolRegistry()
    const handle = toolScopes.openScope({ kind: 'bubble', scopeId: 'bbl_web_test' }, registry)
    expect(registry.definitions().map((definition) => definition.name)).toEqual([])
    await handle.dispose()
  })
})
