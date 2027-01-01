import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { PluginHostError, type Dispose } from '@coworker/plugin-sdk'
import type {
  PluginHostHttpRoute,
  PluginHostRouteContext,
  PluginHostUpgradeRoute,
} from '@coworker/server-contracts'

type HostRoute = PluginHostHttpRoute | PluginHostUpgradeRoute

interface Registered<T extends HostRoute> {
  readonly id: number
  readonly pluginId: string
  readonly hostSuffix: string
  readonly subdomainPrefix: string
  readonly route: T
}

interface HostMatch {
  readonly host: string
  readonly subdomain: string
}

function normalizeHostHeader(raw: string | null | undefined): string | null {
  if (!raw || raw.includes(',') || !/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(raw)) return null
  const authority = raw.toLowerCase().replace(/:\d+$/u, '').replace(/\.$/u, '')
  if (
    !authority ||
    authority.length > 253 ||
    authority.includes('..') ||
    authority.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    return null
  }
  return authority
}

function normalizeMatcher(route: HostRoute): { hostSuffix: string; subdomainPrefix: string } {
  const hostSuffix = route.hostSuffix.trim().toLowerCase()
  const subdomainPrefix = route.subdomainPrefix?.trim().toLowerCase() ?? ''
  if (
    !hostSuffix.startsWith('.') ||
    hostSuffix.length < 2 ||
    !/^\.[a-z0-9.-]+$/u.test(hostSuffix) ||
    hostSuffix.includes('..') ||
    hostSuffix.endsWith('.') ||
    hostSuffix
      .slice(1)
      .split('.')
      .some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
    (subdomainPrefix && !/^[a-z0-9](?:[a-z0-9-]{0,30})?$/u.test(subdomainPrefix))
  ) {
    throw new PluginHostError('invalid_host_route', `Invalid host matcher: ${route.hostSuffix}`)
  }
  return { hostSuffix, subdomainPrefix }
}

function requestHost(req: IncomingMessage): string | null {
  const hostHeaders = req.rawHeaders.filter(
    (header, index) => index % 2 === 0 && header.toLowerCase() === 'host',
  )
  if (hostHeaders.length > 1) return null
  return normalizeHostHeader(req.headers.host)
}

function matchHost(host: string | null, suffix: string, prefix: string): HostMatch | null {
  if (!host || !host.endsWith(suffix)) return null
  let subdomain = host.slice(0, -suffix.length)
  if (!subdomain || subdomain.includes('.')) return null
  if (prefix) {
    if (!subdomain.startsWith(prefix)) return null
    subdomain = subdomain.slice(prefix.length)
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(subdomain)) return null
  return { host, subdomain }
}

function isReserved(host: string, reservedHosts: readonly string[]): boolean {
  return reservedHosts.some((reserved) => normalizeHostHeader(reserved) === host)
}

export class PluginHostHttpDispatcher {
  private readonly routes: Registered<PluginHostHttpRoute>[] = []
  private nextId = 1

  get size(): number {
    return this.routes.length
  }

  register(pluginId: string, route: PluginHostHttpRoute): Dispose {
    const matcher = normalizeMatcher(route)
    const duplicate = this.routes.find(
      (item) =>
        item.hostSuffix === matcher.hostSuffix && item.subdomainPrefix === matcher.subdomainPrefix,
    )
    if (duplicate) {
      throw new PluginHostError(
        'duplicate_host_route',
        `Host route "${matcher.subdomainPrefix}*.${matcher.hostSuffix.slice(1)}" conflicts with plugin "${duplicate.pluginId}"`,
      )
    }
    const entry: Registered<PluginHostHttpRoute> = {
      id: this.nextId++,
      pluginId,
      ...matcher,
      route,
    }
    this.routes.push(entry)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.routes.findIndex((item) => item.id === entry.id)
      if (index >= 0) this.routes.splice(index, 1)
    }
  }

  async dispatch(
    request: Request,
    reservedHosts: readonly string[] = [],
    remoteAddress?: string,
  ): Promise<Response | null> {
    const host = normalizeHostHeader(request.headers.get('host') ?? new URL(request.url).host)
    if (!host || isReserved(host, reservedHosts)) return null
    const url = new URL(request.url)
    for (const entry of this.routes) {
      const match = matchHost(host, entry.hostSuffix, entry.subdomainPrefix)
      if (!match) continue
      const context: PluginHostRouteContext = {
        request,
        url,
        ...match,
        ...(remoteAddress ? { remoteAddress } : {}),
      }
      const response = await entry.route.handler(context)
      if (response) return response
    }
    return null
  }
}

export class PluginHostUpgradeDispatcher {
  private readonly routes: Registered<PluginHostUpgradeRoute>[] = []
  private nextId = 1

  get size(): number {
    return this.routes.length
  }

  register(pluginId: string, route: PluginHostUpgradeRoute): Dispose {
    const matcher = normalizeMatcher(route)
    const duplicate = this.routes.find(
      (item) =>
        item.hostSuffix === matcher.hostSuffix && item.subdomainPrefix === matcher.subdomainPrefix,
    )
    if (duplicate) {
      throw new PluginHostError(
        'duplicate_host_route',
        `Host upgrade route conflicts with plugin "${duplicate.pluginId}"`,
      )
    }
    const entry: Registered<PluginHostUpgradeRoute> = {
      id: this.nextId++,
      pluginId,
      ...matcher,
      route,
    }
    this.routes.push(entry)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.routes.findIndex((item) => item.id === entry.id)
      if (index >= 0) this.routes.splice(index, 1)
    }
  }

  hasHandler(req: IncomingMessage, reservedHosts: readonly string[] = []): boolean {
    const host = requestHost(req)
    if (!host || isReserved(host, reservedHosts)) return false
    return this.routes.some((entry) => matchHost(host, entry.hostSuffix, entry.subdomainPrefix))
  }

  async dispatch(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    reservedHosts: readonly string[] = [],
  ): Promise<boolean> {
    const host = requestHost(req)
    if (!host || isReserved(host, reservedHosts)) return false
    for (const entry of this.routes) {
      const match = matchHost(host, entry.hostSuffix, entry.subdomainPrefix)
      if (!match) continue
      const handled = await entry.route.handle(req, socket, head, match)
      if (handled !== false) return true
    }
    return false
  }
}
