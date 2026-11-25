import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export type JsonObject = Record<string, unknown>

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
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

export function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(path.resolve(filePath))
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

export function loadAdminOverrides(dataDir: string): JsonObject {
  for (const name of ['admin_config.json', 'admin_overrides.json']) {
    const filePath = path.join(dataDir, name)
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

export function saveAdminOverrides(dataDir: string, overrides: JsonObject): string {
  const filePath = path.join(dataDir, 'admin_config.json')
  writeFileAtomic(filePath, JSON.stringify(overrides, null, 2))
  return filePath
}
