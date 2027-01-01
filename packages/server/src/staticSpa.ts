import { existsSync, promises as fs, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Hono } from 'hono'

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
}

const NON_PAGE_PREFIXES = [
  '/api',
  '/assets',
  '/sse',
  '/ws',
  '/a2a',
  '/logs',
  '/messages',
  '/status',
  '/profile',
  '/health',
  '/switch_model',
] as const

/** Explicit HTML navigation only: missing, wildcard, or `text/html;q=0` do not qualify. */
export function acceptsHtmlNavigation(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false
  return acceptHeader.split(',').some((entry) => {
    const [mediaType = '', ...params] = entry.split(';')
    if (mediaType.trim().toLowerCase() !== 'text/html') return false
    let quality = 1
    for (const param of params) {
      const [name, value] = param.split('=')
      if (name?.trim().toLowerCase() !== 'q') continue
      const parsed = Number(value?.trim())
      quality = Number.isFinite(parsed) ? parsed : 0
    }
    return quality > 0
  })
}

function hasNonHtmlExtension(pathname: string): boolean {
  const lastSegment = pathname.split('/').filter(Boolean).pop()
  if (!lastSegment) return false
  let decoded = lastSegment
  try {
    decoded = decodeURIComponent(lastSegment)
  } catch {
    // Malformed percent-encoding keeps the raw segment for the extension check.
  }
  const dot = decoded.lastIndexOf('.')
  if (dot < 0) return false
  const extension = decoded.slice(dot).toLowerCase()
  return extension !== '.html' && extension !== '.htm'
}

/**
 * Whether an unmatched request should receive the SPA `index.html` as an HTML
 * navigation fallback (with a true 404/500 status) instead of a plain/API response.
 */
export function isSpaHtmlFallbackEligible(
  method: string,
  pathname: string,
  acceptHeader: string | undefined,
): boolean {
  const normalizedMethod = method.toUpperCase()
  if (normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') return false
  if (!acceptsHtmlNavigation(acceptHeader)) return false
  if (
    NON_PAGE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  ) {
    return false
  }
  return !hasNonHtmlExtension(pathname)
}

export type SpaIndexResponder = (options?: {
  status?: number
  headOnly?: boolean
  varyAccept?: boolean
}) => Promise<Response>

export function resolveWebDistDir(explicitDir?: string): string | null {
  if (explicitDir?.trim()) {
    const resolved = path.resolve(explicitDir)
    return existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : null
  }
  const envDir = process.env['COWORKER_WEB_DIR']?.trim()
  if (envDir) {
    const resolved = path.resolve(envDir)
    return existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : null
  }
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(here, 'public'),
    path.resolve(here, '../public'),
    path.resolve(here, '../../public'),
    path.resolve(process.cwd(), 'packages/server/public'),
    path.resolve(process.cwd(), 'public'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir) && statSync(dir).isDirectory()) return dir
  }
  return null
}

function safeJoin(root: string, reqPath: string): string | null {
  const cleaned = decodeURIComponent(reqPath).replace(/^\/+/, '')
  const resolvedRoot = path.resolve(root)
  const target = path.resolve(resolvedRoot, cleaned)
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    return null
  }
  return target
}

interface StaticAsset {
  mtimeMs: number
  bytes: Uint8Array
  contentType: string
}

/**
 * Files read from disk, kept until their modification time changes. Hashed
 * assets never change, and `index.html` is revalidated with one `stat` per
 * request instead of being read again.
 */
const assetCache = new Map<string, StaticAsset>()

async function loadAsset(filePath: string): Promise<StaticAsset | null> {
  let mtimeMs: number
  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile()) return null
    mtimeMs = stat.mtimeMs
  } catch {
    assetCache.delete(filePath)
    return null
  }
  const cached = assetCache.get(filePath)
  if (cached && cached.mtimeMs === mtimeMs) return cached
  const bytes = await fs.readFile(filePath)
  const ext = path.extname(filePath).toLowerCase()
  const asset: StaticAsset = {
    mtimeMs,
    bytes: new Uint8Array(bytes),
    contentType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
  }
  assetCache.set(filePath, asset)
  return asset
}

async function sendStaticFile(
  filePath: string,
  cacheControl: string,
  options: { status?: number; headOnly?: boolean; varyAccept?: boolean } = {},
): Promise<Response> {
  const asset = await loadAsset(filePath)
  if (!asset) return new Response('Not Found', { status: 404 })
  const headers: Record<string, string> = {
    'content-type': asset.contentType,
    'content-length': String(asset.bytes.byteLength),
    'cache-control': cacheControl,
  }
  if (options.varyAccept) headers['vary'] = 'Accept'
  return new Response(
    options.headOnly ? null : (asset.bytes as unknown as ConstructorParameters<typeof Response>[0]),
    {
      status: options.status ?? 200,
      headers,
    },
  )
}

export function createSpaIndexResponder(webDistDir?: string): SpaIndexResponder | null {
  const root = resolveWebDistDir(webDistDir)
  if (!root) return null
  const indexPath = path.join(root, 'index.html')
  return (options = {}) => {
    const status = options.status ?? 200
    return sendStaticFile(indexPath, status >= 400 ? 'no-store' : 'no-cache', options)
  }
}

/**
 * Mounts the built `apps/web/` SPA (`/`, `/index.html`, `/admin`, `/assets/*`, `/favicon.png`)
 * cleanly with strict path-traversal protection.
 */
export function mountStaticSpa(app: Hono, webDistDir?: string): void {
  const root = resolveWebDistDir(webDistDir)
  if (!root) return
  const serveIndex = createSpaIndexResponder(root)
  if (!serveIndex) return
  const serveIndexHandler = () => serveIndex()

  app.get('/', serveIndexHandler)
  app.get('/index.html', serveIndexHandler)
  app.get('/admin', serveIndexHandler)
  app.get('/admin/*', serveIndexHandler)
  app.get('/p/:slug', serveIndexHandler)
  app.get('/p/:slug/*', serveIndexHandler)

  app.get('/favicon.png', () =>
    sendStaticFile(path.join(root, 'favicon.png'), 'public, max-age=86400'),
  )

  app.get('/assets/*', (c) => {
    const target = safeJoin(root, c.req.path)
    if (!target) return c.text('Not Found', 404)
    return sendStaticFile(target, 'public, max-age=31536000, immutable')
  })
}
