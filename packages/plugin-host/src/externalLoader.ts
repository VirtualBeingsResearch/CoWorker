import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  validatePluginManifest,
  type CoworkerPlugin,
  type PluginLogger,
} from '@coworker/plugin-sdk'

export interface ExternalPluginLoadFailure {
  readonly specifier: string
  readonly message: string
}

export interface ExternalPluginLoadResult {
  readonly loaded: CoworkerPlugin[]
  readonly failed: ExternalPluginLoadFailure[]
}

export interface LoadExternalPluginsOptions {
  /** Must be explicitly enabled (`COWORKER_ALLOW_EXTERNAL_PLUGINS=1` or config flag). */
  readonly allowExternal: boolean
  /** Explicit whitelist of absolute file paths or resolvable package specifiers. */
  readonly entries: readonly string[]
  readonly logger?: PluginLogger
}

function isCoworkerPlugin(value: unknown): value is CoworkerPlugin {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<CoworkerPlugin>
  return (
    typeof candidate.apply === 'function' &&
    typeof candidate.manifest === 'object' &&
    candidate.manifest !== null
  )
}

const PACKAGE_SPECIFIER_RE =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-zA-Z0-9._-]+)*$/

function resolveImportSpecifier(specifier: string): string {
  const trimmed = specifier.trim()
  if (!trimmed) {
    throw new Error('External plugin specifier must be non-empty')
  }
  if (trimmed.includes('*') || trimmed.includes('?')) {
    throw new Error(`Wildcard plugin specifier is not permitted: ${trimmed}`)
  }
  if (trimmed.startsWith('file://')) {
    const filePath = fileURLToPath(trimmed)
    if (!existsSync(filePath)) {
      throw new Error(`External plugin file does not exist: ${filePath}`)
    }
    return pathToFileURL(filePath).href
  }
  if (path.isAbsolute(trimmed)) {
    if (!existsSync(trimmed)) {
      throw new Error(`External plugin file does not exist: ${trimmed}`)
    }
    return pathToFileURL(trimmed).href
  }
  if (
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\') ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new Error(
      `Relative path "${trimmed}" is not permitted; pass an absolute path or installed package name`,
    )
  }
  if (trimmed.includes(':') || !PACKAGE_SPECIFIER_RE.test(trimmed)) {
    throw new Error(
      `Unsupported external plugin specifier "${trimmed}"; pass an absolute path or installed package name`,
    )
  }
  // Package specifier (e.g. "@scope/coworker-plugin-foo" or "coworker-plugin-foo")
  return trimmed
}

export async function loadExternalPlugins(
  options: LoadExternalPluginsOptions,
): Promise<ExternalPluginLoadResult> {
  if (!options.allowExternal || options.entries.length === 0) {
    return { loaded: [], failed: [] }
  }

  const loaded: CoworkerPlugin[] = []
  const failed: ExternalPluginLoadFailure[] = []

  for (const rawSpecifier of options.entries) {
    const specifier = rawSpecifier.trim()
    if (!specifier) continue
    try {
      const target = resolveImportSpecifier(specifier)
      const mod = (await import(target)) as Record<string, unknown>
      const candidate = isCoworkerPlugin(mod['default'])
        ? mod['default']
        : isCoworkerPlugin(mod['plugin'])
          ? mod['plugin']
          : isCoworkerPlugin(mod)
            ? mod
            : null
      if (!candidate) {
        throw new Error(
          `External plugin "${specifier}" must export a CoworkerPlugin as default or named "plugin"`,
        )
      }
      if (candidate.manifest.trustTier !== 'local') {
        throw new Error(
          `External plugin "${specifier}" must declare trustTier: "local" (got "${String(candidate.manifest.trustTier)}")`,
        )
      }
      const issues = validatePluginManifest(candidate.manifest, { allowBuiltinPrefix: false })
      if (issues.length > 0) {
        throw new Error(`Invalid manifest for "${specifier}": ${issues.join('; ')}`)
      }
      loaded.push(candidate)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.logger?.warn(`Failed to load external plugin "${specifier}": ${message}`)
      failed.push({ specifier, message })
    }
  }

  return { loaded, failed }
}
