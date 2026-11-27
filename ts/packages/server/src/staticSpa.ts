import { existsSync, readFileSync, statSync } from 'node:fs'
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
    path.resolve(here, '../../../../../src/coworker/web'),
    path.resolve(here, '../../../../src/coworker/web'),
    path.resolve(process.cwd(), '../src/coworker/web'),
    path.resolve(process.cwd(), 'src/coworker/web'),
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

function sendStaticFile(filePath: string, cacheControl: string): Response {
  const ext = path.extname(filePath).toLowerCase()
  const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream'
  const bytes = readFileSync(filePath)
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-length': String(bytes.byteLength),
      'cache-control': cacheControl,
    },
  })
}

/**
 * Mounts the built `web/` SPA (`/`, `/index.html`, `/admin`, `/assets/*`, `/favicon.png`)
 * cleanly with strict path-traversal protection.
 */
export function mountStaticSpa(app: Hono, webDistDir?: string): void {
  const root = resolveWebDistDir(webDistDir)
  if (!root) return

  const serveIndex = () => {
    const indexPath = path.join(root, 'index.html')
    if (!existsSync(indexPath)) return new Response('Not Found', { status: 404 })
    return sendStaticFile(indexPath, 'no-cache')
  }

  app.get('/', () => serveIndex())
  app.get('/index.html', () => serveIndex())
  app.get('/admin', () => serveIndex())
  app.get('/admin/*', () => serveIndex())

  app.get('/favicon.png', () => {
    const icon = path.join(root, 'favicon.png')
    if (!existsSync(icon)) return new Response('Not Found', { status: 404 })
    return sendStaticFile(icon, 'public, max-age=86400')
  })

  app.get('/assets/*', (c) => {
    const target = safeJoin(root, c.req.path)
    if (!target || !existsSync(target) || !statSync(target).isFile()) {
      return c.text('Not Found', 404)
    }
    return sendStaticFile(target, 'public, max-age=31536000, immutable')
  })
}
