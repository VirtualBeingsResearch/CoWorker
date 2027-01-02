import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

export interface ImStoragePaths {
  readonly dataDir: string
  readonly legacy: boolean
}

function hasExistingData(dir: string): boolean {
  try {
    return existsSync(dir) && readdirSync(dir).length > 0
  } catch {
    return false
  }
}

/**
 * Resolves the data root hosting `im/` (identity + SQLite) for both the live
 * plugin runtime and `coworker im <status|doctor>` CLI commands so both entry
 * points inspect the exact same store.
 */
export function resolveImStoragePaths(options: {
  readonly imDataDir?: string
  readonly dataDir?: string
  readonly pluginDataDir?: string
}): ImStoragePaths {
  if (options.imDataDir !== undefined) {
    return { dataDir: options.imDataDir, legacy: false }
  }
  if (options.dataDir !== undefined) {
    const legacyImDir = path.join(options.dataDir, 'im')
    if (hasExistingData(legacyImDir)) {
      return { dataDir: options.dataDir, legacy: true }
    }
    return { dataDir: options.pluginDataDir || options.dataDir, legacy: false }
  }
  return { dataDir: options.pluginDataDir || process.cwd(), legacy: false }
}
