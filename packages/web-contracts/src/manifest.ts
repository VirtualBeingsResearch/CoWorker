/**
 * Wire-level manifest and SSE event schemas shared between the server UI
 * registry (`packages/server`) and the browser plugin loader (`apps/web`).
 *
 * Stability: Stable — bump `WEB_CONTRACTS_API_VERSION` only for breaking
 * changes to the manifest protocol or core host service contracts.
 */
export { WEB_CONTRACTS_API_VERSION } from './sharedModules.js'

export type WebUiSurface = 'admin' | 'public' | 'both'

/** Visitor principal category; open string union reserves space for future roles (e.g. OAuth members). */
export type WebPrincipalKind = 'anonymous' | 'authenticated' | 'admin' | (string & {})

export type WebLanguage = 'zh-CN' | 'en'

export interface WebReleaseInfo {
  readonly version: string
  readonly commit: string | null
  readonly hash: string
}

export interface DeclarativeFieldOption {
  readonly value: string
  readonly labelKey: string
}

export interface DeclarativeFieldSchema {
  readonly key: string
  readonly type:
    'string' | 'number' | 'integer' | 'boolean' | 'select' | 'secret' | 'string_list' | 'json'
  readonly labelKey: string
  readonly hintKey?: string
  readonly placeholderKey?: string
  readonly hotReload?: boolean
  readonly options?: readonly DeclarativeFieldOption[]
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly required?: boolean
  /** Shown in the form when the config section does not set this key. */
  readonly defaultValue?: string | number | boolean | readonly string[]
  readonly visibleWhen?: { readonly key: string; readonly equals: string | number | boolean }
}

export interface DeclarativeConfigCard {
  readonly id: string
  readonly titleKey: string
  readonly descriptionKey?: string
  readonly fields: readonly DeclarativeFieldSchema[]
}

export interface DeclarativeConfigUi {
  readonly binding:
    | { readonly mode: 'plugin_config'; readonly pluginId: string }
    | { readonly mode: 'legacy_group'; readonly group: string; readonly keys?: readonly string[] }
  readonly settingsGroup: 'models' | 'runtime' | 'tools' | 'channels' | 'network' | 'plugins'
  readonly navId: string
  readonly titleKey: string
  readonly descriptionKey?: string
  readonly order?: number
  readonly cards: readonly DeclarativeConfigCard[]
  readonly bootstrap?: { readonly order: number; readonly summaryKey: string }
}

export interface ChannelDisplayMeta {
  readonly channelId: string
  readonly labelKey: string
  readonly iconName?: string
}

export interface StandalonePageEntryLink {
  readonly surface: WebUiSurface
  readonly labelKey: string
  readonly iconName?: string
  readonly order?: number
}

export interface StandalonePageManifestEntry {
  readonly slug: string
  readonly href: string
  readonly principals: readonly WebPrincipalKind[]
  readonly entryLink?: StandalonePageEntryLink
}

export interface UiManifestPluginEntry {
  readonly id: string
  readonly contributionId: string
  readonly version: string
  readonly trustTier: 'builtin' | 'local'
  readonly displayName: string
  readonly surface: WebUiSurface
  readonly principals: readonly WebPrincipalKind[]
  readonly rev: string
  readonly entryUrl: string | null
  readonly cssUrls: readonly string[]
  readonly incompatible?: boolean
  readonly error?: string
  readonly declarativeConfig?: DeclarativeConfigUi
  readonly channelMeta?: ChannelDisplayMeta
  readonly standalonePage?: StandalonePageManifestEntry
  readonly locales?: Readonly<Record<WebLanguage, Readonly<Record<string, string>>>>
}

export interface UiManifestResponse {
  readonly webApiVersion: number
  readonly surface: 'admin' | 'public'
  readonly principal: WebPrincipalKind
  readonly release: WebReleaseInfo
  readonly plugins: readonly UiManifestPluginEntry[]
}

/** One live channel health report, structurally mirroring the server payload. */
export interface ChannelHealthReportView {
  readonly state: 'healthy' | 'degraded' | 'error' | 'stopped'
  readonly summary?: string
  readonly error?: string
  readonly metrics?: Readonly<Record<string, number | string | boolean>>
}

/** One registered channel's runtime status as `GET /api/admin/channels` returns it. */
export interface ChannelStatusView {
  readonly id: string
  readonly name: string
  readonly pluginId: string | null
  readonly displayName: string | { readonly 'zh-CN': string; readonly en: string }
  readonly running: boolean
  readonly health: ChannelHealthReportView['state']
  readonly summary?: string
  readonly error?: string
  readonly metrics?: Readonly<Record<string, number | string | boolean>>
  readonly details?: Record<string, unknown>
  readonly updatedAt: string
}

export type AdminSseEvent =
  | {
      readonly type: 'hello'
      readonly release: WebReleaseInfo
    }
  | {
      readonly type: 'plugin.graph_changed'
      readonly pluginId: string
      readonly state: string
    }
  | {
      readonly type: 'config.patched'
      readonly groups: readonly string[]
    }
  | {
      readonly type: 'channel.status_changed'
      readonly channelId: string
      readonly health: ChannelHealthReportView
    }
