/**
 * Browser-safe address helpers.
 *
 * The Host has the same rules in `host/config.ts`, but that module imports
 * Node built-ins and must never enter the Client bundle.
 */

const RELAY_INSTANCE_PATTERN = /^cw_[A-Za-z0-9_-]{8,80}$/

export type BaseUrlIssue =
  | 'invalid_url'
  | 'unsupported_protocol'
  | 'credentials_in_url'
  | 'plaintext_remote_forbidden'
  | 'query_not_allowed'

function unbracketHost(hostname: string): string {
  const raw = hostname.trim().toLowerCase()
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = unbracketHost(hostname)
  return (
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1'
  )
}

export function isPrivateOrLoopbackHostname(hostname: string): boolean {
  const host = unbracketHost(hostname)
  if (!host) return false
  if (isLoopbackHostname(host)) return true
  if (host.endsWith('.local')) return true
  const octets = host.split('.')
  if (octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet))) {
    const values = octets.map(Number)
    if (values.some((value) => value > 255)) return false
    const first = values[0]!
    const second = values[1]!
    return (
      first === 10 ||
      first === 127 ||
      (first === 192 && second === 168) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 169 && second === 254) ||
      (first === 100 && second >= 64 && second <= 127)
    )
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true
  return false
}

/** Detect the exact Relay instance URL shape: `http(s)://host/i/cw_...`. */
export function parseRelayUrl(value: string): { instanceId: string } | null {
  const raw = value.trim().replace(/\/+$/, '')
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length !== 2 || segments[0] !== 'i') return null
  const instanceId = segments[1] ?? ''
  if (!RELAY_INSTANCE_PATTERN.test(instanceId)) return null
  return { instanceId }
}

export function parseAbsoluteUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed : null
  } catch {
    return null
  }
}

export function isPlaintextHttp(value: string): boolean {
  return parseAbsoluteUrl(value)?.protocol === 'http:'
}

/**
 * True when this URL uses plaintext HTTP to a host outside loopback and the
 * usual private LAN ranges, so the user must explicitly allow it.
 */
export function needsPlaintextConsent(value: string): boolean {
  const parsed = parseAbsoluteUrl(value)
  if (!parsed || parsed.protocol !== 'http:') return false
  return !isPrivateOrLoopbackHostname(parsed.hostname)
}

/** Same validation as the Host, for immediate inline feedback. */
export function validateBaseUrl(value: string, allowPlaintext: boolean): BaseUrlIssue | null {
  const raw = value.trim().replace(/\/+$/, '')
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return 'invalid_url'
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'unsupported_protocol'
  if (parsed.username || parsed.password) return 'credentials_in_url'
  if (
    parsed.protocol === 'http:' &&
    !allowPlaintext &&
    !isPrivateOrLoopbackHostname(parsed.hostname)
  ) {
    return 'plaintext_remote_forbidden'
  }
  if (parsed.search || parsed.hash) return 'query_not_allowed'
  return null
}

/** Loopback administration URL of a running local child. */
export function localAdminUrl(baseUrl: string | null | undefined): string | null {
  const trimmed = baseUrl?.trim().replace(/\/+$/, '') ?? ''
  return trimmed ? `${trimmed}/admin` : null
}
