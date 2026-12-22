const REGISTRATION_PATH = /^\/api\/communicate\/register\/[^/%\\]+$/
const SSE_PATH = /^\/sse\/[^/%\\]+$/

/**
 * Single Coworker-owned route policy exposed through the end-to-end encrypted Relay,
 * aligned with `src/coworker/relay/policy.py`.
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
  return false
}
