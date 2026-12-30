import {
  PLUGIN_API_VERSION,
  PluginHostError,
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
  WEB_CHANNEL_STATUS_CHANGED_EVENT,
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
  type WebLanguage,
  type WebLocaleBundle,
  type WebLocationSnapshot,
  type WebPrincipalKind,
  type WebSessionSnapshot,
} from '@coworker/web-contracts'
import { adminApi, assertSameOriginApiPath } from '../api/client'
import { CORE_LOCALE_BUNDLES } from '../i18n/locales'
import { formatDateTime } from '../lib/dateTime'
import type { BrowserPluginHostHandle } from '../runtime/browserHost'
import { mountPluginCss, mountPluginStylesheet } from '../runtime/styleRegistry'
import { validatePluginRoutePattern } from '../shell/pluginPaths'
import { createConfigMirror, type ConfigMirrorController } from './configMirror'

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

function formatRelativeTime(
  value: string | number | Date | null | undefined,
  language: WebLanguage,
): string {
  if (value == null || value === '') return '—'
  const date = value instanceof Date ? value : new Date(value)
  const timestamp = date.getTime()
  if (Number.isNaN(timestamp)) return String(value)
  const diffSeconds = Math.round((timestamp - Date.now()) / 1000)
  const absSeconds = Math.abs(diffSeconds)
  const rtf = new Intl.RelativeTimeFormat(language, { numeric: 'auto' })
  if (absSeconds < 60) return rtf.format(diffSeconds, 'second')
  const diffMinutes = Math.round(diffSeconds / 60)
  if (Math.abs(diffMinutes) < 60) return rtf.format(diffMinutes, 'minute')
  const diffHours = Math.round(diffSeconds / 3600)
  if (Math.abs(diffHours) < 24) return rtf.format(diffHours, 'hour')
  const diffDays = Math.round(diffSeconds / 86400)
  if (Math.abs(diffDays) < 30) return rtf.format(diffDays, 'day')
  const diffMonths = Math.round(diffSeconds / (86400 * 30))
  if (Math.abs(diffMonths) < 12) return rtf.format(diffMonths, 'month')
  return rtf.format(Math.round(diffSeconds / (86400 * 365)), 'year')
}

function assertRouteContributionAllowed(
  token: ExtensionPointToken<unknown>,
  pluginId: string,
  item: unknown,
): void {
  if (token.id !== ADMIN_ROUTE_EP.id && token.id !== PUBLIC_ROUTE_EP.id) return
  const surface = token.id === ADMIN_ROUTE_EP.id ? 'admin' : 'public'
  const pathPattern =
    item && typeof item === 'object' ? (item as { pathPattern?: unknown }).pathPattern : undefined
  const check = validatePluginRoutePattern(
    surface,
    pluginId,
    typeof pathPattern === 'string' ? pathPattern : '',
  )
  if (!check.ok) {
    throw new PluginHostError('invalid_extension_contribution', check.reason)
  }
}

export interface WebProviderController {
  readonly plugin: CoworkerPlugin
  readonly configMirror: ConfigMirrorController
  setLanguage(language: WebLanguage): void
  setTimezone(timezone: string): void
  getI18nRevision(): number
  subscribeI18n(listener: () => void): Dispose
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
  readonly initialTimezone?: string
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
  const configMirror = createConfigMirror({
    surface: options.surface,
    request: adminApi,
    onPatched: (groups) => {
      options.handle.host.events.emit(WEB_CONFIG_PATCHED_EVENT, { groups })
    },
  })
  let language: WebLanguage = options.initialLanguage
  let i18nRevision = 0
  let serverTimezone = options.initialTimezone ?? ''
  const langListeners = new Set<() => void>()
  const notifyI18n = () => {
    i18nRevision += 1
    for (const listener of [...langListeners]) listener()
  }
  const dicts = new Map<string, WebLocaleBundle>(Object.entries(CORE_LOCALE_BUNDLES))
  let dirtyGuardSeq = 0
  const dirtyGuards = new Map<string, () => boolean>()
  let chromeSeq = 0
  const chromeStacks = new Map<
    string,
    Array<{ readonly id: number; readonly chrome: WebChromePayload | null }>
  >()
  const dynamicMounts = new Map<string, Dispose>()
  let providerMountFn: ((plugin: CoworkerPlugin) => Promise<Dispose>) | null = null

  const refreshConfig = (): Promise<void> => configMirror.refresh()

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
          registerList: (token, item, opts) => {
            assertRouteContributionAllowed(token, callerCtx.pluginId, item)
            return callerCtx.effect(
              () => callerCtx.extensionPoints.contribute(token, item, opts),
              `slot:list:${token.id}:${opts?.key ?? 'anon'}`,
            )
          },
          registerKeyed: (token, item, opts) => {
            assertRouteContributionAllowed(token, callerCtx.pluginId, item)
            return callerCtx.effect(
              () => callerCtx.extensionPoints.contribute(token, item, { ...opts, key: item.key }),
              `slot:keyed:${token.id}:${item.key}`,
            )
          },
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
            const tokenKey = `${callerCtx.pluginId}:${label}#${++dirtyGuardSeq}`
            return callerCtx.effect(() => {
              dirtyGuards.set(tokenKey, isDirty)
              return () => {
                dirtyGuards.delete(tokenKey)
              }
            }, `dirty:${tokenKey}`)
          },
        }),
        { shortcut: 'router' },
      )

      ctx.services.provideBound(
        WEB_CHROME_SERVICE,
        (callerCtx) => ({
          publish: (chrome) =>
            callerCtx.effect(
              () => {
                const owner = `plugin:${callerCtx.pluginId}`
                const entry = { id: ++chromeSeq, chrome }
                const stack = chromeStacks.get(owner) ?? []
                stack.push(entry)
                chromeStacks.set(owner, stack)
                options.publishChrome?.(owner, chrome)
                return () => {
                  const current = chromeStacks.get(owner)
                  if (!current) return
                  const idx = current.indexOf(entry)
                  if (idx >= 0) current.splice(idx, 1)
                  if (current.length === 0) {
                    chromeStacks.delete(owner)
                    options.publishChrome?.(owner, null)
                  } else {
                    options.publishChrome?.(owner, current[current.length - 1]!.chrome)
                  }
                }
              },
              `chrome:${callerCtx.pluginId}#${chromeSeq + 1}`,
            ),
        }),
        { shortcut: 'chrome' },
      )

      ctx.services.provideBound(WEB_SESSION_SERVICE, () => sessionStore, { shortcut: 'session' })

      ctx.services.provideBound(
        WEB_I18N_SERVICE,
        (callerCtx) => ({
          getLanguage: () => language,
          getRevision: () => i18nRevision,
          subscribe: (listener) => {
            langListeners.add(listener)
            return () => {
              langListeners.delete(listener)
            }
          },
          register: (namespace, bundle) =>
            callerCtx.effect(() => {
              dicts.set(namespace, bundle)
              notifyI18n()
              return () => {
                if (dicts.get(namespace) === bundle) dicts.delete(namespace)
                notifyI18n()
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
          dateTime: (value) => formatDateTime(value, language, undefined, serverTimezone),
          relative: (value) => formatRelativeTime(value, language),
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
            assertSameOriginApiPath(reqPath)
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
          getSnapshot: () => configMirror.getSnapshot(),
          subscribe: (listener) => configMirror.subscribe(listener),
          refresh: () => configMirror.refresh(),
          patchPluginConfig: (pluginId, partial) =>
            configMirror.patchPluginConfig(pluginId, partial),
          patchLegacyGroup: (group, partial) => configMirror.patchLegacyGroup(group, partial),
          patch: (payload) => configMirror.patch(payload),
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
          onChannelStatusChanged: (listener) =>
            callerCtx.events.on(WEB_CHANNEL_STATUS_CHANGED_EVENT, listener),
        }),
        { shortcut: 'webEvents' },
      )
    },
  }

  return {
    plugin,
    configMirror,
    setLanguage(next) {
      if (language === next) return
      language = next
      notifyI18n()
    },
    setTimezone(next) {
      serverTimezone = next
    },
    getI18nRevision() {
      return i18nRevision
    },
    subscribeI18n(listener) {
      langListeners.add(listener)
      return () => {
        langListeners.delete(listener)
      }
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
