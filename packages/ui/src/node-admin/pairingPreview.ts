/**
 * Pure, dependency-free structural preview for IM pairing codes (`im-pair:v1:` and `im-id:v1:`).
 * Intended strictly for pre-submit UX preview (node name, fingerprint, reachability scope,
 * expiry, and loopback warnings); cryptographic validation always stays on the host.
 */

const BUNDLE_PREFIX = 'im-id:v1:'
const INVITE_PREFIX = 'im-pair:v1:'
const PEER_EXT_URI = 'urn:virtualbeings:im-proto:v1'
const MAX_PREVIEW_BYTES = 16 * 1024

export type PairingPreviewWarning =
  'self_node' | 'expired' | 'loopback_only' | 'outbound_only_invite' | 'missing_endpoint'

export type PairingPreviewScope =
  'direct_https' | 'loopback_only' | 'outbound_only' | 'missing_endpoint'

export type PairingPreview =
  | {
      valid: false
      kind: 'invite' | 'bundle'
    }
  | {
      valid: true
      kind: 'invite' | 'bundle'
      nodeId: string
      name: string
      fingerprint: string
      endpoint?: string
      reachability?: 'direct' | 'outbound_only'
      scope: PairingPreviewScope
      actors: string[]
      expiresAt?: string
      expired: boolean
      warnings: PairingPreviewWarning[]
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function decodeBase64UrlUtf8(encoded: string): string | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  try {
    const binary = globalThis.atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

function formatFingerprint(publicKey: string): string {
  return (publicKey.match(/.{1,4}/g) ?? []).slice(0, 5).join(' ')
}

function classifyScope(
  endpoints: readonly string[],
  reachability?: 'direct' | 'outbound_only',
): PairingPreviewScope {
  if (
    endpoints.some((ep) => {
      try {
        const parsed = new URL(ep)
        return parsed.protocol === 'https:' && !isLoopbackUrl(ep)
      } catch {
        return false
      }
    })
  ) {
    return 'direct_https'
  }
  if (reachability === 'outbound_only') return 'outbound_only'
  if (endpoints.some((ep) => isLoopbackUrl(ep))) return 'loopback_only'
  return 'missing_endpoint'
}

export function parsePairingPreview(
  raw: string,
  options: { localNodeId?: string; nowMs?: number } = {},
): PairingPreview | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const isInvite = trimmed.startsWith(INVITE_PREFIX)
  const isBundle = trimmed.startsWith(BUNDLE_PREFIX)
  if (!isInvite && !isBundle) return null
  const kind: 'invite' | 'bundle' = isInvite ? 'invite' : 'bundle'
  if (new TextEncoder().encode(trimmed).byteLength > MAX_PREVIEW_BYTES) {
    return { valid: false, kind }
  }
  const encoded = trimmed.slice(isInvite ? INVITE_PREFIX.length : BUNDLE_PREFIX.length)
  const decodedText = decodeBase64UrlUtf8(encoded)
  if (!decodedText) return { valid: false, kind }
  let parsed: unknown
  try {
    parsed = JSON.parse(decodedText)
  } catch {
    return { valid: false, kind }
  }
  if (!isRecord(parsed)) return { valid: false, kind }
  const card = isRecord(parsed.card) ? parsed.card : !isInvite ? parsed : null
  if (!card || typeof card.name !== 'string' || !card.name.trim()) {
    return { valid: false, kind }
  }
  const capabilities = isRecord(card.capabilities) ? card.capabilities : null
  const extensions = Array.isArray(capabilities?.extensions) ? capabilities.extensions : []
  let peerParams: Record<string, unknown> | null = null
  for (const entry of extensions) {
    if (isRecord(entry) && entry.uri === PEER_EXT_URI && isRecord(entry.params)) {
      peerParams = entry.params
      break
    }
  }
  if (
    !peerParams ||
    typeof peerParams.node_id !== 'string' ||
    typeof peerParams.public_key !== 'string'
  ) {
    return { valid: false, kind }
  }
  const nodeId = peerParams.node_id
  const publicKey = peerParams.public_key
  const rawEndpoints = [
    ...(typeof card.url === 'string' && card.url.trim() ? [card.url.trim()] : []),
    ...(Array.isArray(peerParams.endpoints)
      ? peerParams.endpoints.filter(
          (item): item is string => typeof item === 'string' && Boolean(item.trim()),
        )
      : []),
  ].filter((value, index, list) => list.indexOf(value) === index)
  const reachability =
    peerParams.reachability === 'outbound_only'
      ? 'outbound_only'
      : peerParams.reachability === 'direct'
        ? 'direct'
        : undefined
  const scope = classifyScope(rawEndpoints, reachability)
  const actors = Array.isArray(peerParams.actors)
    ? peerParams.actors.filter((item): item is string => typeof item === 'string' && Boolean(item))
    : []
  const expiresAt =
    isInvite && typeof parsed.expires_at === 'string' ? parsed.expires_at : undefined
  const nowMs = options.nowMs ?? Date.now()
  const expired = Boolean(expiresAt && Date.parse(expiresAt) <= nowMs)
  const warnings: PairingPreviewWarning[] = []
  if (options.localNodeId && nodeId === options.localNodeId) warnings.push('self_node')
  if (expired) warnings.push('expired')
  if (scope === 'loopback_only') warnings.push('loopback_only')
  if (isInvite && scope === 'outbound_only') warnings.push('outbound_only_invite')
  if (scope === 'missing_endpoint') warnings.push('missing_endpoint')
  return {
    valid: true,
    kind,
    nodeId,
    name: card.name.trim(),
    fingerprint: formatFingerprint(publicKey),
    ...(rawEndpoints[0] ? { endpoint: rawEndpoints[0] } : {}),
    ...(reachability ? { reachability } : {}),
    scope,
    actors,
    ...(expiresAt ? { expiresAt } : {}),
    expired,
    warnings,
  }
}
