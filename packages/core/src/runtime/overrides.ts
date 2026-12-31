import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export type JsonObject = Record<string, unknown>

/**
 * Core-fixed map paths whose whole value is replaced instead of deep-merged
 * when an admin patch lands. Legacy channel maps and plugin atomic tables are
 * added dynamically by the assembly layer (see `ConfigLayerOptions`).
 */
export const CORE_ATOMIC_MAP_PATHS: ReadonlySet<string> = new Set([
  'api.communication_tokens',
  'channel_access',
])

/**
 * One legacy section reconciler, run after a merge when the override layer
 * touched the section. The channel-specific reconcilers live with the legacy
 * config bridges (`LegacyConfigBridge`), not in core.
 */
export interface ConfigLayerReconciler {
  /** Top-level config section the reconciler owns (e.g. `wecom`). */
  readonly section: string
  readonly reconcile: (mergedSection: JsonObject, overridesSection: JsonObject) => JsonObject
}

/** Dynamic knobs of a config-layer merge (`mergeConfigLayers`). */
export interface ConfigLayerOptions {
  /** Map paths replaced as whole tables instead of deep-merged. */
  readonly atomicMapPaths?: ReadonlySet<string>
  /** Legacy reconcilers appended after the plain merge. */
  readonly reconcilers?: readonly ConfigLayerReconciler[]
}

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqualJson(v, b[i]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    return keysA.every(
      (k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]),
    )
  }
  return false
}

export function deepMerge(base: JsonObject, patch: JsonObject): JsonObject {
  const out: JsonObject = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    const prev = out[k]
    if (isPlainObject(prev) && isPlainObject(v)) {
      out[k] = deepMerge(prev, v)
    } else {
      out[k] = v
    }
  }
  return out
}

/**
 * Deep-merge a base config dict with an admin override layer. Legacy sections
 * registered through `options.reconcilers` are reconciled when the override
 * layer touches them (matching Python's `merge_config_layers`).
 */
export function mergeConfigLayers(
  base: JsonObject,
  overrides: JsonObject,
  options?: ConfigLayerOptions,
): JsonObject {
  const merged = deepMerge(base, overrides)
  for (const reconciler of options?.reconcilers ?? []) {
    const mergedSection = merged[reconciler.section]
    const overridesSection = overrides[reconciler.section]
    if (isPlainObject(mergedSection) && isPlainObject(overridesSection)) {
      merged[reconciler.section] = reconciler.reconcile(mergedSection, overridesSection)
    }
  }
  return merged
}

function removeInheritedValues(
  overrides: JsonObject,
  inherited: JsonObject,
  atomicMapPaths: ReadonlySet<string>,
  prefix = '',
): JsonObject {
  const sparse: JsonObject = {}
  for (const [key, value] of Object.entries(overrides)) {
    const dotPath = prefix ? `${prefix}.${key}` : key
    const inheritedValue = inherited[key]
    if (isPlainObject(value) && isPlainObject(inheritedValue) && !atomicMapPaths.has(dotPath)) {
      const nested = removeInheritedValues(value, inheritedValue, atomicMapPaths, dotPath)
      if (Object.keys(nested).length > 0) {
        sparse[key] = nested
      }
    } else if (!(key in inherited) || !deepEqualJson(value, inheritedValue)) {
      sparse[key] = value
    }
  }
  return sparse
}

/**
 * Strip keys whose value equals the inherited config, keeping whole-map tables
 * (`atomicMapPaths`, defaulting to the core-fixed set) so deletions survive,
 * matching Python's `sparse_admin_overrides`.
 */
export function sparseAdminOverrides(
  overrides: JsonObject,
  inherited: JsonObject,
  atomicMapPaths: ReadonlySet<string> = CORE_ATOMIC_MAP_PATHS,
): JsonObject {
  return removeInheritedValues(overrides, inherited, atomicMapPaths)
}

export function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(path.resolve(filePath))
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

export function writeAdminOverrides(filePath: string, overrides: JsonObject): void {
  writeFileAtomic(filePath, `${JSON.stringify(overrides, null, 2)}\n`)
}

export function loadAdminOverrides(dataDirOrPath: string): JsonObject {
  const candidates = dataDirOrPath.toLowerCase().endsWith('.json')
    ? [dataDirOrPath]
    : [
        path.join(dataDirOrPath, 'admin_config.json'),
        path.join(dataDirOrPath, 'admin_overrides.json'),
      ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      if (isPlainObject(parsed)) return parsed
    } catch {
      continue
    }
  }
  return {}
}

export function saveAdminOverrides(dataDirOrPath: string, overrides: JsonObject): string {
  const filePath = dataDirOrPath.toLowerCase().endsWith('.json')
    ? dataDirOrPath
    : path.join(dataDirOrPath, 'admin_config.json')
  writeAdminOverrides(filePath, overrides)
  return filePath
}
