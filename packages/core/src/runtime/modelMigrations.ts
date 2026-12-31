import { existsSync, readFileSync } from 'node:fs'
import { loadExternalProviders, type RuntimeConfig } from './config.js'
import { getLogger } from '../logger.js'
import {
  loadAdminOverrides,
  sparseAdminOverrides,
  writeFileAtomic,
  writeAdminOverrides,
  type JsonObject,
} from './overrides.js'

const log = getLogger('core.modelMigrations')

/**
 * One-time model-ID migrations for provider catalogs
 * (`core/model_migrations.py`).
 *
 * A provider sometimes replaces a public model ID without keeping the old
 * name as an alias. An existing installation may still reference the old ID
 * in its default, summary, vision, fallback or managed-provider settings, in
 * the runtime model configuration or in the short-term snapshot. The
 * migrations are provider-scoped: the official DeepSeek provider still serves
 * `deepseek-flash` and must not be rewritten.
 *
 * Only IDs the provider no longer lists are included; the replacement must
 * already be in the provider's catalog.
 */
export const LEGACY_MODEL_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'opencode-go': {
    'deepseek-flash': 'deepseek-v4.1-flash',
    'deepseek-v4-flash': 'deepseek-v4.1-flash',
    'deepseek-v4-flash-vision-exp': 'deepseek-v4.1-flash',
  },
}

export type ModelMigrationScope = 'provider' | 'default' | 'summary' | 'vision' | 'fallback'

/** One rewritten model reference. */
export interface ModelMigration {
  scope: ModelMigrationScope
  provider: string
  old: string
  new: string
}

export interface LegacyModelMigrationPlan {
  /** Every rewritten reference, in the order Python reports them. */
  changes: ModelMigration[]
  /** `config` with its `llm` model references rewritten; the same object when none changed. */
  config: RuntimeConfig
  /** The effective configuration with its `llm` section rewritten; the same object when none changed. */
  effective: JsonObject
  /** The admin overrides with their `llm` section rewritten; the same object when none changed. */
  overrides: JsonObject
  /**
   * Replacement ID for one `provider/model` reference, resolved through the
   * type of the named provider (`migrate_provider_model_reference`). Used
   * for references outside the configuration: the model saved in the
   * short-term snapshot, the default model a provider is registered with.
   */
  migrateModelReference(providerName: string, modelId: string): string
  /**
   * Rewrites the model references of a runtime model configuration record
   * in place (`model_runtime_config.json`); returns whether anything changed.
   */
  migrateRuntimeModelConfig(raw: JsonObject): boolean
  /**
   * Rewrites the admin override file and the runtime model configuration
   * file so the migration survives restarts whose values are read from
   * them. Values inherited from the environment are not written anywhere;
   * they stay effective through the in-memory migration. Never throws.
   */
  persist(options: { inherited: JsonObject }): {
    adminConfig: boolean
    runtimeModelConfig: boolean
  }
}

/** Replacement ID for a legacy provider type / model ID pair. */
export function migrateModelId(providerType: string, modelId: string): string {
  if (!providerType || !modelId) return modelId
  return LEGACY_MODEL_ALIASES[providerType]?.[modelId] ?? modelId
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Splits a `provider/model` fallback entry at its first slash. */
function splitFallback(entry: string): { name: string; model: string } | null {
  const separator = entry.indexOf('/')
  if (separator <= 0 || separator === entry.length - 1) return null
  return { name: entry.slice(0, separator), model: entry.slice(separator + 1) }
}

interface ResolvedProviders {
  /** type of every provider the configuration resolves, by name */
  types: Record<string, string>
  migrateModelReference(providerName: string, modelId: string): string
}

function providerType(name: string, types: Record<string, string>): string {
  if (!name) return ''
  const known = types[name]
  if (known) return known
  // A provider name may equal its type when the flat key fields are used
  // without a named entry, for example when the API key is missing.
  return name in LEGACY_MODEL_ALIASES ? name : ''
}

function resolveProviders(
  config: RuntimeConfig,
  llm: JsonObject,
  env: NodeJS.ProcessEnv,
): ResolvedProviders {
  const types: Record<string, string> = {}
  const providersFile = text(llm['providers_file']) || config.llm.providersFile
  for (const spec of loadExternalProviders(env, providersFile)) types[spec.name] = spec.type
  for (const raw of Array.isArray(llm['managed_providers']) ? llm['managed_providers'] : []) {
    if (!isRecord(raw)) continue
    const name = text(raw['name']) || text(raw['type'])
    if (name) types[name] = text(raw['type']) || name
  }
  return {
    types,
    migrateModelReference: (providerName, modelId) =>
      migrateModelId(providerType(providerName, types), modelId),
  }
}

/** Rewrites the fallback entries; a new list only when an entry changed. */
function migrateFallbacks(
  entries: readonly unknown[],
  migrateModelReference: (providerName: string, modelId: string) => string,
  onChange: (change: { provider: string; old: string; new: string }) => void,
): unknown[] | null {
  let changed = false
  const next = entries.map((entry) => {
    if (typeof entry !== 'string') return entry
    const parts = splitFallback(entry)
    if (!parts) return entry
    const model = migrateModelReference(parts.name, parts.model)
    if (model === parts.model) return entry
    changed = true
    onChange({ provider: parts.name, old: parts.model, new: model })
    return `${parts.name}/${model}`
  })
  return changed ? next : null
}

/**
 * Rewrites the model references of one `llm` record in place and reports
 * what changed (`migrate_model_configuration`). `defaults` name the
 * providers when the record does not, as an admin override that only sets a
 * model inherits the provider.
 */
function migrateLlmSection(
  llm: JsonObject,
  providers: ResolvedProviders,
  defaults: { defaultProvider?: string; summaryProvider?: string; visionProvider?: string } = {},
): ModelMigration[] {
  const changes: ModelMigration[] = []
  const rewrite = (scope: ModelMigrationScope, provider: string, key: string): void => {
    const value = llm[key]
    if (typeof value !== 'string') return
    const next = providers.migrateModelReference(provider, value)
    if (next === value) return
    changes.push({ scope, provider, old: value, new: next })
    llm[key] = next
  }

  const managed = llm['managed_providers']
  if (Array.isArray(managed)) {
    llm['managed_providers'] = managed.map((raw) => {
      if (!isRecord(raw) || typeof raw['default_model'] !== 'string') return raw
      const name = text(raw['name']) || text(raw['type'])
      const next = migrateModelId(text(raw['type']) || name, raw['default_model'])
      if (next === raw['default_model']) return raw
      changes.push({ scope: 'provider', provider: name, old: raw['default_model'], new: next })
      return { ...raw, default_model: next }
    })
  }

  const defaultProvider = text(llm['default_provider']) || defaults.defaultProvider || ''
  rewrite('default', defaultProvider, 'default_model')
  rewrite(
    'summary',
    text(llm['summary_provider']) || defaults.summaryProvider || defaultProvider,
    'summary_model',
  )
  const visionProvider = text(llm['vision_provider']) || defaults.visionProvider || ''
  if (visionProvider && llm['vision_model']) rewrite('vision', visionProvider, 'vision_model')

  const fallbacks = llm['fallbacks']
  if (Array.isArray(fallbacks)) {
    const migrated = migrateFallbacks(fallbacks, providers.migrateModelReference, (change) => {
      changes.push({ scope: 'fallback', ...change })
    })
    if (migrated !== null) llm['fallbacks'] = migrated
  }
  return changes
}

/**
 * Rewrites the model references of a runtime model configuration record
 * (`model_runtime_config.json`) in place: the summary and vision models,
 * the fallbacks and the saved default model. Their provider is the one
 * saved next to them, or else the one the configuration names.
 */
function rewriteRuntimeModelConfig(
  raw: JsonObject,
  llm: JsonObject,
  migrateModelReference: (providerName: string, modelId: string) => string,
): boolean {
  let changed = false
  const defaultProvider = text(llm['default_provider'])
  for (const key of ['summary', 'vision'] as const) {
    const section = raw[key]
    if (!isRecord(section) || typeof section['model'] !== 'string') continue
    const fallbackProvider =
      key === 'summary'
        ? text(llm['summary_provider']) || defaultProvider
        : text(llm['vision_provider'])
    const provider = text(section['provider']) || fallbackProvider
    const next = migrateModelReference(provider, section['model'])
    if (next !== section['model']) {
      section['model'] = next
      changed = true
    }
  }
  if (text(raw['provider']) && typeof raw['model'] === 'string') {
    const next = migrateModelReference(text(raw['provider']), raw['model'])
    if (next !== raw['model']) {
      raw['model'] = next
      changed = true
    }
  }
  const fallbacks = raw['fallbacks']
  if (Array.isArray(fallbacks)) {
    const migrated = migrateFallbacks(fallbacks, migrateModelReference, () => {})
    if (migrated !== null) {
      raw['fallbacks'] = migrated
      changed = true
    }
  }
  return changed
}

/**
 * Rewrites the legacy model references of a loaded configuration without
 * modifying its arguments (`migrate_model_configuration`).
 *
 * `effective` is the merged configuration and `options.overrides`, when
 * given, the admin overrides it was merged from. Values inherited from the
 * environment cannot be written back; they stay effective through the
 * returned objects.
 */
export function migrateLegacyModelIds(
  config: RuntimeConfig,
  effective: JsonObject,
  options: { overrides?: JsonObject; env?: NodeJS.ProcessEnv } = {},
): LegacyModelMigrationPlan {
  const rawLlm = isRecord(effective['llm']) ? effective['llm'] : {}
  const providers = resolveProviders(config, rawLlm, options.env ?? process.env)

  const llm: JsonObject = { ...rawLlm }
  const changes = migrateLlmSection(llm, providers)
  const nextEffective = changes.length > 0 ? { ...effective, llm } : effective

  const configLlm: JsonObject = {
    default_provider: config.llm.defaultProvider,
    default_model: config.llm.defaultModel,
    summary_provider: config.llm.summaryProvider,
    summary_model: config.llm.summaryModel,
    vision_provider: config.llm.visionProvider,
    vision_model: config.llm.visionModel,
    fallbacks: [...config.llm.fallbacks],
  }
  const nextConfig =
    migrateLlmSection(configLlm, providers).length > 0
      ? {
          ...config,
          llm: {
            ...config.llm,
            defaultModel: text(configLlm['default_model']),
            summaryModel: text(configLlm['summary_model']),
            visionModel: text(configLlm['vision_model']),
            fallbacks: configLlm['fallbacks'] as string[],
          },
        }
      : config

  const rawOverrides = options.overrides
  let nextOverrides: JsonObject = rawOverrides ?? {}
  if (rawOverrides && isRecord(rawOverrides['llm'])) {
    const overrideLlm: JsonObject = { ...rawOverrides['llm'] }
    const migrated = migrateLlmSection(overrideLlm, providers, {
      defaultProvider: text(rawLlm['default_provider']),
      summaryProvider: text(rawLlm['summary_provider']),
      visionProvider: text(rawLlm['vision_provider']),
    })
    if (migrated.length > 0) nextOverrides = { ...rawOverrides, llm: overrideLlm }
  }

  const migrateRuntimeModelConfig = (raw: JsonObject): boolean =>
    rewriteRuntimeModelConfig(raw, llm, providers.migrateModelReference)

  const persist = (options: {
    inherited: JsonObject
  }): ReturnType<LegacyModelMigrationPlan['persist']> => {
    const result = { adminConfig: false, runtimeModelConfig: false }
    const inheritedLlm = isRecord(options.inherited['llm']) ? options.inherited['llm'] : {}

    const adminPath = config.admin.configFile
    if (adminPath && existsSync(adminPath)) {
      try {
        const stored = loadAdminOverrides(adminPath)
        if (isRecord(stored['llm'])) {
          const view: JsonObject = { ...stored['llm'] }
          const migrated = migrateLlmSection(view, providers, {
            defaultProvider: text(inheritedLlm['default_provider']),
            summaryProvider: text(inheritedLlm['summary_provider']),
            visionProvider: text(inheritedLlm['vision_provider']),
          })
          if (migrated.length > 0) {
            writeAdminOverrides(
              adminPath,
              sparseAdminOverrides({ ...stored, llm: view }, options.inherited),
            )
            result.adminConfig = true
          }
        }
      } catch (err) {
        // Unwritable or unreadable: the in-memory migration still applies.
        log.warn(`Could not persist migrated model configuration to ${adminPath}:`, err)
      }
    }

    const runtimePath = text(llm['runtime_config_file']) || config.llm.runtimeConfigFile
    if (runtimePath && existsSync(runtimePath)) {
      let raw: unknown
      try {
        raw = JSON.parse(readFileSync(runtimePath, 'utf8')) as unknown
      } catch (err) {
        // Unreadable or malformed: it is ignored at start-up anyway.
        log.warn(`Could not read runtime model configuration ${runtimePath}:`, err)
        return result
      }
      try {
        if (isRecord(raw) && migrateRuntimeModelConfig(raw)) {
          writeFileAtomic(runtimePath, `${JSON.stringify(raw, null, 2)}\n`)
          result.runtimeModelConfig = true
        }
      } catch (err) {
        // Unwritable: the in-memory migration still applies.
        log.warn(`Could not persist migrated runtime model configuration ${runtimePath}:`, err)
      }
    }
    return result
  }

  return {
    changes,
    config: nextConfig,
    effective: nextEffective,
    overrides: nextOverrides,
    migrateModelReference: providers.migrateModelReference,
    migrateRuntimeModelConfig,
    persist,
  }
}
