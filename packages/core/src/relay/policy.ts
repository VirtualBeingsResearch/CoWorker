const REGISTRATION_PATH = /^\/api\/communicate\/register\/[^/%\\]+$/
const SSE_PATH = /^\/sse\/[^/%\\]+$/
const UPDATE_MANIFEST =
  /^\/api\/desktop-updates\/(?:darwin|linux|windows)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._+-]+$/
const UPDATE_ASSET = /^\/api\/desktop-updates\/assets\/[A-Za-z0-9._+-]+\/[A-Za-z0-9._+-]+$/
const ROOM_PATH = /^\/api\/rooms\/([^/]+)(\/messages)?$/

/**
 * A single room identifier. Percent-encoded characters are rejected so an
 * encoded traversal (`%2e%2e`) cannot reach the server as a decoded `..`.
 */
function isSafeRoomSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false
  if (segment.includes('/') || segment.includes('\\') || segment.includes('%')) return false
  return true
}

/**
 * Rooms API routes the Desktop/Workbench surface needs. `/api/rooms` is the
 * collection; a room ID may be read, updated, or deleted, and its messages are
 * listable/appendable. Nothing here reaches administration or configuration.
 */
function roomRouteAllowed(method: string, pathname: string): boolean {
  if (pathname === '/api/rooms') return method === 'GET' || method === 'POST'
  const match = ROOM_PATH.exec(pathname)
  if (!match) return false
  if (!isSafeRoomSegment(match[1]!)) return false
  if (match[2]) return method === 'GET' || method === 'POST'
  return method === 'GET' || method === 'PATCH' || method === 'DELETE'
}

/**
 * Single Coworker-owned route policy exposed through the end-to-end encrypted Relay,
 * aligned with `src/coworker/relay/policy.py`.
 *
 * Every route here is also protected by the communication token, so the list is
 * an additional boundary rather than the only one. `/api/admin/*` and the
 * attention-policy write remain deliberately unreachable through Relay.
 */
export function relayRouteAllowed(method: string, pathname: string): boolean {
  const m = method.toUpperCase()
  if (m === 'GET' && pathname === '/status') return true
  if (m === 'POST' && pathname === '/messages') return true
  if (pathname === '/api/communicate/register' && (m === 'GET' || m === 'POST')) return true
  if (REGISTRATION_PATH.test(pathname) && m === 'DELETE') return true
  if (SSE_PATH.test(pathname) && m === 'GET') return true
  if (m === 'GET' && pathname === '/v1/models') return true
  if (m === 'POST' && pathname === '/v1/chat/completions') return true
  if (m === 'GET' && (UPDATE_MANIFEST.test(pathname) || UPDATE_ASSET.test(pathname))) {
    return pathname.split('/').every((segment) => segment !== '.' && segment !== '..')
  }
  // Read-only Desktop/Workbench views.
  if (m === 'GET' && pathname === '/profile') return true
  if (m === 'GET' && pathname === '/api/chat/sprites') return true
  if (m === 'GET' && pathname === '/api/mailbox/unread') return true
  if (m === 'GET' && pathname === '/api/attention/snapshot') return true
  if (roomRouteAllowed(m, pathname)) return true
  return false
}
