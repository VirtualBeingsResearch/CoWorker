export const PLUGIN_API_VERSION = 1 as const

export type PluginTrustTier = 'builtin' | 'local'

export type PluginLifecycleState =
  | 'registered'
  | 'disabled'
  | 'waiting_deps'
  | 'starting'
  | 'active'
  | 'degraded'
  | 'stopping'
  | 'stopped'

export interface PluginManifest {
  /**
   * Globally unique identifier. Built-in plugins use `builtin:<slug>` (and
   * nested children typically use `<parentId>/<slug>`); local/external plugins
   * use a scoped package name or reverse-domain identifier and must not start
   * with `builtin:`.
   */
  readonly id: string
  readonly version: string
  readonly apiVersion: typeof PLUGIN_API_VERSION
  readonly trustTier: PluginTrustTier
  readonly displayName: string
  readonly description?: string
  /**
   * Hard dependencies (plugin IDs or service IDs). The plugin stays in
   * `waiting_deps` until every requirement is active and cascades to stop when
   * any hard dependency stops.
   */
  readonly requires?: readonly string[]
  /** Soft dependencies that may appear or disappear without stopping this plugin. */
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
}

export interface PluginStatusError {
  readonly message: string
  readonly since: string
}

export interface PluginStatusSnapshot {
  readonly id: string
  readonly version: string
  readonly trustTier: PluginTrustTier
  readonly displayName: string
  readonly description?: string
  readonly state: PluginLifecycleState
  readonly enabled: boolean
  readonly critical: boolean
  /** Parent plugin ID when mounted via `ctx.plugins.mount()`; `null` for top-level plugins. */
  readonly parentId: string | null
  /** Direct nested sub-plugin IDs currently mounted under this plugin. */
  readonly children: readonly string[]
  readonly requires: readonly string[]
  readonly optionalRequires: readonly string[]
  /**
   * All nested children and transitive hard dependents that will be stopped if
   * this plugin is disabled, ordered in reverse teardown order.
   */
  readonly cascadeDependents: readonly string[]
  readonly providesServices: readonly string[]
  readonly definesExtensionPoints: readonly string[]
  readonly error?: PluginStatusError
}

const PLUGIN_ID_RE =
  /^(?:builtin:[a-z0-9][a-z0-9._/-]*|@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/-]*|[a-z0-9][a-z0-9._:/-]*)$/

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
  if (typeof m.displayName !== 'string' || !m.displayName.trim()) {
    issues.push('Plugin manifest.displayName must be a non-empty string')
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
  validateStringArray('providesServices', m.providesServices)
  validateStringArray('definesExtensionPoints', m.definesExtensionPoints)
  validateStringArray('secretConfigPaths', m.secretConfigPaths)

  if (typeof m.id === 'string' && requires.includes(m.id)) {
    issues.push(`Plugin "${m.id}" cannot depend on itself`)
  }
  return issues
}
