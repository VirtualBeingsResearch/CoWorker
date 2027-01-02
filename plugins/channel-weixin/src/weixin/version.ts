import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getLogger } from '@coworker/logging'
import { trWeixin as tr } from '../i18n.js'

const log = getLogger('plugin.channel-weixin.version')

/** The package whose `version` is the product version (Python `coworker.version.__version__`). */
const WORKSPACE_PACKAGE_NAME = '@coworker/workspace'
/**
 * How many directories up to look for it. Both layouts are four levels below
 * the root: `plugins/channel-weixin/src/weixin/` when run from source and
 * `plugins/channel-weixin/dist/weixin/` when compiled.
 */
const MAX_SEARCH_DEPTH = 8

/**
 * Used only when the workspace `package.json` cannot be found, for example
 * when the package was copied out of the repository.
 */
export const FALLBACK_WORKSPACE_VERSION = '0.4.9'

/**
 * The Weixin client version sent in `iLink-App-ClientVersion`, packed the way
 * Python's `_client_version` does it: `major << 16 | minor << 8 | patch`, each
 * part taken from the digits of its segment and cut to a byte.
 */
export function weixinClientVersion(version: string): number {
  const parts = version.split('.', 3)
  const numbers: number[] = []
  for (const part of parts.slice(0, 3)) {
    const digits = [...part].filter((ch) => ch >= '0' && ch <= '9').join('')
    numbers.push((Number(digits || '0') & 0xff) >>> 0)
  }
  const [major = 0, minor = 0, patch = 0] = numbers
  return ((major << 16) | (minor << 8) | patch) >>> 0
}

/**
 * The product version from the workspace root's `package.json`, found by
 * walking up from `startDir`; `null` when there is none.
 */
export function findWorkspaceVersion(startDir: string): string | null {
  let dir = path.resolve(startDir)
  for (let depth = 0; depth < MAX_SEARCH_DEPTH; depth += 1) {
    try {
      const candidate = path.join(dir, 'package.json')
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as {
          name?: unknown
          version?: unknown
        }
        if (parsed?.name === WORKSPACE_PACKAGE_NAME && typeof parsed.version === 'string') {
          const version = parsed.version.trim()
          if (version) return version
        }
      }
    } catch {
      // Unreadable or not JSON: keep looking upwards.
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export interface WorkspaceVersionResolution {
  version: string
  /** False when the workspace `package.json` was not found and the fallback is in use. */
  found: boolean
}

/** Resolve the product version for a module located in `startDir`. */
export function resolveWorkspaceVersion(startDir: string): WorkspaceVersionResolution {
  const version = findWorkspaceVersion(startDir)
  if (version !== null) return { version, found: true }
  log.warn(tr('channel.weixin.version_fallback', { fallback: FALLBACK_WORKSPACE_VERSION }))
  return { version: FALLBACK_WORKSPACE_VERSION, found: false }
}

function thisModuleDirectory(): string | null {
  try {
    return path.dirname(fileURLToPath(import.meta.url))
  } catch {
    return null
  }
}

const resolution: WorkspaceVersionResolution = (() => {
  const moduleDir = thisModuleDirectory()
  return moduleDir ? resolveWorkspaceVersion(moduleDir) : resolveWorkspaceVersion(process.cwd())
})()

/** The product version, as the Weixin channel reports it (Python `__version__`). */
export const CHANNEL_VERSION: string = resolution.version

/** The packed client version for the `iLink-App-ClientVersion` header. */
export const CLIENT_VERSION: number = weixinClientVersion(CHANNEL_VERSION)
