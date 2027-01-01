import { createRequire } from 'node:module'
import { I18N_SERVICE } from '@coworker/i18n'
import { TOOL_SERVICE, type ScopedToolFactory, type ToolScopeContext } from '@coworker/core'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
} from '@coworker/server-contracts'
import { TOOL_WEB_SEARCH_I18N_NAMESPACE, WEB_SEARCH_RUNTIME_LOCALES } from './i18n.js'
import type { WebSearchProviderConfig } from './config.js'
import { configuredProviders, createWebTools } from './webTools.js'

export const TOOL_WEB_SEARCH_PLUGIN_ID = 'builtin:tool-web-search'

const require = createRequire(import.meta.url)

function webSearchPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

const WEB_SEARCH_SECRET_PATHS = [
  'bochaApiKey',
  'zhipuApiKey',
  'zhipuPrimeApiKey',
  'deepseekApiKey',
  'qianfanApiKey',
  'linkaiApiKey',
  'anysearchApiKey',
  'serplyApiKey',
  'tavilyApiKey',
  'keenableApiKey',
  'llmZhipuApiKey',
  'llmDeepseekApiKey',
] as const

const webSearchPluginConfigSchema: PluginConfigSchema<WebSearchProviderConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: {} }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'web_search plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    if (
      rec['strategy'] !== undefined &&
      rec['strategy'] !== 'auto' &&
      rec['strategy'] !== 'fixed'
    ) {
      return { ok: false, reason: 'strategy must be "auto" or "fixed"' }
    }
    if (
      rec['timeoutSeconds'] !== undefined &&
      (typeof rec['timeoutSeconds'] !== 'number' ||
        !Number.isFinite(rec['timeoutSeconds']) ||
        rec['timeoutSeconds'] <= 0)
    ) {
      return { ok: false, reason: 'timeoutSeconds must be a positive finite number' }
    }
    for (const listKey of ['providerOrder', 'disabledProviders'] as const) {
      const value = rec[listKey]
      if (
        value !== undefined &&
        (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
      ) {
        return { ok: false, reason: `${listKey} must be an array of strings` }
      }
    }
    return { ok: true, value: { ...rec } as WebSearchProviderConfig }
  },
}

export interface ToolWebSearchPluginOptions {
  /**
   * Optional live reader of the effective `web_search` configuration section.
   * When omitted, the plugin reads its SDK v2 configuration via `ctx.config.get()`
   * and tracks live updates through `ctx.config.onUpdate()` without re-registering tools.
   */
  readonly getSearchConfig?: () => WebSearchProviderConfig
  /** Fetch implementation used by the tools; defaults to `globalThis.fetch`. */
  readonly fetchImpl?: typeof fetch
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
}

/**
 * The scoped factory the plugin registers, with the live configuration
 * reader and fetch implementation baked in. Exported so tests and embedders
 * can attach the very same bundle builder through their own registry.
 */
export function createWebSearchScopeFactory(
  options: ToolWebSearchPluginOptions = {},
): ScopedToolFactory {
  return (scope) => createScopeBundle(scope, options)
}

/**
 * Builds one scope's web tools. A bubble has no inbox of its own and keeps
 * the parent line's `search_web` / `fetch_url` (a slow call simply blocks
 * there), so no per-bubble bundle is attached and the scope binding stays
 * free of resources.
 */
function createScopeBundle(
  scope: ToolScopeContext,
  options: ToolWebSearchPluginOptions,
): { tools: ReturnType<typeof createWebTools>; dispose: () => void } | undefined {
  if (scope.kind === 'bubble') return undefined
  const scopeAbort = new AbortController()
  return {
    tools: createWebTools(options.getSearchConfig ?? {}, options.fetchImpl ?? globalThis.fetch, {
      inbox: scope.inbox ?? null,
      signal: scopeAbort.signal,
    }),
    dispose: () => {
      scopeAbort.abort()
    },
  }
}

/**
 * Built-in web-search tool plugin (`builtin:tool-web-search`). Registers a
 * scoped factory so the main line and every sprite carry live-configured
 * `search_web` / `fetch_url` tools; disabling the plugin removes them from
 * all domains.
 */
export function createToolWebSearchPlugin(
  options: ToolWebSearchPluginOptions = {},
): CoworkerPlugin<WebSearchProviderConfig> {
  return {
    manifest: {
      id: TOOL_WEB_SEARCH_PLUGIN_ID,
      version: options.version ?? webSearchPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Web Search Tools',
      description: 'search_web / fetch_url backed by the configured web_search providers',
      category: 'tools',
      localizedDisplayName: { 'zh-CN': '联网搜索工具', en: 'Web Search Tools' },
      localizedDescription: {
        'zh-CN':
          '托管 search_web 与 fetch_url 两个网页搜索/抓取工具，提供多搜索引擎后端策略与独立设置面板。',
        en: 'search_web / fetch_url backed by the configured web_search providers.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/tool-web-search/README.md',
      requires: [TOOL_SERVICE.id],
      secretConfigPaths: [...WEB_SEARCH_SECRET_PATHS],
      defaultEnabled: true,
      optionalRequires: [I18N_SERVICE.id],
    },
    configSchema: webSearchPluginConfigSchema,
    apply(ctx) {
      ctx.i18n?.register(TOOL_WEB_SEARCH_I18N_NAMESPACE, WEB_SEARCH_RUNTIME_LOCALES)
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory) {
        throw new Error('Tool service has no scoped factory support; pass a ToolScopeRegistry')
      }
      let liveConfig: WebSearchProviderConfig = ctx.config.get()
      ctx.config.onUpdate((next) => {
        liveConfig = next
      })
      const getSearchConfig = options.getSearchConfig ?? (() => liveConfig)
      tools.registerScopedFactory(
        createWebSearchScopeFactory({
          ...options,
          getSearchConfig,
        }),
      )
      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/tool-web-search/src/web/index.tsx',
      })
      ctx.extensionPoints.contribute(
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
        {
          id: TOOL_WEB_SEARCH_PLUGIN_ID,
          category: 'web-search',
          resolve: () => {
            const config = getSearchConfig()
            return {
              done: true,
              strategy: config.strategy ?? 'auto',
              provider: config.provider ?? 'ddgs',
              ready_providers: configuredProviders(config),
            }
          },
        },
        { key: TOOL_WEB_SEARCH_PLUGIN_ID, priority: 0 },
      )
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          clientBundle,
        },
        { key: 'settings' },
      )
    },
  }
}
