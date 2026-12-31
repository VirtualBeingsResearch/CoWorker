import { PluginHostError, type Dispose } from '@coworker/plugin-sdk'
import type {
  PluginHttpMethod,
  PluginHttpRoute,
  PluginRouteContext,
} from '@coworker/server-contracts'

interface CompiledSegment {
  readonly kind: 'static' | 'param' | 'wildcard'
  readonly value: string
}

interface RegisteredRoute {
  readonly id: number
  readonly pluginId: string
  readonly method: PluginHttpMethod
  readonly normalizedPath: string
  readonly structuralKey: string
  readonly segments: readonly CompiledSegment[]
  readonly staticCount: number
  readonly hasWildcard: boolean
  readonly allowBeforeSetup: boolean
  readonly handler: PluginHttpRoute['handler']
}

function normalizePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed.startsWith('/')) {
    throw new PluginHostError('invalid_route', `Plugin route path must start with "/": ${rawPath}`)
  }
  if (trimmed.length > 1 && trimmed.endsWith('/') && !trimmed.endsWith('/*')) {
    return trimmed.slice(0, -1)
  }
  return trimmed
}

function compilePattern(normalized: string): {
  segments: CompiledSegment[]
  staticCount: number
  hasWildcard: boolean
  structuralKey: string
} {
  if (normalized === '/') {
    return { segments: [], staticCount: 0, hasWildcard: false, structuralKey: '/' }
  }
  const parts = normalized.slice(1).split('/')
  const segments: CompiledSegment[] = []
  const structuralParts: string[] = []
  let staticCount = 0
  let hasWildcard = false

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!
    if (!part) {
      throw new PluginHostError('invalid_route', `Empty segment in route path: ${normalized}`)
    }
    if (part === '.' || part === '..') {
      throw new PluginHostError(
        'invalid_route',
        `Dot segment "${part}" is not allowed in route path: ${normalized}`,
      )
    }
    if (part === '*') {
      if (i !== parts.length - 1) {
        throw new PluginHostError(
          'invalid_route',
          `Wildcard "*" is only allowed as the final segment: ${normalized}`,
        )
      }
      if (i === 0) {
        throw new PluginHostError(
          'invalid_route',
          `Root wildcard "/*" is not permitted; register under a plugin prefix: ${normalized}`,
        )
      }
      hasWildcard = true
      segments.push({ kind: 'wildcard', value: '*' })
      structuralParts.push('*')
      continue
    }
    if (part.startsWith(':')) {
      const name = part.slice(1)
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new PluginHostError(
          'invalid_route',
          `Invalid route parameter "${part}" in ${normalized}`,
        )
      }
      segments.push({ kind: 'param', value: name })
      structuralParts.push(':param')
      continue
    }
    staticCount += 1
    segments.push({ kind: 'static', value: part })
    structuralParts.push(part)
  }

  return {
    segments,
    staticCount,
    hasWildcard,
    structuralKey: `/${structuralParts.join('/')}`,
  }
}

function prefixSegments(prefix: string): string[] {
  const trimmed = prefix.trim()
  const clean = trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
  if (!clean || clean === '/') return []
  return clean.slice(1).split('/').filter(Boolean)
}

/**
 * Returns true if a compiled route pattern can match ANY pathname under
 * `prefixSegs` (including via `:param` or trailing `*` segments).
 * The root prefix `/` (`prefixSegs = []`) reserves exact `/` only.
 */
function routeOverlapsPrefix(
  compiled: { segments: readonly CompiledSegment[]; hasWildcard: boolean },
  prefixSegs: readonly string[],
): boolean {
  if (prefixSegs.length === 0) {
    return compiled.segments.length === 0
  }
  const limit = Math.min(compiled.segments.length, prefixSegs.length)
  for (let i = 0; i < limit; i += 1) {
    const seg = compiled.segments[i]!
    if (seg.kind === 'wildcard') return true
    if (seg.kind === 'static' && seg.value !== prefixSegs[i]) return false
  }
  if (compiled.hasWildcard) return true
  return compiled.segments.length >= prefixSegs.length
}

/**
 * Returns true only when EVERY pathname matched by `compiled` lies strictly
 * inside `prefixSegs` (all leading prefix segments are matching static literals).
 */
function routeContainedInPrefix(
  compiled: { segments: readonly CompiledSegment[]; hasWildcard: boolean },
  prefixSegs: readonly string[],
): boolean {
  if (prefixSegs.length === 0) {
    return compiled.segments.length === 0
  }
  if (compiled.segments.length < prefixSegs.length) return false
  for (let i = 0; i < prefixSegs.length; i += 1) {
    const seg = compiled.segments[i]!
    if (seg.kind !== 'static' || seg.value !== prefixSegs[i]) return false
  }
  return true
}

function matchRoute(
  route: RegisteredRoute,
  method: string,
  pathSegments: readonly string[],
): Record<string, string> | null {
  if (route.method !== 'ALL' && route.method !== method) {
    return null
  }
  if (!route.hasWildcard && pathSegments.length !== route.segments.length) {
    return null
  }
  if (route.hasWildcard && pathSegments.length < route.segments.length - 1) {
    return null
  }
  const params: Record<string, string> = {}
  for (let i = 0; i < route.segments.length; i += 1) {
    const seg = route.segments[i]!
    if (seg.kind === 'wildcard') {
      params['*'] = pathSegments.slice(i).map(safeDecode).join('/')
      return params
    }
    const actual = pathSegments[i]
    if (actual === undefined) return null
    if (seg.kind === 'static') {
      if (actual !== seg.value) return null
    } else {
      params[seg.value] = safeDecode(actual)
    }
  }
  return params
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function splitPathname(pathname: string): string[] {
  const clean = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (!clean || clean === '/') return []
  return clean.slice(1).split('/')
}

export interface ReservedRouteOwnerRule {
  /** Path prefix reserved exclusively for `ownerPluginId` (e.g. `'/v1'`, `'/relay'`, `'/tunnel'`). */
  readonly prefix: string
  /** The sole plugin ID permitted to register routes under `prefix`. */
  readonly ownerPluginId: string
  /** Optional HTTP method whitelist under `prefix`; omit to permit any method. */
  readonly methods?: readonly PluginHttpMethod[]
}

export interface PluginHttpDispatcherOptions {
  readonly reservedPrefixes?: readonly string[]
  readonly reservedOwners?: readonly ReservedRouteOwnerRule[]
}

export interface PluginDispatchExtras {
  readonly pathname?: string
  readonly remoteAddress?: string
  readonly audit?: PluginRouteContext['audit']
}

/**
 * Dynamic, reversible HTTP route table mounted inside Hono. Because Hono does
 * not support removing individual compiled routes, plugins register here so
 * unloading a plugin removes its routes immediately with zero leaks.
 */
export class PluginHttpDispatcher {
  private readonly routes: RegisteredRoute[] = []
  private readonly reservedPrefixes: readonly string[]
  private readonly reservedOwners: readonly ReservedRouteOwnerRule[]
  private nextId = 1

  constructor(options: PluginHttpDispatcherOptions = {}) {
    this.reservedPrefixes = options.reservedPrefixes ?? []
    this.reservedOwners = options.reservedOwners ?? []
  }

  get size(): number {
    return this.routes.length
  }

  register(pluginId: string, route: PluginHttpRoute): Dispose {
    const normalizedPath = normalizePath(route.path)
    const method = route.method.toUpperCase() as PluginHttpMethod
    const compiled = compilePattern(normalizedPath)

    const ruleAuthorizes = (rule: ReservedRouteOwnerRule): boolean =>
      routeContainedInPrefix(compiled, prefixSegments(rule.prefix)) &&
      rule.ownerPluginId === pluginId &&
      (!rule.methods || rule.methods.includes(method))

    const overlappingOwners = this.reservedOwners
      .map((rule) => ({ rule, depth: prefixSegments(rule.prefix).length }))
      .filter(({ rule }) => routeOverlapsPrefix(compiled, prefixSegments(rule.prefix)))

    if (overlappingOwners.length > 0) {
      const maxOwnerDepth = Math.max(...overlappingOwners.map((entry) => entry.depth))
      const topOwnerRules = overlappingOwners
        .filter((entry) => entry.depth === maxOwnerDepth)
        .map((entry) => entry.rule)
      if (!topOwnerRules.some(ruleAuthorizes)) {
        const owners = [...new Set(topOwnerRules.map((r) => r.ownerPluginId))].join(', ')
        throw new PluginHostError(
          'reserved_route',
          `Route ${method} "${normalizedPath}" from plugin "${pluginId}" is reserved exclusively for owner(s): ${owners}`,
        )
      }
    }

    for (const prefix of this.reservedPrefixes) {
      const pSegs = prefixSegments(prefix)
      if (!routeOverlapsPrefix(compiled, pSegs)) continue
      const overriddenByOwner = overlappingOwners.some(
        ({ rule, depth }) => depth >= pSegs.length && ruleAuthorizes(rule),
      )
      if (!overriddenByOwner) {
        throw new PluginHostError(
          'reserved_route',
          `Plugin "${pluginId}" cannot register reserved path "${normalizedPath}"`,
        )
      }
    }
    const duplicate = this.routes.find(
      (existing) =>
        existing.structuralKey === compiled.structuralKey &&
        (existing.method === method || existing.method === 'ALL' || method === 'ALL'),
    )
    if (duplicate) {
      throw new PluginHostError(
        'duplicate_route',
        `Route ${method} ${normalizedPath} from plugin "${pluginId}" conflicts with plugin "${duplicate.pluginId}"`,
      )
    }

    const entry: RegisteredRoute = {
      id: this.nextId++,
      pluginId,
      method,
      normalizedPath,
      structuralKey: compiled.structuralKey,
      segments: compiled.segments,
      staticCount: compiled.staticCount,
      hasWildcard: compiled.hasWildcard,
      allowBeforeSetup: Boolean(route.allowBeforeSetup),
      handler: route.handler,
    }
    this.routes.push(entry)
    this.sortRoutes()

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const idx = this.routes.findIndex((item) => item.id === entry.id)
      if (idx >= 0) {
        this.routes.splice(idx, 1)
      }
    }
  }

  isAllowedBeforeSetup(method: string, pathname: string): boolean {
    const upperMethod = method.toUpperCase()
    const pathSegments = splitPathname(pathname)
    for (const route of this.routes) {
      if (!route.allowBeforeSetup) continue
      if (matchRoute(route, upperMethod, pathSegments) !== null) {
        return true
      }
    }
    return false
  }

  async dispatch(request: Request, extras: PluginDispatchExtras = {}): Promise<Response | null> {
    const url = new URL(request.url)
    const pathname = extras.pathname ?? url.pathname
    const upperMethod = request.method.toUpperCase()
    const pathSegments = splitPathname(pathname)

    for (const route of this.routes) {
      const params = matchRoute(route, upperMethod, pathSegments)
      if (params === null) continue
      const context: PluginRouteContext = {
        request,
        params: Object.freeze(params),
        url,
        query: url.searchParams,
        ...(extras.remoteAddress ? { remoteAddress: extras.remoteAddress } : {}),
        ...(extras.audit ? { audit: extras.audit } : {}),
      }
      return await route.handler(context)
    }
    return null
  }

  listRoutes(): Array<{
    pluginId: string
    method: PluginHttpMethod
    path: string
    allowBeforeSetup: boolean
  }> {
    return this.routes.map((route) => ({
      pluginId: route.pluginId,
      method: route.method,
      path: route.normalizedPath,
      allowBeforeSetup: route.allowBeforeSetup,
    }))
  }

  private sortRoutes(): void {
    this.routes.sort((a, b) => {
      if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1
      if (a.staticCount !== b.staticCount) return b.staticCount - a.staticCount
      if (a.segments.length !== b.segments.length) return b.segments.length - a.segments.length
      if (a.method !== b.method) {
        if (a.method === 'ALL') return 1
        if (b.method === 'ALL') return -1
      }
      return a.id - b.id
    })
  }
}
