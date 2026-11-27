/**
 * Public URL helpers for requests, mirroring Python `api/request_urls.py`.
 *
 * A request forwarded through the end-to-end encrypted Relay reaches the app on
 * loopback (`http://127.0.0.1/...`). Asset links built from that URL are useless
 * to the Desktop updater, which rejects anything outside the Relay base
 * (`update_asset_outside_relay`). Python reads the Relay's public base from
 * unforgeable ASGI scope state; the TypeScript Relay client
 * (`@coworker/core` `relay/client.ts`) attaches the same facts as headers, so
 * they are validated here for mutual consistency before being trusted.
 */

export type HeaderGetter = (name: string) => string | undefined

const RELAY_PREFIX_RE = /^\/i\/[A-Za-z0-9_-]{1,64}(?:\/|$|\?|#)/
const HTTP_PROTOCOLS = new Set(['http:', 'https:'])

function isHttpUrl(url: URL): boolean {
  return HTTP_PROTOCOLS.has(url.protocol) && url.host.length > 0
}

function parseForwarded(raw: string | undefined): { proto: string; host: string } | null {
  if (!raw) return null
  const first = raw.split(',')[0] ?? ''
  const proto = /(?:^|;)\s*proto\s*=\s*"?([^";]+)"?/i.exec(first)?.[1]?.trim().toLowerCase()
  const host = /(?:^|;)\s*host\s*=\s*"?([^";]+)"?/i.exec(first)?.[1]?.trim()
  if (!proto || !host || !HTTP_PROTOCOLS.has(`${proto}:`)) return null
  return { proto: `${proto}:`, host }
}

/**
 * Public base URL (`<origin>/i/<instance_id>`) of the Relay tunnel a request
 * came through, or `null` when the request was not relayed or its Relay headers
 * are inconsistent and therefore not trustworthy.
 */
export function relayPublicBaseUrl(getHeader: HeaderGetter): string | null {
  if (getHeader('x-coworker-relay') !== 'v1') return null
  const instanceId = (getHeader('x-coworker-relay-instance') ?? '').trim()
  const target = (getHeader('x-coworker-relay-original-target') ?? '').trim()
  const prefix = `/i/${instanceId}`
  if (!instanceId || !RELAY_PREFIX_RE.test(target) || !target.startsWith(prefix)) return null

  const original = (getHeader('x-coworker-relay-original-url') ?? '').trim()
  if (original) {
    try {
      const url = new URL(original)
      if (isHttpUrl(url) && url.pathname.startsWith(prefix)) {
        return `${url.protocol}//${url.host}${prefix}`
      }
    } catch {
      // malformed original URL: fall back to the Forwarded header
    }
  }
  const forwarded = parseForwarded(getHeader('forwarded'))
  return forwarded ? `${forwarded.proto}//${forwarded.host}${prefix}` : null
}

/** Resolve the public base URL for a Desktop updater asset response. */
export function desktopUpdateAssetBaseUrl(requestUrl: string, getHeader: HeaderGetter): string {
  const relayBase = relayPublicBaseUrl(getHeader)
  if (relayBase) return relayBase
  const parsed = new URL(requestUrl)
  const fwdProto = getHeader('x-forwarded-proto')?.split(',')[0]?.trim()
  const fwdHost = getHeader('x-forwarded-host')?.split(',')[0]?.trim()
  const proto = fwdProto || parsed.protocol.replace(/:$/, '')
  const host = fwdHost || getHeader('host') || parsed.host
  return `${proto}://${host}`
}

/** Absolute download URL of one Desktop updater asset. */
export function desktopUpdateAssetUrl(
  requestUrl: string,
  getHeader: HeaderGetter,
  version: string,
  filename: string,
): string {
  const base = desktopUpdateAssetBaseUrl(requestUrl, getHeader).replace(/\/+$/, '')
  return `${base}/api/desktop-updates/assets/${encodeURIComponent(version)}/${encodeURIComponent(filename)}`
}
