import { SUBPATH_CSP } from './proxy.js'
import { trServiceHost as tr } from './i18n.js'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { HostedServiceSpec } from './types.js'

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.avif': 'image/avif',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function within(root: string, file: string): boolean {
  return file === root || file.startsWith(`${root}${path.sep}`)
}

export async function serveStatic(
  spec: HostedServiceSpec,
  pathname: string,
  basePath: string,
  method: string,
  allowedRoots: readonly string[] = [],
  trustedSubpath = false,
): Promise<Response> {
  if (method !== 'GET' && method !== 'HEAD')
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
  const config = spec.staticConfig
  if (!config) return new Response(null, { status: 404 })
  const root = await realpath(config.rootDir)
  const roots = await Promise.all(
    allowedRoots.map((item) => realpath(item).catch(() => path.resolve(item))),
  )
  if (!roots.some((allowed) => root === allowed || root.startsWith(`${allowed}${path.sep}`))) {
    return new Response(null, { status: 404 })
  }
  let relative = pathname
  if (basePath && relative.startsWith(basePath)) relative = relative.slice(basePath.length)
  let decoded: string
  try {
    decoded = decodeURIComponent(relative)
  } catch {
    return new Response(tr('service_host.error.bad_path'), { status: 400 })
  }
  const candidate = path.resolve(root, `.${decoded.startsWith('/') ? decoded : `/${decoded}`}`)
  if (!within(root, candidate)) return new Response(null, { status: 404 })
  let file = candidate
  try {
    const actual = await realpath(file)
    if (!within(root, actual)) return new Response(null, { status: 404 })
    const details = await stat(actual)
    if (details.isDirectory()) file = path.join(actual, config.indexFile ?? 'index.html')
    else file = actual
    await access(file)
  } catch {
    if (!config.spaFallback) return new Response(null, { status: 404 })
    file = path.join(root, config.indexFile ?? 'index.html')
    try {
      const actual = await realpath(file)
      if (!within(root, actual)) return new Response(null, { status: 404 })
      file = actual
      await access(file)
    } catch {
      return new Response(null, { status: 404 })
    }
  }
  const actualFile = await realpath(file).catch(() => null)
  if (!actualFile || !within(root, actualFile)) return new Response(null, { status: 404 })
  const body = method === 'HEAD' ? null : await readFile(actualFile)
  const headers = new Headers({
    'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  if (basePath && !trustedSubpath) {
    headers.set('Content-Security-Policy', SUBPATH_CSP)
  }
  return new Response(body, { status: 200, headers })
}
