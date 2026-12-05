// Expose only these communication routes, not every route registered on the server.
// Fixed action names precede parameters at the same depth so e.g. /rooms/import
// does not inherit the methods of an individual room.
const routes = Object.entries({
  '/status': ['GET'],
  '/messages': ['POST'],
  '/api/communicate/register': ['GET', 'POST'],
  '/api/communicate/register/:registration_id': ['DELETE'],
  '/sse/:participant_id': ['GET'],
  '/v1/models': ['GET'],
  '/v1/chat/completions': ['POST'],
  '/profile': ['GET'],
  '/api/chat/sprites': ['GET'],
  '/api/mailbox/unread': ['GET'],
  '/api/attention/snapshot': ['GET'],
  '/a2a': ['POST'],
  '/api/peer/card': ['GET'],
  '/api/peer/stream': ['GET'],
  '/api/peer/invites': ['GET'],
  '/api/peer/invites/:id/accept': ['POST'],
  '/api/peer/invites/:id/decline': ['POST'],
  '/api/peer/migration-requests': ['GET'],
  '/api/peer/migration-requests/:id/accept': ['POST'],
  '/api/peer/migration-requests/:id/decline': ['POST'],
  '/api/rooms': ['GET', 'POST'],
  '/api/rooms/import': ['POST'],
  '/api/rooms/:room_id': ['GET', 'PATCH', 'DELETE'],
  '/api/rooms/:room_id/messages': ['GET', 'POST'],
  '/api/rooms/:room_id/messages/:message_id': ['PATCH'],
  '/api/rooms/:room_id/messages/:message_id/recall': ['POST'],
  '/api/rooms/:room_id/messages/:message_id/reactions': ['POST'],
  '/api/rooms/:room_id/members/invite': ['POST'],
  '/api/rooms/:room_id/members/:member_id/kick': ['POST'],
  '/api/rooms/:room_id/members/:member_id/role': ['PATCH'],
  '/api/rooms/:room_id/leave': ['POST'],
  '/api/rooms/:room_id/transfer-owner': ['POST'],
  '/api/rooms/:room_id/announcement': ['PUT', 'DELETE'],
  '/api/rooms/:room_id/board': ['GET', 'POST'],
  '/api/rooms/:room_id/board/:item_id': ['DELETE'],
  '/api/rooms/:room_id/forward': ['POST'],
  '/api/rooms/:room_id/search': ['GET'],
  '/api/rooms/:room_id/read-receipts': ['GET'],
  '/api/rooms/:room_id/read': ['POST'],
  '/api/rooms/:room_id/typing': ['POST'],
  '/api/rooms/:room_id/operations': ['GET'],
  '/api/rooms/:room_id/attachments/init': ['POST'],
  '/api/rooms/:room_id/attachments/prune': ['POST'],
  '/api/rooms/:room_id/attachments/:upload_id/chunk': ['PUT'],
  '/api/rooms/:room_id/attachments/:upload_id/complete': ['POST'],
  '/api/rooms/:room_id/attachments/:attachment_id': ['GET', 'HEAD'],
  '/api/rooms/:room_id/analytics': ['GET'],
  '/api/rooms/:room_id/member-dm': ['POST'],
  '/api/rooms/:room_id/snapshot': ['GET'],
  '/api/rooms/:room_id/migrate/preflight': ['POST'],
  '/api/rooms/:room_id/migrate/mark-migrated': ['POST'],
  '/api/rooms/:room_id/migrate/request-peer-trust': ['POST'],
}).map(([path, methods]) => ({ segments: path.split('/'), methods }))

function segmentMatches(pattern: string, value: string): boolean {
  if (!pattern.startsWith(':')) return pattern === value
  // Desktop actor and member IDs contain colons, escaped by encodeURIComponent.
  // Allow only that escape in those two slots, never an encoded separator or dot.
  const segment =
    pattern === ':participant_id' || pattern === ':member_id' ? value.replace(/%3a/gi, ':') : value
  return !!segment && segment !== '.' && segment !== '..' && !/[^\w.!$&'()*+,;=:@~-]/.test(segment)
}

/** Match the entire pathname and method; no prefix match, decoding or normalization. */
export function relayRouteAllowed(method: string, pathname: string): boolean {
  const parts = pathname.split('/')
  const route = routes.find(
    ({ segments }) =>
      segments.length === parts.length &&
      segments.every((part, i) => segmentMatches(part, parts[i]!)),
  )
  return route?.methods.includes(method.toUpperCase()) ?? false
}

const LOCAL_ORIGIN = 'http://127.0.0.1'
const MAX_TARGET_BYTES = 16 * 1024

/** Bind the wire's claimed path to the exact local URL passed to Request. */
export function resolveRelayRequestUrl(
  method: string,
  path: unknown,
  target: unknown = path,
): URL | null {
  if (
    typeof path !== 'string' ||
    typeof target !== 'string' ||
    Buffer.byteLength(target, 'utf8') > MAX_TARGET_BYTES ||
    target.includes('#') ||
    target.split('?', 1)[0] !== path ||
    !relayRouteAllowed(method, path)
  ) {
    return null
  }

  const href = `${LOCAL_ORIGIN}${target}`
  const url = new URL(href)
  // Reject ambiguous targets rather than allowing WHATWG URL to rewrite them.
  return url.origin === LOCAL_ORIGIN && url.pathname === path && url.href === href ? url : null
}
