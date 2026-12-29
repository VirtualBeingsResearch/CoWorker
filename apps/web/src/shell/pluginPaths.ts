export interface ParsedPluginPath {
  readonly slug: string
  readonly subpath: string
}

/**
 * Extracts `/admin/p/<slug>[/<subpath>]` from a browser pathname.
 */
export function parseAdminPluginPath(pathname: string): ParsedPluginPath | null {
  const match = /^\/admin\/p\/([^/]+)(?:\/(.*))?$/.exec(pathname)
  if (!match) return null
  const slug = decodeURIComponent(match[1]!)
  const subpath = match[2] ? `/${match[2]}` : '/'
  return slug ? { slug, subpath } : null
}

/**
 * Extracts `/p/<slug>[/<subpath>]` from a browser pathname.
 */
export function parsePublicPluginPath(pathname: string): ParsedPluginPath | null {
  const match = /^\/p\/([^/]+)(?:\/(.*))?$/.exec(pathname)
  if (!match) return null
  const slug = decodeURIComponent(match[1]!)
  const subpath = match[2] ? `/${match[2]}` : '/'
  return slug ? { slug, subpath } : null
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
      params[seg.slice(1)] = decodeURIComponent(actual)
      continue
    }
    if (seg !== actual) return null
  }
  return pathParts.length === patternParts.length ? params : null
}
