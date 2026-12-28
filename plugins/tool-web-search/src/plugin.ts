import {
  TOOL_SERVICE,
  coworkerVersion,
  type ScopedToolFactory,
  type ToolScopeContext,
} from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { createWebTools, type WebSearchProviderConfig } from './webTools.js'

export const TOOL_WEB_SEARCH_PLUGIN_ID = 'builtin:tool-web-search'

export interface ToolWebSearchPluginOptions {
  /**
   * Live reader of the effective `web_search` configuration section. Read on
   * every call, so an admin patch applies without re-registering the tools.
   */
  readonly getSearchConfig?: () => WebSearchProviderConfig
  /** Fetch implementation used by the tools; defaults to `globalThis.fetch`. */
  readonly fetchImpl?: typeof fetch
  /** Overrides the manifest version; defaults to the workspace version. */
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
): { tools: ReturnType<typeof createWebTools> } | undefined {
  if (scope.kind === 'bubble') return undefined
  return {
    tools: createWebTools(options.getSearchConfig ?? {}, options.fetchImpl ?? globalThis.fetch, {
      inbox: scope.inbox ?? null,
    }),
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
): CoworkerPlugin {
  return {
    manifest: {
      id: TOOL_WEB_SEARCH_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'Web Search Tools',
      description: 'search_web / fetch_url backed by the configured web_search providers',
      requires: [TOOL_SERVICE.id],
      defaultEnabled: true,
    },
    apply(ctx) {
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory) {
        throw new Error('Tool service has no scoped factory support; pass a ToolScopeRegistry')
      }
      tools.registerScopedFactory(createWebSearchScopeFactory(options))
    },
  }
}
