const REGISTRATION_PATH = /^\/api\/communicate\/register\/[^/%\\]+$/
const SSE_PATH = /^\/sse\/[^/%\\]+$/
const UPDATE_MANIFEST =
  /^\/api\/desktop-updates\/(?:darwin|linux|windows)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._+-]+$/
const UPDATE_ASSET = /^\/api\/desktop-updates\/assets\/[A-Za-z0-9._+-]+\/[A-Za-z0-9._+-]+$/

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
  if (m === 'GET' && (UPDATE_MANIFEST.test(pathname) || UPDATE_ASSET.test(pathname))) {
    return pathname.split('/').every((segment) => segment !== '.' && segment !== '..')
  }
  return false
}
