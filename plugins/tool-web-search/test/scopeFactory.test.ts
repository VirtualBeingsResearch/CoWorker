import { describe, expect, it } from 'vitest'
import {
  TOOL_SERVICE,
  ToolRegistry,
  ToolScopeRegistry,
  type ScopedToolFactory,
} from '@coworker/core'
import { validatePluginManifest, type PluginHostContext } from '@coworker/plugin-sdk'
import { WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import {
  createToolWebSearchPlugin,
  createWebSearchScopeFactory,
  TOOL_WEB_SEARCH_PLUGIN_ID,
  type WebSearchProviderConfig,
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

  it('validates configSchema and consumes live ctx.config updates in-place', async () => {
    const plugin = createToolWebSearchPlugin({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { api_key?: string; query?: string }
        return new Response(
          JSON.stringify({
            results: [
              {
                title: `apiKey=${body.api_key ?? ''}:q=${body.query ?? ''}`,
                url: 'https://example.com',
                content: 'ok',
              },
            ],
          }),
          { status: 200 },
        )
      },
    })

    expect(plugin.configSchema).toBeDefined()
    expect(await plugin.configSchema!.validate(undefined)).toEqual({ ok: true, value: {} })
    expect(
      await plugin.configSchema!.validate({ strategy: 'fixed', timeoutSeconds: 15 }),
    ).toMatchObject({ ok: true })
    expect(await plugin.configSchema!.validate('not-an-object')).toMatchObject({ ok: false })
    expect(await plugin.configSchema!.validate({ strategy: 'bogus' })).toMatchObject({ ok: false })
    expect(await plugin.configSchema!.validate({ timeoutSeconds: -5 })).toMatchObject({ ok: false })

    const toolScopes = new ToolScopeRegistry()
    const mainRegistry = new ToolRegistry()
    const handle = toolScopes.openScope({ kind: 'main', scopeId: 'main' }, mainRegistry)

    let currentConfig: WebSearchProviderConfig = {
      strategy: 'fixed',
      provider: 'tavily',
      tavilyApiKey: 'key-v1',
    }
    let onUpdateHandler: ((next: WebSearchProviderConfig) => void) | undefined
    const uiContributions: unknown[] = []
    const fakeCtx = {
      config: {
        get: () => currentConfig,
        onUpdate: (fn: (next: WebSearchProviderConfig) => void) => {
          onUpdateHandler = fn
          return () => undefined
        },
      },
      services: {
        require(token: unknown) {
          expect(token).toBe(TOOL_SERVICE)
          return {
            register: () => () => undefined,
            registerScopedFactory: (factory: ScopedToolFactory) =>
              toolScopes.registerFactory(factory),
          }
        },
      },
      extensionPoints: {
        contribute(token: unknown, item: unknown) {
          if (token === WEB_UI_EXTENSION_POINT) uiContributions.push(item)
          return () => undefined
        },
      },
    } as unknown as PluginHostContext

    await plugin.apply(fakeCtx)
    expect(uiContributions).toHaveLength(1)
    expect(uiContributions[0]).toMatchObject({
      id: 'settings',
      surface: 'admin',
      clientBundle: {
        webApiVersion: 1,
        devEntry: 'plugins/tool-web-search/src/web/index.tsx',
      },
    })
    const first = await mainRegistry.invoke('w1', 'search_web', { query: 'alpha' })
    expect(first.is_error).toBe(false)
    expect(first.content).toContain('apiKey=key-v1:q=alpha')

    currentConfig = { strategy: 'fixed', provider: 'tavily', tavilyApiKey: 'key-v2' }
    onUpdateHandler?.(currentConfig)
    const second = await mainRegistry.invoke('w2', 'search_web', { query: 'beta' })
    expect(second.is_error).toBe(false)
    expect(second.content).toContain('apiKey=key-v2:q=beta')

    await handle.dispose()
  })
})
