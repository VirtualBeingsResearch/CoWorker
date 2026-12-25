// Expose only these communication routes, not every route registered on the server.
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
  '/.well-known/agent-card.json': ['GET'],
  '/a2a': ['POST'],
  '/a2a/stream': ['GET'],
  '/a2a/ack': ['POST'],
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
