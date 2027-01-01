import { parsePublicPluginPath } from './pluginPaths.ts'

const MAX_DISPLAY_PATH_LENGTH = 64
const DISPLAY_PATH_HEAD = 34
const DISPLAY_PATH_TAIL = 22

export function isAdminPathname(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/')
}

export function isKnownPublicPathname(pathname: string): boolean {
  return pathname === '/' || pathname === '/index.html' || Boolean(parsePublicPluginPath(pathname))
}

function stripPathSuffix(raw: string): string {
  const hashIndex = raw.indexOf('#')
  const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw
  const queryIndex = withoutHash.indexOf('?')
  const withoutQuery = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
  if (/^https?:\/\//i.test(withoutQuery)) {
    try {
      return new URL(withoutQuery).pathname
    } catch {
      return withoutQuery
    }
  }
  return withoutQuery
}

export function formatSafePathForDisplay(pathname: string): string {
  const rawPath = stripPathSuffix(pathname)
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    decoded = rawPath
  }
  if (!decoded) return '/'
  if (decoded.length <= MAX_DISPLAY_PATH_LENGTH) return decoded
  return `${decoded.slice(0, DISPLAY_PATH_HEAD)}…${decoded.slice(-DISPLAY_PATH_TAIL)}`
}

function diagnosticText(error: unknown): string {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; message?: unknown }
    const name = typeof record.name === 'string' ? record.name : ''
    const message = typeof record.message === 'string' ? record.message : ''
    return `${name} ${message}`.trim()
  }
  return ''
}

export function isChunkLoadError(error: unknown): boolean {
  return /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(
    diagnosticText(error),
  )
}
