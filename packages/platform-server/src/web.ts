/**
 * The single-page client, served from the directory it was built into.
 *
 * A file is answered as itself and nothing else. A path names one file under
 * the directory and is never a way out of it; what is sent is read as what
 * its own bytes say and never run as a page from here; and the page may load
 * its own scripts, its own styles and this host, and nothing from anywhere
 * else.
 *
 * An address the client routes itself — a Space, an object — gets the one
 * page, so that a link to it opens it. An address that belongs to the host's
 * API and is not there stays a 404, and is never answered with the page.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Context, Hono } from 'hono'
import { tr, withLocale } from '@coworker/i18n'
import { localeAskedBy } from '@coworker/platform-core/host'

/** What the host answers itself, and never hands to the client's page. */
export const RESERVED = ['/platform', '/oauth', '/.well-known', '/ws', '/a2a']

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

interface Asset {
  bytes: Uint8Array
  type: string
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

/** A file as it is on the disk, read each time it is asked for. */
async function assetOf(file: string): Promise<Asset | null> {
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
const asksForPage = (c: Context): boolean => {
  const accept = c.req.header('accept') ?? ''
  return c.req.method === 'GET' && accept.includes('text/html') && !path.extname(c.req.path)
}

/** The host's own "not here": one line, in the language the browser asks for. */
export const notHere = (c: Context): Response =>
  withLocale(localeAskedBy(c.req.header('accept-language')), () => {
    const message = tr('platform.server.not_found')
    return new Response(message, {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    })
  })

/**
 * Serves the client built into `dir` at every address that is not the host's
 * own. A file is found by its path; anything else a browser opens is the one
 * page.
 */
export function mountWebClient(app: Hono, options: { dir: string; origin: string }): void {
  const policy = pagePolicy(options.origin)
  const root = path.resolve(options.dir)
  const index = path.join(root, 'index.html')

  const send = async (file: string, c: Context, cache: string): Promise<Response> => {
    const asset = await assetOf(file)
    return asset
      ? new Response(c.req.method === 'HEAD' ? null : asset.bytes, {
          status: 200,
          headers: {
            'content-type': asset.type,
            'content-length': String(asset.bytes.byteLength),
            'cache-control': cache,
            'content-security-policy': policy,
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'permissions-policy': 'camera=(), microphone=(), geolocation=()',
          },
        })
      : notHere(c)
  }

  app.get('/', (c) => send(index, c, 'no-cache'))
  app.get('/*', async (c) => {
    const { pathname } = new URL(c.req.url)
    if (RESERVED.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)))
      return notHere(c)
    const file = fileUnder(root, pathname)
    // What is under `assets/` is named by what is in it, and is never asked for again.
    if (file) {
      const found = await stat(file).catch(() => undefined)
      if (found?.isFile())
        return send(
          file,
          c,
          pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        )
    }
    return asksForPage(c) ? send(index, c, 'no-cache') : notHere(c)
  })
}

/**
 * What the root of a host without a client says: that this is a platform
 * host, and where it is asked how it is.
 */
export function mountLanding(app: Hono): void {
  app.get('/', (c) =>
    withLocale(localeAskedBy(c.req.header('accept-language')), () =>
      c.text(tr('platform.server.landing'), 200, {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      }),
    ),
  )
}
