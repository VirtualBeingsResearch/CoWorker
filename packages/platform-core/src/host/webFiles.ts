/**
 * The files of the single-page client, as a host reads them off a disk and
 * answers them to a browser.
 *
 * A file is answered as itself and nothing else. A path names one file under
 * the directory the client was built into and is never a way out of it; what
 * is sent is read as what its own bytes say and never run as a page from
 * here; and the page may load its own scripts, its own styles and this host,
 * and nothing from anywhere else.
 *
 * Both hosts that have an `http(s)://` address serve the client with this:
 * a server of its own, under `/`, and a CoWorker server under `/platform-ui/`
 * beside its console.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/** What the host answers itself, and never hands to the client's page. */
export const WEB_RESERVED = ['/platform', '/oauth', '/.well-known', '/ws', '/a2a']

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
}

/**
 * What the client's page may do. Its own scripts and styles, the styles an
 * editor sets on what it lays out, its own fonts and images, and this host
 * over the sockets its pushes come on. Nothing is framed here, nothing is
 * sent anywhere else, and nothing is placed on the page by another site.
 */
export function pagePolicy(origin: string): string {
  const { host } = new URL(origin)
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ws://${host} wss://${host}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')
}

/** The one file under a directory a path names, or `null` when it names none or something outside it. */
export function fileUnder(root: string, pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const parts = decoded.split('/').filter(Boolean)
  if (parts.some((part) => part === '.' || part === '..')) return null
  const resolvedRoot = path.resolve(root)
  const target = path.resolve(resolvedRoot, ...parts)
  return target.startsWith(resolvedRoot + path.sep) ? target : null
}

export interface WebFile {
  bytes: Uint8Array
  type: string
}

/** A file as it is on the disk, read each time it is asked for. */
export async function webFileOf(file: string): Promise<WebFile | null> {
  const found = await stat(file).catch(() => undefined)
  if (!found?.isFile()) return null
  const bytes = await readFile(file).catch(() => undefined)
  if (!bytes) return null
  return {
    bytes: new Uint8Array(bytes),
    type: TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
  }
}

/** Whether a request is a browser opening a page, and not asking for a file. */
export function asksForPage(method: string, accept: string | undefined, pathname: string): boolean {
  return method === 'GET' && (accept ?? '').includes('text/html') && !path.extname(pathname)
}

/** What is sent with every file of the client: nothing here may be mistaken for anything but what its bytes say. */
export const webHeaders = (
  file: WebFile,
  policy: string,
  cache: string,
): Record<string, string> => ({
  'content-type': file.type,
  'content-length': String(file.bytes.byteLength),
  'cache-control': cache,
  'content-security-policy': policy,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // The page's own camera and microphone are the page's to ask for: a call is
  // made from it. Where the browser is told nothing else is asked from here.
  'permissions-policy': 'camera=(self), microphone=(self), geolocation=()',
})

/** What a browser opens as a page of its own, where the client's page is one file among others. */
export const OPENED_AS_A_PAGE: readonly string[] = ['.svg', '.html', '.xhtml']

/** For what is handed over and not shown: nothing in it is fetched, run, or framed. */
export const SANDBOX_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox"

/**
 * Whether a file is handed over to be saved rather than shown: one a browser
 * would open as a page of its own, where the client's page is the only page.
 */
export const handedOver = (file: string, page: string): boolean =>
  file !== page && OPENED_AS_A_PAGE.includes(path.extname(file).toLowerCase())

/** What else is sent with a file that is handed over: its name, and nothing but its name. */
export const handedOverHeaders = (file: string): Record<string, string> => ({
  'content-disposition': `attachment; filename="${path.basename(file).replace(/[^\w.-]+/g, '_')}"`,
})

/** The client the page says it is, as the page's own `<head>` says it. */
export const WEB_CLIENT_TAG = /(<meta\s+name="platform-web-client-id"\s+content=")[^"]*(")/

/** The page with the client the host was told about in place of the one it was built with. */
export function withWebClientId(html: string, clientId: string): string {
  return WEB_CLIENT_TAG.test(html) ? html.replace(WEB_CLIENT_TAG, `$1${clientId}$2`) : html
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

const isLoopbackHostname = (hostname: string): boolean => LOOPBACK_HOSTS.has(hostname.toLowerCase())

/**
 * When a host's canonical OIDC origin is a loopback address (e.g.
 * `http://127.0.0.1:8000`) and a browser reaches it via a different loopback
 * alias on the same port (e.g. `Host: localhost:8000` or `[::1]:8000`),
 * returns the canonical URL so OIDC `redirect_uri`, `resource`, CSP, and
 * session/handoff cookies stay on the issuer's exact origin.
 *
 * Returns `null` for non-loopback origins (public domains, reverse proxies,
 * LAN IPs) or when the request already uses the canonical host.
 */
export function canonicalLoopbackRedirect(
  requestHost: string | undefined,
  origin: string,
  requestUrl: string,
): string | null {
  if (!requestHost) return null
  let canonical: URL
  let incoming: URL
  try {
    canonical = new URL(origin)
    incoming = new URL(`${canonical.protocol}//${requestHost}`)
  } catch {
    return null
  }
  if (!isLoopbackHostname(canonical.hostname) || !isLoopbackHostname(incoming.hostname)) {
    return null
  }
  if (canonical.port !== incoming.port) return null
  if (canonical.hostname.toLowerCase() === incoming.hostname.toLowerCase()) return null
  const safePath = requestUrl.startsWith('/') && !requestUrl.startsWith('//') ? requestUrl : '/'
  return `${canonical.origin}${safePath}`
}
