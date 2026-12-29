import { CoworkerPluginHost } from '@coworker/plugin-host/browser'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type Dispose,
  type ExtensionPointToken,
} from '@coworker/plugin-sdk'
import {
  ADMIN_BOOTSTRAP_STEP_EP,
  ADMIN_CHANNEL_ITEM_EP,
  ADMIN_COMMAND_EP,
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
  ALL_WEB_EXTENSION_POINT_IDS,
  ALL_WEB_SERVICE_IDS,
  PUBLIC_CHAT_TOOLBAR_EP,
  PUBLIC_ROUTE_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  WEB_API_SERVICE,
  WEB_CHROME_SERVICE,
  WEB_CONFIG_PATCHED_EVENT,
  WEB_CONFIG_SERVICE,
  WEB_EVENTS_SERVICE,
  WEB_FORMAT_SERVICE,
  WEB_I18N_SERVICE,
  WEB_PLUGIN_GRAPH_CHANGED_EVENT,
  WEB_ROUTER_SERVICE,
  WEB_RUNTIME_STATUS_EVENT,
  WEB_SESSION_SERVICE,
  WEB_SLOTS_SERVICE,
  WEB_STYLE_SERVICE,
  type WebChromePayload,
  type WebConfigSnapshot,
  type WebLanguage,
  type WebLocaleBundle,
  type WebLocationSnapshot,
  type WebPrincipalKind,
  type WebReleaseInfo,
  type WebSessionSnapshot,
} from '@coworker/web-contracts'

export interface MockWebHostOptions {
  readonly surface?: 'admin' | 'public'
  readonly principal?: WebPrincipalKind
  readonly scopes?: readonly string[]
  readonly language?: WebLanguage
  readonly initialPath?: string
  readonly initialConfig?: WebConfigSnapshot
  readonly onApiRequest?: (path: string, init?: RequestInit) => unknown | Promise<unknown>
}

export interface RecordedStyleEntry {
  readonly pluginId: string
  readonly styleId: string
  readonly kind: 'css' | 'stylesheet'
  readonly content: string
}

export interface MockWebHost {
  readonly host: CoworkerPluginHost
  readonly dirtyGuards: ReadonlyMap<string, () => boolean>
  readonly chromeByPlugin: ReadonlyMap<string, WebChromePayload>
  readonly mountedStyles: readonly RecordedStyleEntry[]
  readonly apiCalls: readonly { readonly path: string; readonly init?: RequestInit }[]
  readonly navigatedTo: readonly string[]
  setLanguage(language: WebLanguage): void
  setSession(session: WebSessionSnapshot): void
  setConfig(config: WebConfigSnapshot): void
  setLocation(path: string): void
  isDirty(): boolean
  emitGraphChanged(pluginId: string, state: string): void
  emitConfigPatched(groups: readonly string[]): void
  emitRuntimeStatus(state: string, release?: WebReleaseInfo): void
  start(): Promise<void>
  shutdown(): Promise<void>
}

function interpolate(template: string, values?: Readonly<Record<string, string | number>>): string {
  if (!values) return template
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
  )
}

function locationFromPath(rawPath: string): WebLocationSnapshot {
  const url = new URL(rawPath, 'http://mock-coworker.local')
  return {
    href: url.href,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  }
}

function createStore<T>(initial: T) {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe: (listener: () => void): Dispose => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next: T) => {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

const ALL_EPS: readonly ExtensionPointToken<unknown>[] = [
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
  ADMIN_CHANNEL_ITEM_EP,
  ADMIN_BOOTSTRAP_STEP_EP,
  ADMIN_COMMAND_EP,
  PUBLIC_ROUTE_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_CHAT_TOOLBAR_EP,
]

/**
 * Isolated browser-mode plugin host fixture backed by real `@coworker/plugin-host/browser`
 * and `@coworker/web-contracts`, with zero dependency on `apps/web`.
 */
export function createMockWebHost(options: MockWebHostOptions = {}): MockWebHost {
  const host = new CoworkerPluginHost()
  const surface = options.surface ?? 'admin'
  const sessionStore = createStore<WebSessionSnapshot>({
    surface,
    principal: options.principal ?? (surface === 'admin' ? 'admin' : 'anonymous'),
    scopes: options.scopes ?? (surface === 'admin' ? ['*'] : []),
  })
  const locationStore = createStore<WebLocationSnapshot>(
    locationFromPath(options.initialPath ?? (surface === 'admin' ? '/admin' : '/')),
  )
  const configStore = createStore<WebConfigSnapshot>(
    options.initialConfig ?? {
      loaded: true,
      config: {},
      overrides: {},
      secretStatus: {},
      pendingRestart: false,
      error: null,
    },
  )
  let language: WebLanguage = options.language ?? 'zh-CN'
  const langListeners = new Set<() => void>()
  const dicts = new Map<string, WebLocaleBundle>()
  const dirtyGuards = new Map<string, () => boolean>()
  const chromeByPlugin = new Map<string, WebChromePayload>()
  const mountedStyles: RecordedStyleEntry[] = []
  const apiCalls: Array<{ path: string; init?: RequestInit }> = []
  const navigatedTo: string[] = []
  const slotCache = new Map<
    string,
    {
      snapshot: readonly unknown[]
      listeners: Set<() => void>
    }
  >()

  const getSlotRecord = (token: ExtensionPointToken<unknown>) => {
    let record = slotCache.get(token.id)
    if (!record) {
      const listeners = new Set<() => void>()
      record = { snapshot: host.extensionPoints.list(token), listeners }
      slotCache.set(token.id, record)
      host.extensionPoints.onChange(token, (items) => {
        record!.snapshot = items
        for (const listener of [...listeners]) listener()
      })
    }
    return record
  }

  const provider: CoworkerPlugin = {
    manifest: {
      id: 'builtin:web-provider',
      version: '0.6.1',
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'browser',
      displayName: 'Mock Web Provider',
      providesServices: [...ALL_WEB_SERVICE_IDS],
      definesExtensionPoints: [...ALL_WEB_EXTENSION_POINT_IDS],
      critical: true,
    },
    apply(ctx) {
      for (const token of ALL_EPS) {
        ctx.extensionPoints.define(token)
      }

      ctx.services.provideBound(
        WEB_SLOTS_SERVICE,
        (callerCtx) => ({
          registerList: (token, item, opts) =>
            callerCtx.effect(
              () => callerCtx.extensionPoints.contribute(token, item, opts),
              `slot:list:${token.id}:${opts?.key ?? 'anon'}`,
            ),
          registerKeyed: (token, item, opts) =>
            callerCtx.effect(
              () => callerCtx.extensionPoints.contribute(token, item, { ...opts, key: item.key }),
              `slot:keyed:${token.id}:${item.key}`,
            ),
          list: (token) => getSlotRecord(token as ExtensionPointToken<unknown>).snapshot as never,
          listEntries: (token) => callerCtx.extensionPoints.listEntries(token),
          subscribe: (token, listener) => {
            const rec = getSlotRecord(token as ExtensionPointToken<unknown>)
            rec.listeners.add(listener)
            return () => {
              rec.listeners.delete(listener)
            }
          },
          getSnapshot: (token) =>
            getSlotRecord(token as ExtensionPointToken<unknown>).snapshot as never,
          getKeyedItem: (token, key) => {
            const items = getSlotRecord(token as ExtensionPointToken<unknown>).snapshot as Array<{
              key: string
            }>
            return items.find((item) => item.key === key) as never
          },
        }),
        { shortcut: 'slots' },
      )

      ctx.services.provideBound(
        WEB_ROUTER_SERVICE,
        (callerCtx) => ({
          getLocation: () => locationStore.getSnapshot(),
          getSnapshot: () => locationStore.getSnapshot(),
          subscribe: (listener) => locationStore.subscribe(listener),
          navigate: (nextPath) => {
            navigatedTo.push(nextPath)
            locationStore.set(locationFromPath(nextPath))
          },
          registerDirtyGuard: (label, isDirty) => {
            const id = `${callerCtx.pluginId}:${label}`
            return callerCtx.effect(() => {
              dirtyGuards.set(id, isDirty)
              return () => {
                dirtyGuards.delete(id)
              }
            }, `dirty:${id}`)
          },
        }),
        { shortcut: 'router' },
      )

      ctx.services.provideBound(
        WEB_CHROME_SERVICE,
        (callerCtx) => ({
          publish: (chrome) =>
            callerCtx.effect(() => {
              if (chrome) chromeByPlugin.set(callerCtx.pluginId, chrome)
              else chromeByPlugin.delete(callerCtx.pluginId)
              return () => {
                chromeByPlugin.delete(callerCtx.pluginId)
              }
            }, `chrome:${callerCtx.pluginId}`),
        }),
        { shortcut: 'chrome' },
      )

      ctx.services.provideBound(WEB_SESSION_SERVICE, () => sessionStore, { shortcut: 'session' })

      ctx.services.provideBound(
        WEB_I18N_SERVICE,
        (callerCtx) => ({
          getLanguage: () => language,
          subscribe: (listener) => {
            langListeners.add(listener)
            return () => {
              langListeners.delete(listener)
            }
          },
          register: (namespace, bundle) =>
            callerCtx.effect(() => {
              dicts.set(namespace, bundle)
              for (const listener of [...langListeners]) listener()
              return () => {
                if (dicts.get(namespace) === bundle) dicts.delete(namespace)
                for (const listener of [...langListeners]) listener()
              }
            }, `i18n:${namespace}`),
          t: (namespace, key, values) => {
            const dict = dicts.get(namespace)?.[language]
            const template =
              dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key]! : key
            return interpolate(template, values)
          },
        }),
        { shortcut: 'webI18n' },
      )

      ctx.services.provideBound(
        WEB_FORMAT_SERVICE,
        () => ({
          dateTime: (value) => (value == null ? '—' : new Date(value).toISOString()),
          relative: (value) => (value == null ? '—' : String(value)),
          number: (value, opts) => new Intl.NumberFormat(language, opts).format(value),
          currency: (value, currency = 'USD') =>
            new Intl.NumberFormat(language, { style: 'currency', currency }).format(value),
        }),
        { shortcut: 'format' },
      )

      ctx.services.provideBound(
        WEB_API_SERVICE,
        () => ({
          request: async <T = unknown>(reqPath: string, init?: RequestInit): Promise<T> => {
            apiCalls.push({ path: reqPath, ...(init ? { init } : {}) })
            if (options.onApiRequest) return (await options.onApiRequest(reqPath, init)) as T
            return {} as T
          },
        }),
        { shortcut: 'webApi' },
      )

      ctx.services.provideBound(
        WEB_CONFIG_SERVICE,
        () => ({
          getSnapshot: () => configStore.getSnapshot(),
          subscribe: (listener) => configStore.subscribe(listener),
          refresh: async () => undefined,
          patchPluginConfig: async (pluginId, partial) => {
            apiCalls.push({
              path: '/api/admin/config',
              init: {
                method: 'PATCH',
                body: JSON.stringify({ changes: { plugins: { config: { [pluginId]: partial } } } }),
              },
            })
            return { saved: true }
          },
          patchLegacyGroup: async (group, partial) => {
            apiCalls.push({
              path: '/api/admin/config',
              init: {
                method: 'PATCH',
                body: JSON.stringify({ changes: { [group]: partial } }),
              },
            })
            return { saved: true }
          },
        }),
        { shortcut: 'webConfig' },
      )

      ctx.services.provideBound(
        WEB_STYLE_SERVICE,
        (callerCtx) => {
          const mount = (kind: 'css' | 'stylesheet', styleId: string, content: string) =>
            callerCtx.effect(() => {
              const entry: RecordedStyleEntry = {
                pluginId: callerCtx.pluginId,
                styleId,
                kind,
                content,
              }
              mountedStyles.push(entry)
              return () => {
                const idx = mountedStyles.indexOf(entry)
                if (idx >= 0) mountedStyles.splice(idx, 1)
              }
            }, `style:${styleId}`)
          return {
            mountCss: (styleId, cssText) => mount('css', styleId, cssText),
            mountStylesheet: (styleId, href) => mount('stylesheet', styleId, href),
          }
        },
        { shortcut: 'styles' },
      )

      ctx.services.provideBound(
        WEB_EVENTS_SERVICE,
        (callerCtx) => ({
          onGraphChanged: (listener) =>
            callerCtx.events.on(WEB_PLUGIN_GRAPH_CHANGED_EVENT, listener),
          onConfigPatched: (listener) => callerCtx.events.on(WEB_CONFIG_PATCHED_EVENT, listener),
          onRuntimeStatus: (listener) => callerCtx.events.on(WEB_RUNTIME_STATUS_EVENT, listener),
        }),
        { shortcut: 'webEvents' },
      )
    },
  }

  host.register(provider)

  return {
    host,
    dirtyGuards,
    chromeByPlugin,
    mountedStyles,
    apiCalls,
    navigatedTo,
    setLanguage(next) {
      language = next
      for (const listener of [...langListeners]) listener()
    },
    setSession(next) {
      sessionStore.set(next)
    },
    setConfig(next) {
      configStore.set(next)
    },
    setLocation(nextPath) {
      locationStore.set(locationFromPath(nextPath))
    },
    isDirty() {
      for (const check of dirtyGuards.values()) {
        if (check()) return true
      }
      return false
    },
    emitGraphChanged(pluginId, state) {
      host.events.emit(WEB_PLUGIN_GRAPH_CHANGED_EVENT, { pluginId, state })
    },
    emitConfigPatched(groups) {
      host.events.emit(WEB_CONFIG_PATCHED_EVENT, { groups })
    },
    emitRuntimeStatus(state, release) {
      host.events.emit(WEB_RUNTIME_STATUS_EVENT, { state, ...(release ? { release } : {}) })
    },
    start: () => host.start(),
    shutdown: () => host.shutdown(),
  }
}
