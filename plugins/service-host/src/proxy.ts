import { trServiceHost as tr } from './i18n.js'
import { request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import type { Duplex } from 'node:stream'
import type { HostedServiceSpec } from './types.js'

export class ServiceConnections {
  private readonly entries = new Map<string, Set<() => void>>()
  track(slug: string, close: () => void): () => void {
    const entries = this.entries.get(slug) ?? new Set<() => void>()
    entries.add(close)
    this.entries.set(slug, entries)
    return () => {
      entries.delete(close)
      if (!entries.size && this.entries.get(slug) === entries) this.entries.delete(slug)
    }
  }
  socket(slug: string, socket: Duplex): void {
    const release = this.track(slug, () => socket.destroy())
    socket.once('close', release)
  }
  close(slug?: string): void {
    for (const [key, entries] of this.entries) {
      if (slug !== undefined && slug !== key) continue
      for (const close of entries) close()
      this.entries.delete(key)
    }
  }
}

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'authorization',
])
export function cleanRequestHeaders(
  request: Request,
  basePath = '',
  stripAuthorization = true,
): Headers {
  const headers = new Headers(request.headers)
  const connectionHeaders = (headers.get('connection') ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
  for (const name of [...headers.keys()]) {
    if (
      (HOP_HEADERS.has(name.toLowerCase()) &&
        (name.toLowerCase() !== 'authorization' || stripAuthorization)) ||
      connectionHeaders.includes(name.toLowerCase()) ||
      name.toLowerCase().startsWith('x-forwarded-')
    )
      headers.delete(name)
  }
  const cookie = headers.get('cookie')
  if (cookie) {
    const filtered = cookie
      .split(';')
      .map((part) => part.trim())
      .filter((part) => !part.startsWith('_cw_svc_session='))
    if (filtered.length) headers.set('cookie', filtered.join('; '))
    else headers.delete('cookie')
  }
  headers.set('x-forwarded-host', new URL(request.url).host)
  headers.set('x-forwarded-proto', new URL(request.url).protocol.slice(0, -1))
  if (basePath) headers.set('x-forwarded-prefix', basePath)
  headers.set('x-coworker-service-hop', '1')
  return headers
}

function rewriteLocation(value: string, target: URL, basePath: string): string {
  try {
    const destination = new URL(value, target)
    if (destination.origin === target.origin)
      return (
        `${basePath && destination.pathname !== basePath && !destination.pathname.startsWith(`${basePath}/`) ? basePath : ''}${destination.pathname}${destination.search}${destination.hash}` ||
        '/'
      )
  } catch {
    /* Preserve third-party invalid redirect text. */
  }
  return value
}

export function sanitizeServiceCookie(cookie: string, basePath: string): string | null {
  if (basePath || cookie.trimStart().startsWith('_cw_svc_session=')) return null
  return cookie
    .split(';')
    .filter((part, index) => index === 0 || !/^domain\s*=/iu.test(part.trim()))
    .join(';')
}

export const SUBPATH_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads allow-modals; frame-ancestors 'none'"

export async function proxyHttp(
  request: Request,
  spec: HostedServiceSpec,
  target: URL,
  targetPath: string,
  basePath: string,
  connections?: ServiceConnections,
  trustedSubpath = false,
  stripAuthorization = true,
): Promise<Response> {
  const url = new URL(target)
  url.pathname = targetPath || '/'
  url.search = new URL(request.url).search
  return await new Promise<Response>((resolve, reject) => {
    const controller = new AbortController()
    const release = connections?.track(spec.slug, () => controller.abort())
    const upstream = httpRequest(
      url,
      {
        method: request.method,
        headers: Object.fromEntries(cleanRequestHeaders(request, basePath, stripAuthorization)),
        signal: AbortSignal.any([request.signal, controller.signal]),
      },
      (response) => {
        upstream.setTimeout(0)
        const headers = new Headers()
        const connectionHeaders = (response.headers.connection ?? '')
          .split(',')
          .map((name) => name.trim().toLowerCase())
        for (const [name, value] of Object.entries(response.headers)) {
          if (
            value === undefined ||
            HOP_HEADERS.has(name) ||
            connectionHeaders.includes(name) ||
            name === 'set-cookie'
          )
            continue
          for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item)
        }
        for (const cookie of response.headers['set-cookie'] ?? []) {
          const sanitized = sanitizeServiceCookie(cookie, basePath)
          if (sanitized) headers.append('set-cookie', sanitized)
        }
        headers.set('x-content-type-options', 'nosniff')
        headers.set('referrer-policy', 'no-referrer')
        const location = headers.get('location')
        if (location) headers.set('location', rewriteLocation(location, url, basePath))
        if (basePath && !trustedSubpath) headers.set('content-security-policy', SUBPATH_CSP)
        response.once('close', () => release?.())
        const status = response.statusCode ?? 502
        const noBody = request.method === 'HEAD' || [204, 205, 304].includes(status)
        if (noBody) response.resume()
        resolve(
          new Response(noBody ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), {
            status,
            headers,
          }),
        )
      },
    )
    upstream.once('error', (error) => {
      release?.()
      reject(error)
    })
    upstream.setTimeout(60_000, () => {
      upstream.destroy(new Error(tr('service_host.error.upstream_timeout')))
    })
    if (request.body && !['GET', 'HEAD'].includes(request.method)) {
      const body = Readable.fromWeb(request.body as NodeReadableStream<Uint8Array>)
      body.once('error', (error) => upstream.destroy(error))
      upstream.once('error', () => body.destroy())
      body.pipe(upstream)
    } else upstream.end()
  })
}

export function resolveTarget(spec: HostedServiceSpec, port: number | null): URL | null {
  if (spec.mode === 'external' && spec.externalConfig) return new URL(spec.externalConfig.targetUrl)
  if (spec.mode === 'managed' && port) return new URL(`http://127.0.0.1:${port}`)
  return null
}
