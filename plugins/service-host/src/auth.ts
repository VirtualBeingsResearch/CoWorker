import { trServiceHost as tr } from './i18n.js'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { CommunicationTokenRegistry } from '@coworker/core'
import type { HostedServiceAccess, HostedServiceSpec } from './types.js'

const SESSION_COOKIE = '_cw_svc_session'
const SESSION_TTL_SECONDS = 8 * 60 * 60

function sign(secret: Buffer, value: string): Buffer {
  return createHmac('sha256', secret).update(value, 'utf8').digest()
}

function adminMatches(provided: string, expected: string): boolean {
  if (!provided || !expected) return false
  const a = createHmac('sha256', 'coworker-admin-token').update(provided).digest()
  const b = createHmac('sha256', 'coworker-admin-token').update(expected).digest()
  return timingSafeEqual(a, b)
}

function bearer(request: Request): string {
  const value = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(.+)$/iu.exec(value)
  return match?.[1]?.trim() ?? ''
}

function cookieValue(request: Request): string | null {
  const cookie = request.headers.get('cookie') ?? ''
  for (const item of cookie.split(';')) {
    const [name, ...value] = item.trim().split('=')
    if (name === SESSION_COOKIE) return value.join('=') || null
  }
  return null
}

export class ServiceAuthenticator {
  private readonly secret = randomBytes(32)
  private readonly tokens: CommunicationTokenRegistry
  private readonly adminToken: () => string

  constructor(tokens: CommunicationTokenRegistry, adminToken: () => string) {
    this.tokens = tokens
    this.adminToken = adminToken
  }

  allows(access: HostedServiceAccess, token: string): boolean {
    if (access === 'public') return true
    if (access === 'authenticated') return this.tokens.matches(`Bearer ${token}`)
    if (access === 'admin') return adminMatches(token, this.adminToken())
    return false
  }

  isLocalRequest(request: Request, remoteAddress?: string): boolean {
    const url = new URL(request.url)
    const localHost =
      url.hostname === 'localhost' ||
      url.hostname.endsWith('.localhost') ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '[::1]'
    const localAddress =
      remoteAddress === '::1' ||
      remoteAddress === '127.0.0.1' ||
      remoteAddress === '::ffff:127.0.0.1'
    return (
      localHost &&
      localAddress &&
      !request.headers.has('x-forwarded-for') &&
      !request.headers.has('cf-connecting-ip')
    )
  }

  validSession(request: Request, spec: HostedServiceSpec): boolean {
    const value = cookieValue(request)
    if (!value) return false
    const [payload, signature, extra] = value.split('.')
    if (!payload || !signature || extra) return false
    const expected = sign(this.secret, payload)
    let provided: Buffer
    try {
      provided = Buffer.from(signature, 'base64url')
    } catch {
      return false
    }
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return false
    try {
      const decoded = Buffer.from(payload, 'base64url').toString('utf8').split(':')
      return (
        decoded[0] === spec.slug && decoded[1] === spec.access && Number(decoded[2]) > Date.now()
      )
    } catch {
      return false
    }
  }

  async login(request: Request, spec: HostedServiceSpec, path: string): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response(
        `<!doctype html><meta charset="utf-8"><title>${tr('service_host.error.auth_title')}</title><form method="post"><label>${tr('service_host.error.auth_label')} <input type="password" name="token" autocomplete="current-password" required></label><button>${tr('service_host.error.auth_submit')}</button></form>`,
        { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
      )
    }
    let token: string
    try {
      token = String((await request.formData()).get('token') ?? '')
    } catch {
      return new Response(null, { status: 400 })
    }
    if (!this.allows(spec.access, token)) return new Response(null, { status: 401 })
    const payload = Buffer.from(
      `${spec.slug}:${spec.access}:${Date.now() + SESSION_TTL_SECONDS * 1000}`,
    ).toString('base64url')
    const signature = sign(this.secret, payload).toString('base64url')
    const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
    return new Response(null, {
      status: 303,
      headers: {
        Location: path,
        'Cache-Control': 'no-store',
        'Set-Cookie': `${SESSION_COOKIE}=${payload}.${signature}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${SESSION_TTL_SECONDS}${secure}`,
      },
    })
  }

  ownsAuthorization(request: Request): boolean {
    const token = bearer(request)
    return Boolean(token && (this.allows('authenticated', token) || this.allows('admin', token)))
  }

  authorized(request: Request, spec: HostedServiceSpec, remoteAddress?: string): boolean {
    if (spec.access === 'public') return true
    if (spec.access === 'local_only') return this.isLocalRequest(request, remoteAddress)
    const token = bearer(request)
    if (token && this.allows(spec.access, token)) return true
    return this.validSession(request, spec)
  }

  loginPath(basePath: string): string {
    return `${basePath}/__cw_auth`.replace(/\/+/gu, '/')
  }
}
