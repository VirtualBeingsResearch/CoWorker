import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { PluginHostError, type Dispose } from '@coworker/plugin-sdk'
import type { PluginUpgradeRoute } from '@coworker/server-contracts'

interface RegisteredUpgrade {
  readonly id: number
  readonly pluginId: string
  readonly pathPrefix: string
  readonly handle: PluginUpgradeRoute['handle']
}

function normalizePrefix(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/')) {
    throw new PluginHostError(
      'invalid_upgrade_route',
      `Upgrade pathPrefix must start with "/": ${raw}`,
    )
  }
  const normalized = trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
  if (normalized === '/' || normalized === '/ws') {
    throw new PluginHostError(
      'reserved_upgrade_route',
      `Upgrade pathPrefix "${normalized}" is reserved; register a specific subpath such as "/ws/<feature>"`,
    )
  }
  const parts = normalized.slice(1).split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('*'))) {
    throw new PluginHostError(
      'invalid_upgrade_route',
      `Upgrade pathPrefix contains invalid segment (empty, dot, or wildcard): ${raw}`,
    )
  }
  return normalized
}

function extractPathname(url: string | undefined): string {
  if (!url) return '/'
  const queryIdx = url.indexOf('?')
  const raw = queryIdx >= 0 ? url.slice(0, queryIdx) : url
  return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw || '/'
}

/**
 * Dynamic WebSocket upgrade router attached alongside StreamHub on the Node
 * HTTP server so plugins (such as the Stage 3 collaboration platform `/ws/collab`
 * and `/ws/events`) can register and unregister upgrade endpoints reversibly.
 */
export class PluginUpgradeDispatcher {
  private readonly routes: RegisteredUpgrade[] = []
  private nextId = 1

  get size(): number {
    return this.routes.length
  }

  register(pluginId: string, route: PluginUpgradeRoute): Dispose {
    const pathPrefix = normalizePrefix(route.pathPrefix)
    const duplicate = this.routes.find((entry) => entry.pathPrefix === pathPrefix)
    if (duplicate) {
      throw new PluginHostError(
        'duplicate_upgrade_route',
        `Upgrade prefix "${pathPrefix}" from plugin "${pluginId}" conflicts with plugin "${duplicate.pluginId}"`,
      )
    }

    const entry: RegisteredUpgrade = {
      id: this.nextId++,
      pluginId,
      pathPrefix,
      handle: route.handle,
    }
    this.routes.push(entry)
    this.routes.sort((a, b) => b.pathPrefix.length - a.pathPrefix.length || a.id - b.id)

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const idx = this.routes.findIndex((item) => item.id === entry.id)
      if (idx >= 0) this.routes.splice(idx, 1)
    }
  }

  hasHandler(url: string | undefined): boolean {
    const pathname = extractPathname(url)
    return this.routes.some(
      (route) => pathname === route.pathPrefix || pathname.startsWith(`${route.pathPrefix}/`),
    )
  }

  async dispatch(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
    const pathname = extractPathname(req.url)
    for (const route of this.routes) {
      if (pathname === route.pathPrefix || pathname.startsWith(`${route.pathPrefix}/`)) {
        const result = await route.handle(req, socket, head)
        if (result !== false) {
          return true
        }
      }
    }
    return false
  }
}
