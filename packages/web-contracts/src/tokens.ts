import type { ComponentType, ReactNode } from 'react'
import {
  defineEventToken,
  defineExtensionPoint,
  defineServiceToken,
  type Dispose,
  type ExtensionPointToken,
  type PluginContributionEntry,
  type PluginContributionOptions,
} from '@coworker/plugin-sdk'
import type { WebLanguage, WebPrincipalKind, WebReleaseInfo } from './manifest.js'

/** Subscribe / snapshot pair compatible with React `useSyncExternalStore`. */
export interface WebObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): Dispose
}

// ── Core Service Contracts (Stable) ─────────────────────────────────────────

export interface WebSlotsService {
  registerList<T>(
    token: ExtensionPointToken<T>,
    item: T,
    options?: PluginContributionOptions,
  ): Dispose
  registerKeyed<T extends { readonly key: string }>(
    token: ExtensionPointToken<T>,
    item: T,
    options?: Omit<PluginContributionOptions, 'key'>,
  ): Dispose
  list<T>(token: ExtensionPointToken<T>): readonly T[]
  listEntries<T>(token: ExtensionPointToken<T>): readonly PluginContributionEntry<T>[]
  subscribe<T>(token: ExtensionPointToken<T>, listener: () => void): Dispose
  getSnapshot<T>(token: ExtensionPointToken<T>): readonly T[]
  getKeyedItem<T extends { readonly key: string }>(
    token: ExtensionPointToken<T>,
    key: string,
  ): T | undefined
}

export interface WebLocationSnapshot {
  readonly href: string
  readonly pathname: string
  readonly search: string
  readonly hash: string
}

export interface WebNavigateOptions {
  readonly replace?: boolean
}

export interface WebRouterService extends WebObservable<WebLocationSnapshot> {
  getLocation(): WebLocationSnapshot
  navigate(path: string, options?: WebNavigateOptions): void
  registerDirtyGuard(label: string, isDirty: () => boolean): Dispose
}

export interface WebChromePayload {
  readonly description?: ReactNode
  readonly subject?: ReactNode
  readonly actions?: ReactNode
  readonly tabs?: ReactNode
  readonly banner?: ReactNode
}

export interface WebChromeService {
  publish(chrome: WebChromePayload | null): Dispose
}

export interface WebSessionSnapshot {
  readonly surface: 'admin' | 'public'
  readonly principal: WebPrincipalKind
  readonly scopes: readonly string[]
}

export type WebSessionService = WebObservable<WebSessionSnapshot>

export type WebLocaleDictionary = Readonly<Record<string, string>>

export interface WebLocaleBundle {
  readonly 'zh-CN': WebLocaleDictionary
  readonly en: WebLocaleDictionary
}

export type WebTranslationValues = Readonly<Record<string, string | number>>

export interface WebI18nService {
  getLanguage(): WebLanguage
  /** Monotonic revision incremented on language switches and locale registrations. */
  getRevision?(): number
  subscribe(listener: () => void): Dispose
  register(namespace: string, bundle: WebLocaleBundle): Dispose
  t(namespace: string, key: string, values?: WebTranslationValues): string
}

export interface WebFormatService {
  dateTime(value: string | number | Date | null | undefined): string
  relative(value: string | number | Date | null | undefined): string
  number(value: number, options?: Intl.NumberFormatOptions): string
  currency(value: number, currency?: string): string
}

export interface WebApiService {
  request<T = unknown>(path: string, init?: RequestInit): Promise<T>
}

export interface WebConfigPatchPayload {
  readonly changes: Record<string, unknown>
  readonly secrets?: Record<string, string | null>
  readonly clear_overrides?: readonly string[]
}

export interface WebConfigSnapshot {
  readonly loaded: boolean
  readonly config: Readonly<Record<string, unknown>>
  readonly overrides: Readonly<Record<string, unknown>>
  readonly secretStatus: Readonly<Record<string, unknown>>
  readonly pendingRestart: boolean
  readonly error: string | null
  readonly overriddenFields?: readonly string[]
  readonly hotReloadable?: readonly string[]
  readonly overridePath?: string
}

export interface WebConfigService extends WebObservable<WebConfigSnapshot> {
  refresh(): Promise<void>
  patchPluginConfig(pluginId: string, partial: Record<string, unknown>): Promise<unknown>
  patchLegacyGroup(group: string, partial: Record<string, unknown>): Promise<unknown>
  patch?(payload: WebConfigPatchPayload): Promise<unknown>
}

export interface WebStyleService {
  mountCss(styleId: string, cssText: string): Dispose
  mountStylesheet(styleId: string, href: string): Dispose
}

export interface WebChannelHealthPayload {
  readonly state: 'healthy' | 'degraded' | 'error' | 'stopped'
  readonly summary?: string
  readonly error?: string
  readonly metrics?: Readonly<Record<string, number | string | boolean>>
}

export type WebRuntimeEventPayload =
  | { readonly type: 'plugin.graph_changed'; readonly pluginId: string; readonly state: string }
  | { readonly type: 'config.patched'; readonly groups: readonly string[] }
  | { readonly type: 'runtime.status'; readonly state: string; readonly release?: WebReleaseInfo }
  | {
      readonly type: 'channel.status_changed'
      readonly channelId: string
      readonly health: WebChannelHealthPayload
    }

export interface WebEventsService {
  onGraphChanged(
    listener: (payload: { readonly pluginId: string; readonly state: string }) => void,
  ): Dispose
  onConfigPatched(listener: (payload: { readonly groups: readonly string[] }) => void): Dispose
  onRuntimeStatus(
    listener: (payload: { readonly state: string; readonly release?: WebReleaseInfo }) => void,
  ): Dispose
  /** Live channel health updates from the server's throttled SSE broadcast. */
  onChannelStatusChanged(
    listener: (payload: {
      readonly channelId: string
      readonly health: WebChannelHealthPayload
    }) => void,
  ): Dispose
}

export const WEB_SLOTS_SERVICE = defineServiceToken<WebSlotsService>('web:slots')
export const WEB_ROUTER_SERVICE = defineServiceToken<WebRouterService>('web:router')
export const WEB_CHROME_SERVICE = defineServiceToken<WebChromeService>('web:chrome')
export const WEB_SESSION_SERVICE = defineServiceToken<WebSessionService>('web:session')
export const WEB_I18N_SERVICE = defineServiceToken<WebI18nService>('web:i18n')
export const WEB_FORMAT_SERVICE = defineServiceToken<WebFormatService>('web:format')
export const WEB_API_SERVICE = defineServiceToken<WebApiService>('web:api')
export const WEB_CONFIG_SERVICE = defineServiceToken<WebConfigService>('web:config')
export const WEB_STYLE_SERVICE = defineServiceToken<WebStyleService>('web:style')
export const WEB_EVENTS_SERVICE = defineServiceToken<WebEventsService>('web:events')

export const WEB_PLUGIN_GRAPH_CHANGED_EVENT = defineEventToken<{
  readonly pluginId: string
  readonly state: string
}>('web:events.plugin_graph_changed')
export const WEB_CONFIG_PATCHED_EVENT = defineEventToken<{
  readonly groups: readonly string[]
}>('web:events.config_patched')
export const WEB_RUNTIME_STATUS_EVENT = defineEventToken<{
  readonly state: string
  readonly release?: WebReleaseInfo
}>('web:events.runtime_status')
export const WEB_CHANNEL_STATUS_CHANGED_EVENT = defineEventToken<{
  readonly channelId: string
  readonly health: WebChannelHealthPayload
}>('web:events.channel_status_changed')

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly slots?: WebSlotsService
    readonly router?: WebRouterService
    readonly chrome?: WebChromeService
    readonly session?: WebSessionService
    readonly webI18n?: WebI18nService
    readonly format?: WebFormatService
    readonly webApi?: WebApiService
    readonly webConfig?: WebConfigService
    readonly styles?: WebStyleService
    readonly webEvents?: WebEventsService
  }
}

// ── Core Extension Points (10 total: 6 /admin + 4 /) ────────────────────────

export type AdminNavWorkspace = 'primary' | 'secondary' | 'settings'

export interface AdminNavContribution {
  readonly id: string
  readonly workspace: AdminNavWorkspace
  readonly path: string
  readonly labelKey: string
  readonly namespace: string
  readonly icon?: ComponentType<{ size?: number; className?: string }>
  readonly order: number
  readonly badge?: string | number
}

export interface PluginRouteComponentProps {
  readonly pluginId: string
  readonly pathname: string
  readonly params: Readonly<Record<string, string>>
  readonly subpath: string
}

export interface AdminRouteContribution {
  readonly key: string
  readonly pathPattern: string
  readonly titleKey: string
  readonly namespace: string
  readonly Component: ComponentType<PluginRouteComponentProps>
}

export interface AdminSettingsSearchField {
  readonly field: string
  readonly labelKey: string
  readonly cardTitleKey: string
}

export interface AdminSettingsPanelContribution {
  readonly key: string
  readonly group: string
  readonly settingsGroup?: 'models' | 'runtime' | 'tools' | 'channels' | 'network' | 'plugins'
  readonly navLabelKey: string
  readonly descriptionKey?: string
  readonly namespace: string
  readonly order: number
  readonly searchTerms?: readonly string[]
  readonly searchFields?: readonly AdminSettingsSearchField[]
  readonly Component: ComponentType<{ readonly pluginId: string }>
}

export interface AdminChannelItemContribution {
  readonly channelId: string
  readonly tabLabelKey: string
  readonly namespace: string
  readonly order: number
  readonly icon?: ComponentType<{ size?: number; className?: string }>
  readonly SummaryCard?: ComponentType<{ readonly pluginId: string }>
  readonly Panel: ComponentType<{ readonly pluginId: string }>
}

export interface AdminBootstrapStepContribution {
  readonly id: string
  readonly order: number
  readonly titleKey: string
  readonly summaryKey: string
  readonly namespace: string
  readonly Component: ComponentType<{ readonly pluginId: string; readonly onComplete?: () => void }>
}

export interface AdminCommandContribution {
  readonly id: string
  readonly labelKey: string
  readonly keywords?: readonly string[]
  readonly namespace: string
  readonly run: () => void | Promise<void>
}

export interface PublicRouteContribution {
  readonly key: string
  readonly pathPattern: string
  readonly Component: ComponentType<PluginRouteComponentProps>
}

/** Experimental: public home topbar action slot. */
export interface PublicTopbarActionContribution {
  readonly id: string
  readonly order: number
  readonly principals?: readonly WebPrincipalKind[]
  readonly Component: ComponentType<{ readonly pluginId: string }>
}

/** Experimental: public home card slot (front or back face). */
export interface PublicStatusCardContribution {
  readonly id: string
  readonly face: 'front' | 'back'
  readonly order: number
  readonly principals?: readonly WebPrincipalKind[]
  readonly Component: ComponentType<{ readonly pluginId: string }>
}

/** Experimental: public ChatDock composer toolbar slot. */
export interface PublicChatToolbarContribution {
  readonly id: string
  readonly order: number
  readonly principals?: readonly WebPrincipalKind[]
  readonly Component: ComponentType<{ readonly pluginId: string }>
}

export const ADMIN_NAV_EP = defineExtensionPoint<AdminNavContribution>('web:admin.nav')
export const ADMIN_ROUTE_EP = defineExtensionPoint<AdminRouteContribution>('web:admin.route')
export const ADMIN_SETTINGS_PANEL_EP = defineExtensionPoint<AdminSettingsPanelContribution>(
  'web:admin.settings.panel',
)
export const ADMIN_CHANNEL_ITEM_EP =
  defineExtensionPoint<AdminChannelItemContribution>('web:admin.channels.item')
export const ADMIN_BOOTSTRAP_STEP_EP = defineExtensionPoint<AdminBootstrapStepContribution>(
  'web:admin.bootstrap.step',
)
export const ADMIN_COMMAND_EP = defineExtensionPoint<AdminCommandContribution>('web:admin.command')
export const PUBLIC_ROUTE_EP = defineExtensionPoint<PublicRouteContribution>('web:public.route')
export const PUBLIC_TOPBAR_ACTION_EP = defineExtensionPoint<PublicTopbarActionContribution>(
  'web:public.topbar.action',
)
export const PUBLIC_STATUS_CARD_EP =
  defineExtensionPoint<PublicStatusCardContribution>('web:public.status.card')
export const PUBLIC_CHAT_TOOLBAR_EP =
  defineExtensionPoint<PublicChatToolbarContribution>('web:public.chat.toolbar')

export const ALL_WEB_EXTENSION_POINT_IDS = [
  ADMIN_NAV_EP.id,
  ADMIN_ROUTE_EP.id,
  ADMIN_SETTINGS_PANEL_EP.id,
  ADMIN_CHANNEL_ITEM_EP.id,
  ADMIN_BOOTSTRAP_STEP_EP.id,
  ADMIN_COMMAND_EP.id,
  PUBLIC_ROUTE_EP.id,
  PUBLIC_TOPBAR_ACTION_EP.id,
  PUBLIC_STATUS_CARD_EP.id,
  PUBLIC_CHAT_TOOLBAR_EP.id,
] as const

export const ALL_WEB_SERVICE_IDS = [
  WEB_SLOTS_SERVICE.id,
  WEB_ROUTER_SERVICE.id,
  WEB_CHROME_SERVICE.id,
  WEB_SESSION_SERVICE.id,
  WEB_I18N_SERVICE.id,
  WEB_FORMAT_SERVICE.id,
  WEB_API_SERVICE.id,
  WEB_CONFIG_SERVICE.id,
  WEB_STYLE_SERVICE.id,
  WEB_EVENTS_SERVICE.id,
] as const
