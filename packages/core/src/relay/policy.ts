const REGISTRATION_PATH = /^\/api\/communicate\/register\/[^/%\\]+$/
const SSE_PATH = /^\/sse\/[^/%\\]+$/
const ROOM_PATH = /^\/api\/rooms\/([^/]+)(\/messages)?$/
const ROOM_SUBPATH =
  /^\/api\/rooms\/([^/]+)\/(messages|members|leave|transfer-owner|announcement|board|forward|search|read-receipts|read|typing|operations|attachments|analytics|member-dm|snapshot|migrate)(?:\/([^/%\\]+))?(?:\/([^/%\\]+))?$/
const PEER_INVITE_ACTION = /^\/api\/peer\/invites\/([^/%\\]+)\/(accept|decline)$/
const PEER_MIGRATION_ACTION = /^\/api\/peer\/migration-requests\/([^/%\\]+)\/(accept|decline)$/

/** Paths that carry F2F peer traffic (and stay token protected). */
function peerRouteAllowed(method: string, pathname: string): boolean {
  if (pathname === '/a2a') return method === 'POST'
  if (pathname === '/api/peer/card' || pathname === '/api/peer/stream') return method === 'GET'
  if (pathname === '/api/peer/invites') return method === 'GET'
  if (pathname === '/api/peer/migration-requests') return method === 'GET'
  const migration = PEER_MIGRATION_ACTION.exec(pathname)
  if (migration) {
    const requestId = migration[1]!
    if (!requestId || requestId === '.' || requestId === '..') return false
    return method === 'POST'
  }
  const invite = PEER_INVITE_ACTION.exec(pathname)
  if (!invite) return false
  const inviteId = invite[1]!
  if (!inviteId || inviteId === '.' || inviteId === '..') return false
  return method === 'POST'
}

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
 * collection; a room ID may be read, updated, or deleted, and its messages,
 * governance, attachment, search, and analytics sub-resources are reachable.
 * Every route is still guarded by the communication token; node-private
 * administrator analytics lives under `/api/admin/*` and is never allowed.
 */
function roomRouteAllowed(method: string, pathname: string): boolean {
  if (pathname === '/api/rooms') return method === 'GET' || method === 'POST'
  if (pathname === '/api/rooms/import') return method === 'POST'
  const match = ROOM_PATH.exec(pathname)
  if (match) {
    if (!isSafeRoomSegment(match[1]!)) return false
    if (match[2]) return method === 'GET' || method === 'POST'
    return method === 'GET' || method === 'PATCH' || method === 'DELETE'
  }
  const sub = ROOM_SUBPATH.exec(pathname)
  if (!sub) return false
  if (!isSafeRoomSegment(sub[1]!)) return false
  const resource = sub[2]!
  const second = sub[3]
  const third = sub[4]
  switch (resource) {
    case 'messages':
      if (!second) return method === 'GET' || method === 'POST'
      if (third === 'recall' || third === 'reactions') return method === 'POST'
      return method === 'PATCH'
    case 'members':
      if (second === 'invite') return method === 'POST'
      if (third === 'kick') return method === 'POST'
      if (third === 'role') return method === 'PATCH'
      return false
    case 'announcement':
      return method === 'PUT' || method === 'DELETE'
    case 'board':
      if (!second) return method === 'GET' || method === 'POST'
      return !third && method === 'DELETE'
    case 'leave':
    case 'transfer-owner':
      return !second && method === 'POST'
    case 'forward':
    case 'read':
    case 'typing':
      return method === 'POST'
    case 'search':
    case 'read-receipts':
    case 'operations':
    case 'analytics':
      return method === 'GET'
    case 'member-dm':
      return !second && method === 'POST'
    case 'snapshot':
      return !second && method === 'GET'
    case 'migrate':
      if (!second || third) return false
      return (
        method === 'POST' &&
        (second === 'preflight' || second === 'mark-migrated' || second === 'request-peer-trust')
      )
    case 'attachments':
      if (second === 'init' || second === 'prune') return method === 'POST'
      if (third === 'chunk') return method === 'PUT'
      if (third === 'complete') return method === 'POST'
      return !third && method === 'GET'
    default:
      return false
  }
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
  // Read-only Desktop/Workbench views.
  if (m === 'GET' && pathname === '/profile') return true
  if (m === 'GET' && pathname === '/api/chat/sprites') return true
  if (m === 'GET' && pathname === '/api/mailbox/unread') return true
  if (m === 'GET' && pathname === '/api/attention/snapshot') return true
  if (roomRouteAllowed(m, pathname)) return true
  if (peerRouteAllowed(m, pathname)) return true
  return false
}
