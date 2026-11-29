import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export type JsonObject = Record<string, unknown>

const LEGACY_WECOM_FLAT_FIELDS = ['enabled', 'bot_id', 'secret', 'ws_url'] as const
const ATOMIC_BOT_MAP_PATHS = new Set(['wecom.bots', 'telegram.bots', 'api.communication_tokens'])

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

function mergeLegacyDefaultWecom(flat: JsonObject, entry: JsonObject): JsonObject {
  const merged: JsonObject = { ...flat }
  for (const [k, v] of Object.entries(entry)) {
    if (
      (LEGACY_WECOM_FLAT_FIELDS as readonly string[]).includes(k) &&
      (v === '' || v === null || v === undefined)
    ) {
      continue
    }
    merged[k] = v
  }
  return merged
}

function reconcileWecomLayers(merged: JsonObject, overrides: JsonObject): JsonObject {
  const mergedBots = merged['bots']
  const overrideBots = overrides['bots']
  if (!isPlainObject(mergedBots) || !isPlainObject(overrideBots)) {
    return merged
  }
  const flat: JsonObject = {}
  for (const key of LEGACY_WECOM_FLAT_FIELDS) {
    if (key in merged) {
      flat[key] = merged[key]
      delete merged[key]
    }
  }
  if (!('default' in overrideBots)) {
    delete mergedBots['default']
  } else if (Object.keys(flat).length > 0 && isPlainObject(mergedBots['default'])) {
    mergedBots['default'] = mergeLegacyDefaultWecom(flat, mergedBots['default'])
  }
  return merged
}

/**
 * Deep-merge a base config dict with an admin override layer, reconciling legacy
 * flat WeCom fields when explicit `wecom.bots` are managed (matching Python's `merge_config_layers`).
 */
export function mergeConfigLayers(base: JsonObject, overrides: JsonObject): JsonObject {
  const merged = deepMerge(base, overrides)
  if (isPlainObject(merged['wecom']) && isPlainObject(overrides['wecom'])) {
    merged['wecom'] = reconcileWecomLayers(merged['wecom'], overrides['wecom'])
  }
  return merged
}

function removeInheritedValues(
  overrides: JsonObject,
  inherited: JsonObject,
  prefix = '',
): JsonObject {
  const sparse: JsonObject = {}
  for (const [key, value] of Object.entries(overrides)) {
    const dotPath = prefix ? `${prefix}.${key}` : key
    const inheritedValue = inherited[key]
    if (
      isPlainObject(value) &&
      isPlainObject(inheritedValue) &&
      !ATOMIC_BOT_MAP_PATHS.has(dotPath)
    ) {
      const nested = removeInheritedValues(value, inheritedValue, dotPath)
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
 * Strip keys whose value equals the inherited config (except whole-map bot/token tables),
 * matching Python's `sparse_admin_overrides`.
 */
export function sparseAdminOverrides(overrides: JsonObject, inherited: JsonObject): JsonObject {
  return removeInheritedValues(overrides, inherited)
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
