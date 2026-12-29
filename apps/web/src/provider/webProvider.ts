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
  type WebSessionSnapshot,
} from '@coworker/web-contracts'
import { adminApi } from '../api/client'
import { formatDateTime } from '../lib/dateTime'
import type { BrowserPluginHostHandle } from '../runtime/browserHost'
import { mountPluginCss, mountPluginStylesheet } from '../runtime/styleRegistry'

export const WEB_PROVIDER_PLUGIN_ID = 'builtin:web-provider'

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

const ALL_EXTENSION_POINTS: readonly ExtensionPointToken<unknown>[] = [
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

function interpolate(template: string, values?: Readonly<Record<string, string | number>>): string {
  if (!values) return template
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
  )
}

function createObservable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void): Dispose => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next: T) => {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

export interface WebProviderController {
  readonly plugin: CoworkerPlugin
  setLanguage(language: WebLanguage): void
  translate(
    namespace: string,
    key: string,
    values?: Readonly<Record<string, string | number>>,
    overrideLanguage?: WebLanguage,
  ): string
  setLocation(href: string): void
  setSession(session: WebSessionSnapshot): void
  refreshConfig(): Promise<void>
  isAnyDirty(): boolean
  getDirtyGuardCount(): number
  /** Mounts a dynamic plugin revision inside the provider's dynamic-mount scope so revisions can be hot-swapped cleanly. */
  mountDynamicPlugin(pluginId: string, plugin: CoworkerPlugin): Promise<void>
  unmountDynamicPlugin(pluginId: string): Promise<void>
  hasDynamicPlugin(pluginId: string): boolean
}

export interface WebProviderOptions {
  readonly handle: BrowserPluginHostHandle
  readonly surface: 'admin' | 'public'
  readonly initialPrincipal: WebPrincipalKind
  readonly initialLanguage: WebLanguage
  readonly initialHref?: string
  readonly navigate: (path: string, opts?: { readonly replace?: boolean }) => void
  readonly publishChrome?: (owner: string, chrome: WebChromePayload | null) => void
  readonly getCommunicationToken?: () => string
}

function locationSnapshotFromHref(rawHref: string): WebLocationSnapshot {
  const url = new URL(rawHref, window.location.href)
  return {
    href: url.href,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  }
}

/**
 * Layer 3 browser provider (`builtin:web-provider`): implements all 10
 * `@coworker/web-contracts` services and defines all 10 core extension points,
 * scoping every plugin registration/style/dirty-guard/locale to `callerCtx.effect`.
 */
export function createWebProviderController(options: WebProviderOptions): WebProviderController {
  const sessionStore = createObservable<WebSessionSnapshot>({
    surface: options.surface,
    principal: options.initialPrincipal,
    scopes: options.surface === 'admin' ? ['*'] : [],
  })
  const locationStore = createObservable<WebLocationSnapshot>(
    locationSnapshotFromHref(options.initialHref ?? window.location.href),
  )
  const configStore = createObservable<WebConfigSnapshot>({
    loaded: false,
    config: {},
    overrides: {},
    secretStatus: {},
    pendingRestart: false,
    error: null,
  })
  let language: WebLanguage = options.initialLanguage
  const langListeners = new Set<() => void>()
  const dicts = new Map<string, WebLocaleBundle>()
  const dirtyGuards = new Map<string, () => boolean>()
  const dynamicMounts = new Map<string, Dispose>()
  let providerMountFn: ((plugin: CoworkerPlugin) => Promise<Dispose>) | null = null

  const refreshConfig = async (): Promise<void> => {
    if (options.surface !== 'admin') return
    try {
      const result = await adminApi<{
        config?: Record<string, unknown>
        overrides?: Record<string, unknown>
        secret_status?: Record<string, unknown>
        pending_restart?: boolean
      }>('/api/admin/config')
      configStore.set({
        loaded: true,
        config: result.config ?? {},
        overrides: result.overrides ?? {},
        secretStatus: result.secret_status ?? {},
        pendingRestart: Boolean(result.pending_restart),
        error: null,
      })
    } catch (error) {
      configStore.set({
        ...configStore.getSnapshot(),
        loaded: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const patchConfig = async (changes: Record<string, unknown>): Promise<unknown> => {
    if (options.surface !== 'admin') {
      throw new Error('Config patching is only available on the admin surface')
    }
    const result = await adminApi('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ changes }),
    })
    await refreshConfig()
    return result
  }

  const plugin: CoworkerPlugin = {
    manifest: {
      id: WEB_PROVIDER_PLUGIN_ID,
      version: '0.6.1',
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'browser',
      displayName: 'CoWorker Web Provider',
      providesServices: [...ALL_WEB_SERVICE_IDS],
      definesExtensionPoints: [...ALL_WEB_EXTENSION_POINT_IDS],
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      providerMountFn = (subPlugin) => ctx.plugins.mount(subPlugin)
      ctx.effect(
        () => () => {
          providerMountFn = null
          dynamicMounts.clear()
        },
        'dynamic-mount-owner',
      )

      for (const token of ALL_EXTENSION_POINTS) {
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
          list: (token) => options.handle.getSlotList(token),
          listEntries: (token) => options.handle.getSlotEntries(token) as never,
          subscribe: (token, listener) => options.handle.subscribeSlot(token, listener),
          getSnapshot: (token) => options.handle.getSlotList(token),
          getKeyedItem: (token, key) => {
            const list = options.handle.getSlotList(token) as readonly { key: string }[]
            return list.find((item) => item.key === key) as never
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
          navigate: (nextPath, opts) => options.navigate(nextPath, opts),
          registerDirtyGuard: (label, isDirty) => {
            const key = `${callerCtx.pluginId}:${label}`
            return callerCtx.effect(() => {
              dirtyGuards.set(key, isDirty)
              return () => {
                dirtyGuards.delete(key)
              }
            }, `dirty:${key}`)
          },
        }),
        { shortcut: 'router' },
      )

      ctx.services.provideBound(
        WEB_CHROME_SERVICE,
        (callerCtx) => ({
          publish: (chrome) =>
            callerCtx.effect(() => {
              const owner = `plugin:${callerCtx.pluginId}`
              options.publishChrome?.(owner, chrome)
              return () => {
                options.publishChrome?.(owner, null)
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
          dateTime: (value) => formatDateTime(value, language),
          relative: (value) => formatDateTime(value, language),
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
            if (options.surface === 'admin') {
              return adminApi<T>(reqPath, init)
            }
            const commToken = options.getCommunicationToken?.() ?? ''
            const response = await fetch(`${API_BASE}${reqPath}`, {
              ...init,
              headers: {
                ...(init?.body && !(init.body instanceof FormData)
                  ? { 'Content-Type': 'application/json' }
                  : {}),
                ...(commToken ? { Authorization: `Bearer ${commToken}` } : {}),
                ...init?.headers,
              },
            })
            if (!response.ok) {
              const body = (await response.json().catch(() => ({}))) as { detail?: unknown }
              const detail =
                typeof body.detail === 'string'
                  ? body.detail
                  : body.detail
                    ? JSON.stringify(body.detail)
                    : `HTTP ${response.status}`
              throw new Error(detail)
            }
            if (response.status === 204) return undefined as T
            const text = await response.text()
            return (text ? JSON.parse(text) : undefined) as T
          },
        }),
        { shortcut: 'webApi' },
      )

      ctx.services.provideBound(
        WEB_CONFIG_SERVICE,
        () => ({
          getSnapshot: () => configStore.getSnapshot(),
          subscribe: (listener) => configStore.subscribe(listener),
          refresh: refreshConfig,
          patchPluginConfig: (pluginId, partial) =>
            patchConfig({ plugins: { config: { [pluginId]: partial } } }),
          patchLegacyGroup: (group, partial) => patchConfig({ [group]: partial }),
        }),
        { shortcut: 'webConfig' },
      )

      ctx.services.provideBound(
        WEB_STYLE_SERVICE,
        (callerCtx) => ({
          mountCss: (styleId, cssText) =>
            callerCtx.effect(
              () => mountPluginCss(callerCtx.pluginId, styleId, cssText),
              `style:css:${styleId}`,
            ),
          mountStylesheet: (styleId, href) =>
            callerCtx.effect(
              () => mountPluginStylesheet(callerCtx.pluginId, styleId, href),
              `style:link:${styleId}`,
            ),
        }),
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

  return {
    plugin,
    setLanguage(next) {
      if (language === next) return
      language = next
      for (const listener of [...langListeners]) listener()
    },
    translate(namespace, key, values, overrideLanguage) {
      const targetLang = overrideLanguage ?? language
      const dict = dicts.get(namespace)?.[targetLang]
      const template = dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key]! : key
      return interpolate(template, values)
    },
    setLocation(href) {
      locationStore.set(locationSnapshotFromHref(href))
    },
    setSession(session) {
      sessionStore.set(session)
    },
    refreshConfig,
    isAnyDirty() {
      for (const check of dirtyGuards.values()) {
        try {
          if (check()) return true
        } catch {
          // A broken dirty guard must not freeze navigation permanently.
        }
      }
      return false
    },
    getDirtyGuardCount: () => dirtyGuards.size,
    async mountDynamicPlugin(pluginId, dynamicPlugin) {
      if (!providerMountFn) {
        throw new Error('builtin:web-provider is not active yet')
      }
      const existingDispose = dynamicMounts.get(pluginId)
      if (existingDispose) {
        dynamicMounts.delete(pluginId)
        await existingDispose()
      }
      const dispose = await providerMountFn(dynamicPlugin)
      dynamicMounts.set(pluginId, dispose)
    },
    async unmountDynamicPlugin(pluginId) {
      const dispose = dynamicMounts.get(pluginId)
      if (!dispose) return
      dynamicMounts.delete(pluginId)
      await dispose()
    },
    hasDynamicPlugin: (pluginId) => dynamicMounts.has(pluginId),
  }
}
