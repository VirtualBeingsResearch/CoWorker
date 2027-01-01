import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineExtensionPoint, PluginHostError } from '@coworker/plugin-sdk'

/**
 * Matches `WEB_CONTRACTS_API_VERSION` in `@coworker/web-contracts`.
 * Duplicated as a constant literal so `@coworker/server-contracts` keeps its
 * sole dependency on `@coworker/plugin-sdk`.
 */
export const WEB_CONTRACTS_API_VERSION = 1 as const

export type WebUiSurface = 'admin' | 'public' | 'both'

/** Visitor principal category; open string union reserves space for future roles (e.g. OAuth members). */
export type WebPrincipalKind = 'anonymous' | 'authenticated' | 'admin' | (string & {})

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
  /** Shown only when another boolean/enum field matches `equals`. */
  readonly visibleWhen?: { readonly key: string; readonly equals: string | number | boolean }
}

export interface DeclarativeConfigCard {
  readonly id: string
  readonly titleKey: string
  readonly descriptionKey?: string
  readonly fields: readonly DeclarativeFieldSchema[]
}

export interface DeclarativeConfigUi {
  /**
   * External plugins should use `plugin_config` (`plugins.config.<pluginId>`).
   * `legacy_group` is reserved for built-in plugins bridging top-level sections.
   */
  readonly binding:
    | { readonly mode: 'plugin_config'; readonly pluginId: string }
    | { readonly mode: 'legacy_group'; readonly group: string; readonly keys?: readonly string[] }
  readonly settingsGroup: 'models' | 'runtime' | 'tools' | 'channels' | 'network' | 'plugins'
  readonly navId: string
  readonly titleKey: string
  readonly descriptionKey?: string
  readonly order?: number
  readonly cards: readonly DeclarativeConfigCard[]
  readonly bootstrap?: {
    readonly order: number
    readonly summaryKey: string
    /** Hidden from the first-run advanced configuration editor. */
    readonly hidden?: boolean
  }
}

/** Tier 2: embedded browser ESM bundle sharing the host's W3C Import Map singletons. */
export interface WebClientBundleDescriptor {
  /** Absolute path to the compiled ESM entry (e.g. `.../dist/web/index.js`). */
  readonly entryFile: string
  /** Absolute directory containing `entryFile`, split chunks, CSS, and static assets. */
  readonly assetsDir: string
  /** Optional stylesheet paths relative to `assetsDir`. */
  readonly cssFiles?: readonly string[]
  /** Must equal the host's `WEB_CONTRACTS_API_VERSION`. */
  readonly webApiVersion: number
  /** Optional source entry relative to repo root for built-in Vite HMR when `COWORKER_WEB_DEV=1`. */
  readonly devEntry?: string
}

/** Tier 3: standalone micro-app served at `/p/<slug>/*` with its own HTML document and CSP. */
export interface StandalonePageDescriptor {
  /** Path slug mounted at `/p/<slug>/*` (lowercase alphanumeric + hyphens; no reserved names). */
  readonly slug: string
  /** Absolute directory containing `index.html` and static assets. */
  readonly rootDir: string
  /** Principals allowed to access this standalone page. */
  readonly principals: readonly WebPrincipalKind[]
  /** Optional Content-Security-Policy header value; defaults to a strict policy. */
  readonly csp?: string
  /** Optional navigation/topbar link metadata. */
  readonly entryLink?: {
    readonly surface: WebUiSurface
    readonly labelKey: string
    readonly iconName?: string
    readonly order?: number
  }
}

export interface ChannelDisplayMeta {
  readonly channelId: string
  readonly labelKey: string
  readonly iconName?: string
}

export interface WebUiContribution {
  /** Stable extension key unique within the owning plugin. */
  readonly id: string
  readonly surface: WebUiSurface
  /** Defaults: `['admin']` for `admin`; `['anonymous','authenticated','admin']` for `public`/`both`. */
  readonly principals?: readonly WebPrincipalKind[]
  /** Tier 1: declarative settings schema. */
  readonly declarativeConfig?: DeclarativeConfigUi
  /** Tier 1: channel display metadata shared across console views. */
  readonly channelMeta?: ChannelDisplayMeta
  /** Tier 2: embedded dynamic ESM client bundle. */
  readonly clientBundle?: WebClientBundleDescriptor
  /** Tier 3: standalone full-page micro-app. */
  readonly standalonePage?: StandalonePageDescriptor
  /** Optional bilingual dictionary scoped to the owning plugin ID. */
  readonly locales?: Readonly<Record<'zh-CN' | 'en', Readonly<Record<string, string>>>>
}

export const WEB_UI_EXTENSION_POINT = defineExtensionPoint<WebUiContribution>('server:web.ui')

export interface ResolvePluginWebBundleOptions {
  /** Optional subdirectory relative to package root (defaults to `dist/web`). */
  readonly distDir?: string
  /** Optional workspace-relative dev source entry for built-in Vite HMR. */
  readonly devEntry?: string
}

/**
 * Resolves a plugin's built `dist/web/manifest.json` relative to the caller's
 * `import.meta.url` so built-in and external local plugins share the exact same
 * bundle declaration helper.
 */
export function resolvePluginWebBundle(
  importMetaUrl: string,
  options: ResolvePluginWebBundleOptions = {},
): WebClientBundleDescriptor {
  const callerPath = fileURLToPath(importMetaUrl)
  const callerDir = path.dirname(callerPath)
  const distRel = options.distDir ?? path.join('dist', 'web')
  const searchBases = [callerDir, path.resolve(callerDir, '..'), path.resolve(callerDir, '../..')]
  let assetsDir: string | undefined
  let manifestPath: string | undefined
  for (const base of searchBases) {
    const candidateDir = path.resolve(base, distRel)
    const candidateManifest = path.join(candidateDir, 'manifest.json')
    if (existsSync(candidateManifest)) {
      assetsDir = candidateDir
      manifestPath = candidateManifest
      break
    }
  }
  if (!assetsDir || !manifestPath) {
    throw new PluginHostError(
      'web_bundle_missing',
      `Plugin web bundle manifest not found under "${distRel}" from ${callerPath}`,
    )
  }

  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  const webApiVersion = parsed['webApiVersion']
  const entryRel = parsed['entryFile']
  const rawCss = parsed['cssFiles']
  if (typeof webApiVersion !== 'number' || !Number.isInteger(webApiVersion)) {
    throw new PluginHostError(
      'web_bundle_invalid',
      `Invalid webApiVersion in ${manifestPath}: expected integer`,
    )
  }
  if (typeof entryRel !== 'string' || !entryRel.trim()) {
    throw new PluginHostError(
      'web_bundle_invalid',
      `Invalid entryFile in ${manifestPath}: expected non-empty string`,
    )
  }
  const entryFile = path.resolve(assetsDir, entryRel)
  if (!entryFile.startsWith(assetsDir + path.sep)) {
    throw new PluginHostError(
      'web_bundle_invalid',
      `entryFile "${entryRel}" escapes assetsDir "${assetsDir}"`,
    )
  }
  const cssFiles = Array.isArray(rawCss)
    ? rawCss.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []

  return {
    entryFile,
    assetsDir,
    ...(cssFiles.length > 0 ? { cssFiles } : {}),
    webApiVersion,
    ...(options.devEntry ? { devEntry: options.devEntry } : {}),
  }
}
