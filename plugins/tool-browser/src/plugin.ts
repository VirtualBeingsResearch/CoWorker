import { createRequire } from 'node:module'
import path from 'node:path'
import {
  TOOL_SERVICE,
  type ScopedToolBundle,
  type ScopedToolFactory,
  type ToolScopeContext,
} from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { NODE_HOST_ENV_SERVICE, WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import { BrowserSessionStore, createBrowserTools, type BrowserDriver } from './browserTools.js'

export const TOOL_BROWSER_PLUGIN_ID = 'builtin:tool-browser'

const require = createRequire(import.meta.url)

function toolBrowserPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

export interface ToolBrowserPluginOptions {
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
  /** Optional driver override (primarily for tests); defaults to lazy Playwright loading. */
  readonly driver?: BrowserDriver
  /**
   * Root data directory for the shared screenshot store; defaults to
   * `<NODE_HOST_ENV_SERVICE.dataDir>/browser_screenshots` and falls back to
   * `<cwd>/browser_screenshots` in hosts that provide no host environment.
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
): { factory: ScopedToolFactory; dispose: () => Promise<void> } {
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
      optionalRequires: [NODE_HOST_ENV_SERVICE.id],
      defaultEnabled: true,
    },
    apply(ctx) {
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory) {
        throw new Error('Tool service has no scoped factory support; pass a ToolScopeRegistry')
      }
      const hostEnv = ctx.services.optional(NODE_HOST_ENV_SERVICE)
      const dataDir = options.dataDir ?? hostEnv?.dataDir ?? process.cwd()
      const { factory, dispose } = createBrowserScopeFactory({
        screenshotsDir: path.join(dataDir, 'browser_screenshots'),
        ...(options.driver ? { driver: options.driver } : {}),
      })
      // Host cleanups run strictly LIFO: register store teardown BEFORE the
      // scoped factory so disabling/shutting down unregisters all `browser_*`
      // tools and awaits per-scope session closes before stopping the store.
      ctx.effect(() => dispose, 'browser:session-store')
      tools.registerScopedFactory(factory)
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
          locales: {
            'zh-CN': {
              title: '浏览器工具',
              description: '共享单个 Chromium 会话池，为各作用域提供网页自动化能力。',
              'card.runtime.title': '运行状态',
              'card.runtime.description':
                '浏览器工具按需惰性启动 Playwright Chromium；停用插件将立即关闭全部会话并注销 browser_* 工具。',
            },
            en: {
              title: 'Browser Tools',
              description:
                'Shares a single Chromium session store to provide web automation across scopes.',
              'card.runtime.title': 'Runtime Status',
              'card.runtime.description':
                'Launches Playwright Chromium lazily on demand; disabling this plugin closes all sessions and removes browser_* tools immediately.',
            },
          },
        },
        { key: 'settings' },
      )
    },
  }
}
