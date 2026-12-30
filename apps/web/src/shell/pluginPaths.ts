export interface ParsedPluginPath {
  readonly slug: string
  readonly subpath: string
}

const VALID_PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

/** Derives the canonical route slug owned by a plugin ID (e.g. `builtin:im` -> `im`). */
export function pluginSlugFromId(pluginId: string): string {
  const colonIdx = pluginId.lastIndexOf(':')
  const raw = colonIdx >= 0 ? pluginId.slice(colonIdx + 1) : pluginId
  return raw.trim().toLowerCase()
}

/**
 * Validates that a plugin's route pattern stays strictly under `/admin/p/<slug>`
 * or `/p/<slug>` for its own slug (blocking wildcard or cross-plugin hijacking).
 */
export function validatePluginRoutePattern(
  surface: 'admin' | 'public',
  pluginId: string,
  pathPattern: string,
): { ok: true } | { ok: false; reason: string } {
  const expectedPrefix = surface === 'admin' ? '/admin/p/' : '/p/'
  if (typeof pathPattern !== 'string' || !pathPattern.startsWith(expectedPrefix)) {
    return { ok: false, reason: `Route pattern "${pathPattern}" must start with ${expectedPrefix}` }
  }
  const rest = pathPattern.slice(expectedPrefix.length)
  const firstSegment = rest.split('/')[0] ?? ''
  if (!firstSegment || !VALID_PLUGIN_SLUG_RE.test(firstSegment)) {
    return {
      ok: false,
      reason: `Route pattern "${pathPattern}" must begin with a concrete plugin slug segment`,
    }
  }
  const expectedSlug = pluginSlugFromId(pluginId)
  if (expectedSlug && firstSegment !== expectedSlug) {
    return {
      ok: false,
      reason: `Plugin "${pluginId}" may only register routes under ${expectedPrefix}${expectedSlug}, not "${pathPattern}"`,
    }
  }
  return { ok: true }
}

/**
 * Extracts `/admin/p/<slug>[/<subpath>]` from a browser pathname.
 */
export function parseAdminPluginPath(pathname: string): ParsedPluginPath | null {
  const match = /^\/admin\/p\/([^/]+)(?:\/(.*))?$/.exec(pathname)
  if (!match) return null
  const slug = safeDecodeSegment(match[1]!)
  if (!slug) return null
  const subpath = match[2] ? `/${match[2]}` : '/'
  return { slug, subpath }
}

/**
 * Extracts `/p/<slug>[/<subpath>]` from a browser pathname.
 */
export function parsePublicPluginPath(pathname: string): ParsedPluginPath | null {
  const match = /^\/p\/([^/]+)(?:\/(.*))?$/.exec(pathname)
  if (!match) return null
  const slug = safeDecodeSegment(match[1]!)
  if (!slug) return null
  const subpath = match[2] ? `/${match[2]}` : '/'
  return { slug, subpath }
}

/**
 * Matches a plugin route pattern supporting static segments, `:param`, and trailing `*`.
 */
export function matchPluginRoutePattern(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const norm = (value: string) => {
    const clean = value.trim()
    if (!clean || clean === '/') return []
    return clean
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean)
  }
  const patternParts = norm(pattern)
  const pathParts = norm(pathname)
  const params: Record<string, string> = {}

  for (let i = 0; i < patternParts.length; i += 1) {
    const seg = patternParts[i]!
    if (seg === '*') {
      params['*'] = pathParts.slice(i).join('/')
      return params
    }
    const actual = pathParts[i]
    if (actual === undefined) return null
    if (seg.startsWith(':')) {
      const decoded = safeDecodeSegment(actual)
      if (decoded === null) return null
      params[seg.slice(1)] = decoded
      continue
    }
    if (seg !== actual) return null
  }
  return pathParts.length === patternParts.length ? params : null
}
