import { createRequire } from 'node:module'
import path from 'node:path'
import {
  TOOL_SERVICE,
  type ScopedToolBundle,
  type ScopedToolFactory,
  type ToolScopeContext,
} from '@coworker/core'
import { I18N_SERVICE } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  NODE_HOST_ENV_SERVICE,
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  WEB_UI_EXTENSION_POINT,
} from '@coworker/server-contracts'
import { BrowserSessionStore, createBrowserTools, type BrowserDriver } from './browserTools.js'
import { TOOL_BROWSER_I18N_NAMESPACE, TOOL_BROWSER_RUNTIME_LOCALES } from './i18n.js'

export const TOOL_BROWSER_PLUGIN_ID = 'builtin:tool-browser'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

function toolBrowserPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

const toolBrowserConfigSchema: PluginConfigSchema<Record<string, unknown>> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) return { ok: true, value: {} }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'tool-browser plugin configuration must be an object' }
    }
    const unknown = Object.keys(raw as Record<string, unknown>)
    if (unknown.length > 0) {
      return {
        ok: false,
        reason: `Unknown tool-browser plugin configuration field "${unknown[0]}"`,
      }
    }
    return { ok: true, value: {} }
  },
}

export interface ToolBrowserPluginOptions {
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
  /** Optional driver override (primarily for tests); defaults to lazy Playwright loading. */
  readonly driver?: BrowserDriver
  /**
   * Explicit root data directory override for the screenshot store (tests and
   * embedders); defaults to `<NODE_HOST_ENV_SERVICE.pluginDataDir>/browser_screenshots`
   * and falls back to `<cwd>/browser_screenshots` without a host environment.
   */
  readonly dataDir?: string
}

/**
 * Builds one scope's browser bundle. Main-line and sprite scopes get the
 * `browser_*` tools bound to their owner; a bubble keeps the inherited tools
 * (its calls already name themselves via `ToolContext.owner`), so its binding
 * only guarantees the sessions it opened die with it. The shared session
 * store is owned by this plugin: unloading it closes every session exactly
 * once, whichever side — business scope or plugin lifecycle — goes first.
 */
function createScopeBundle(
  store: BrowserSessionStore,
  scope: ToolScopeContext,
  closedBubbleOwners: Set<string>,
): ScopedToolBundle {
  if (scope.kind === 'bubble') {
    closedBubbleOwners.delete(scope.scopeId)
    return {
      tools: [],
      dispose: async () => {
        closedBubbleOwners.add(scope.scopeId)
        await store.closeByOwner(scope.scopeId)
      },
    }
  }
  const owner = scope.kind === 'sprite' ? scope.scopeId : undefined
  return {
    tools: createBrowserTools(store, {
      imageMaxDimension: scope.imageMaxDimension,
      ...(owner ? { defaultOwner: owner } : {}),
      assertOwnerLive: (callerOwner) => {
        if (closedBubbleOwners.has(callerOwner)) {
          throw new Error(`Browser tool is no longer available: scope "${callerOwner}" was closed`)
        }
      },
    }),
    dispose: async () => {
      await store.closeByOwner(owner ?? 'main')
    },
  }
}

/**
 * Creates the browser scope factory together with the plugin-level teardown
 * that stops the shared session store. Tests and embedders may pass their own
 * store (for example one bound to a fake driver) or just store options.
 */
export function createBrowserScopeFactory(
  storeOrOptions: BrowserSessionStore | ConstructorParameters<typeof BrowserSessionStore>[0] = {},
): { factory: ScopedToolFactory; dispose: () => Promise<void>; store: BrowserSessionStore } {
  const store =
    storeOrOptions instanceof BrowserSessionStore
      ? storeOrOptions
      : new BrowserSessionStore(storeOrOptions)
  const closedBubbleOwners = new Set<string>()
  return {
    factory: (scope) => createScopeBundle(store, scope, closedBubbleOwners),
    dispose: async () => {
      closedBubbleOwners.clear()
      await store.stop()
    },
    store,
  }
}

/**
 * Built-in browser automation tool plugin (`builtin:tool-browser`). Lazily
 * initializes Playwright (or a test driver) from the plugin's own dependency
 * set; disabling the plugin removes the `browser_*` tools from every domain
 * and closes all sessions.
 */
export function createToolBrowserPlugin(options: ToolBrowserPluginOptions = {}): CoworkerPlugin {
  return {
    manifest: {
      id: TOOL_BROWSER_PLUGIN_ID,
      version: options.version ?? toolBrowserPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Browser Automation Tools',
      description: 'browser_* tools sharing one Chromium session store owned by this plugin',
      category: 'tools',
      localizedDisplayName: { 'zh-CN': '浏览器自动化工具', en: 'Browser Automation Tools' },
      localizedDescription: {
        'zh-CN': '托管跨作用域共享的 Chromium 会话存储，为各作用域提供 browser_* 网页自动化工具。',
        en: 'browser_* tools sharing one Chromium session store owned by this plugin.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/tool-browser/README.md',
      requires: [TOOL_SERVICE.id],
      optionalRequires: [NODE_HOST_ENV_SERVICE.id, I18N_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema: toolBrowserConfigSchema,
    apply(ctx) {
      ctx.i18n?.register(TOOL_BROWSER_I18N_NAMESPACE, TOOL_BROWSER_RUNTIME_LOCALES)
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory) {
        throw new Error('Tool service has no scoped factory support; pass a ToolScopeRegistry')
      }
      const hostEnv = ctx.services.optional(NODE_HOST_ENV_SERVICE)
      const screenshotsRoot = options.dataDir
        ? options.dataDir
        : hostEnv
          ? hostEnv.pluginDataDir || hostEnv.dataDir
          : process.cwd()
      const { factory, dispose, store } = createBrowserScopeFactory({
        screenshotsDir: path.join(screenshotsRoot, 'browser_screenshots'),
        ...(options.driver ? { driver: options.driver } : {}),
      })
      // Host cleanups run strictly LIFO: register store teardown BEFORE the
      // scoped factory so disabling/shutting down unregisters all `browser_*`
      // tools and awaits per-scope session closes before stopping the store.
      ctx.effect(() => dispose, 'browser:session-store')
      tools.registerScopedFactory(factory)
      ctx.extensionPoints.contribute(
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
        {
          id: TOOL_BROWSER_PLUGIN_ID,
          category: 'browser',
          resolve: () => ({ done: true, ...store.diagnostics() }),
        },
        { key: TOOL_BROWSER_PLUGIN_ID, priority: 0 },
      )
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          declarativeConfig: {
            binding: { mode: 'plugin_config', pluginId: TOOL_BROWSER_PLUGIN_ID },
            settingsGroup: 'tools',
            navId: 'tool-browser',
            titleKey: 'title',
            descriptionKey: 'description',
            order: 10,
            cards: [
              {
                id: 'runtime',
                titleKey: 'card.runtime.title',
                descriptionKey: 'card.runtime.description',
                fields: [],
              },
            ],
          },
          locales: UI_LOCALES,
        },
        { key: 'settings' },
      )
    },
  }
}
