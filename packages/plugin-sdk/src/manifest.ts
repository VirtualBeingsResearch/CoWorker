export const PLUGIN_API_VERSION = 2 as const

export type PluginTrustTier = 'builtin' | 'local'

/**
 * Runtime a plugin is built for. Omitted manifests are treated as
 * `isomorphic`; hosts may reject explicit mismatches before `apply()`
 * (for example a `target: 'node'` plugin on a `target: 'browser'` host).
 */
export type PluginTarget = 'node' | 'browser' | 'isomorphic'

export type PluginLifecycleState =
  | 'registered'
  | 'disabled'
  | 'waiting_deps'
  | 'starting'
  | 'active'
  | 'degraded'
  | 'failed'
  | 'stopping'
  | 'stopped'
  | 'rejected'

export interface PluginManifest {
  /**
   * Globally unique identifier. Built-in plugins use `builtin:<slug>` (and
   * nested children typically use `<parentId>/<slug>`); local/external plugins
   * use a scoped package name or reverse-domain identifier and must not start
   * with `builtin:`.
   */
  readonly id: string
  readonly version: string
  /** Must equal `PLUGIN_API_VERSION` (2). API v1 plugins are rejected before `apply()`. */
  readonly apiVersion: typeof PLUGIN_API_VERSION
  readonly trustTier: PluginTrustTier
  /** Runtime this plugin is built for; defaults to `isomorphic` when omitted. */
  readonly target?: PluginTarget
  readonly displayName: string
  readonly description?: string
  /**
   * Optional coarse grouping identifier for host UIs (`/^[a-z][a-z0-9_-]*$/`).
   * Standard console groups: `channels`, `network`, `im`, `tools`, `other`
   * (`core` is reserved for critical system providers); custom lowercase
   * identifiers are also accepted and rendered in their own group.
   */
  readonly category?: string
  /** Optional localized display names keyed by locale (for example `zh-CN`, `en`). */
  readonly localizedDisplayName?: Readonly<Record<string, string>>
  /** Optional localized descriptions keyed by locale (for example `zh-CN`, `en`). */
  readonly localizedDescription?: Readonly<Record<string, string>>
  /** Optional external or repository-relative documentation URL. */
  readonly docsUrl?: string
  /**
   * Hard runtime dependencies expressed as **service capability token IDs**
   * (for example `core:tools`, `server:http`, `builtin:im.runtime`).
   *
   * The runtime waits until every declared service is active before running
   * `apply()`, and tears down this plugin before any required service is
   * withdrawn. Expressing hard dependencies by plugin ID instead of service
   * capability is invalid in SDK v2 unless a service uses that exact token ID.
   */
  readonly requires?: readonly string[]
  /** Soft service capability IDs that may appear or disappear without stopping this plugin. */
  readonly optionalRequires?: readonly string[]
  /** Service token IDs this plugin provides for discovery and topology checks. */
  readonly providesServices?: readonly string[]
  /** Extension-point token IDs this plugin defines. */
  readonly definesExtensionPoints?: readonly string[]
  /** Whether the plugin starts enabled when no persisted override exists. Defaults to `true`. */
  readonly defaultEnabled?: boolean
  /** Critical plugins abort host startup if initialization fails; defaults to `false`. */
  readonly critical?: boolean
  /** Dot-separated paths inside this plugin's config that must be redacted in snapshots. */
  readonly secretConfigPaths?: readonly string[]
  /**
   * Dot-separated paths inside this plugin's config whose whole map value may
   * be replaced atomically through `plugins.config.<id>.<path>` (same shape as
   * `secretConfigPaths`; validated the same way).
   */
  readonly atomicConfigPaths?: readonly string[]
}

export interface PluginStatusError {
  readonly message: string
  readonly since: string
}

export interface PluginTeardownReport {
  readonly timedOut: boolean
  readonly residualTasks: readonly string[]
  readonly errors: readonly string[]
}

export interface PluginStatusSnapshot {
  readonly id: string
  readonly version: string
  readonly trustTier: PluginTrustTier
  readonly displayName: string
  readonly description?: string
  readonly category?: string
  readonly localizedDisplayName?: Readonly<Record<string, string>>
  readonly localizedDescription?: Readonly<Record<string, string>>
  readonly docsUrl?: string
  readonly state: PluginLifecycleState
  readonly enabled: boolean
  readonly critical: boolean
  /** Parent plugin ID when mounted via `ctx.plugins.mount()`; `null` for top-level plugins. */
  readonly parentId: string | null
  /** Direct nested sub-plugin IDs currently mounted under this plugin. */
  readonly children: readonly string[]
  /** Active isolated child scope names created via `ctx.createScope()`. */
  readonly activeScopes: readonly string[]
  readonly requires: readonly string[]
  readonly optionalRequires: readonly string[]
  /**
   * All nested children and transitive hard dependents (by provided service
   * capabilities) that will be stopped if this plugin is disabled.
   */
  readonly cascadeDependents: readonly string[]
  readonly providesServices: readonly string[]
  readonly definesExtensionPoints: readonly string[]
  readonly configRevision: number
  readonly desiredConfig?: Record<string, unknown>
  readonly appliedConfig?: Record<string, unknown>
  readonly residualTasks: readonly string[]
  readonly cleanupTimedOut: boolean
  readonly error?: PluginStatusError
}

const PLUGIN_ID_RE =
  /^(?:builtin:[a-z0-9][a-z0-9._/-]*|@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/-]*|[a-z0-9][a-z0-9._:/-]*)$/

export function isSafeDocsUrl(value: string): boolean {
  if (!value || value.trim() !== value) return false
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code <= 0x20 || code === 0x7f) return false
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    if (!/^https?:\/\//i.test(value)) return false
    try {
      const parsed = new URL(value)
      return parsed.protocol === 'https:' || parsed.protocol === 'http:'
    } catch {
      return false
    }
  }
  if (value.startsWith('//') || value.includes('\\')) return false
  const pathPart = value.split(/[?#]/, 1)[0] ?? ''
  return !pathPart.split('/').some((segment) => segment === '..')
}

export function validatePluginManifest(
  manifest: unknown,
  options: { allowBuiltinPrefix?: boolean } = {},
): string[] {
  const issues: string[] = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return ['Plugin manifest must be an object']
  }
  const m = manifest as Partial<PluginManifest>
  if (typeof m.id !== 'string' || !m.id.trim()) {
    issues.push('Plugin manifest.id must be a non-empty string')
  } else {
    if (
      m.id !== m.id.trim() ||
      !PLUGIN_ID_RE.test(m.id) ||
      m.id.includes('//') ||
      m.id.endsWith('/') ||
      /(?:^|\/)\.\.?(?:\/|$)/.test(m.id)
    ) {
      issues.push(`Plugin manifest.id "${m.id}" contains invalid characters`)
    }
    const isBuiltinId = m.id.startsWith('builtin:')
    if (m.trustTier === 'builtin' && !isBuiltinId) {
      issues.push(`Built-in plugin "${m.id}" must use the "builtin:" id prefix`)
    }
    if (m.trustTier === 'local' && isBuiltinId && !options.allowBuiltinPrefix) {
      issues.push(`Local plugin "${m.id}" cannot use the reserved "builtin:" id prefix`)
    }
  }
  if (typeof m.version !== 'string' || !m.version.trim()) {
    issues.push('Plugin manifest.version must be a non-empty string')
  }
  if (m.apiVersion !== PLUGIN_API_VERSION) {
    issues.push(
      `Unsupported plugin apiVersion: expected ${PLUGIN_API_VERSION}, got ${String(m.apiVersion)}`,
    )
  }
  if (m.trustTier !== 'builtin' && m.trustTier !== 'local') {
    issues.push(`Plugin manifest.trustTier must be "builtin" or "local"`)
  }
  if (
    m.target !== undefined &&
    m.target !== 'node' &&
    m.target !== 'browser' &&
    m.target !== 'isomorphic'
  ) {
    issues.push(`Plugin manifest.target must be "node", "browser", or "isomorphic"`)
  }
  if (typeof m.displayName !== 'string' || !m.displayName.trim()) {
    issues.push('Plugin manifest.displayName must be a non-empty string')
  }
  if (m.category !== undefined) {
    if (typeof m.category !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(m.category)) {
      issues.push(
        'Plugin manifest.category must match /^[a-z][a-z0-9_-]*$/ (lowercase short identifier)',
      )
    }
  }
  for (const field of ['localizedDisplayName', 'localizedDescription'] as const) {
    const value = m[field]
    if (value === undefined) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      issues.push(`Plugin manifest.${field} must be an object mapping locales to non-empty strings`)
      continue
    }
    for (const [locale, text] of Object.entries(value as Record<string, unknown>)) {
      if (!locale.trim() || locale !== locale.trim()) {
        issues.push(`Plugin manifest.${field} locale keys must be non-empty without whitespace`)
      }
      if (typeof text !== 'string' || !text.trim()) {
        issues.push(`Plugin manifest.${field}.${locale} must be a non-empty string`)
      }
    }
  }
  if (m.docsUrl !== undefined) {
    if (typeof m.docsUrl !== 'string' || !isSafeDocsUrl(m.docsUrl)) {
      issues.push(
        'Plugin manifest.docsUrl must be an http(s) URL or a safe relative path without control characters',
      )
    }
  }
  const validateStringArray = (field: string, value: unknown): string[] => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
      issues.push(`Plugin manifest.${field} must be an array of strings`)
      return []
    }
    const out: string[] = []
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim()) {
        issues.push(`Plugin manifest.${field} must contain only non-empty strings`)
      } else {
        out.push(item)
      }
    }
    return out
  }
  const requires = validateStringArray('requires', m.requires)
  validateStringArray('optionalRequires', m.optionalRequires)
  const providesServices = validateStringArray('providesServices', m.providesServices)
  validateStringArray('definesExtensionPoints', m.definesExtensionPoints)
  validateStringArray('secretConfigPaths', m.secretConfigPaths)
  validateStringArray('atomicConfigPaths', m.atomicConfigPaths)

  if (typeof m.id === 'string' && requires.includes(m.id)) {
    issues.push(`Plugin "${m.id}" cannot depend on itself`)
  }
  for (const req of requires) {
    if (providesServices.includes(req)) {
      issues.push(`Plugin "${m.id ?? 'unknown'}" cannot both require and provide service "${req}"`)
    }
  }
  return issues
}
