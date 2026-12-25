import {
  decodePairingBundle,
  decodePairingInvite,
  IM_PAIRING_BUNDLE_PREFIX,
  IM_PAIRING_INVITE_PREFIX,
  type ImNodeReachability,
  type NodeCapabilities,
} from '@virtualbeings/im-proto/wire'
import { isLoopbackUrl, isSafeDirectUrl } from './pairing.js'
import type { ImPeer } from './peers.js'

const MAX_PAIRING_BYTES = 16 * 1024

export type PairingCodeWarning =
  'self_node' | 'expired' | 'loopback_only' | 'outbound_only_invite' | 'missing_endpoint'

export type EndpointReachabilityScope =
  'direct_https' | 'loopback_only' | 'outbound_only' | 'missing_endpoint'

export interface PairingCodeInspection {
  valid: boolean
  error?: 'empty' | 'too_long' | 'invalid_format' | 'invalid_identity' | 'self_node'
  kind?: 'invite' | 'bundle'
  version?: 1
  node_id?: string
  name?: string
  public_key?: string
  fingerprint?: string
  actors?: string[]
  capabilities?: NodeCapabilities
  reachability?: ImNodeReachability
  endpoints?: string[]
  endpoint?: string
  scope?: EndpointReachabilityScope
  token_id?: string
  expires_at?: string
  expired?: boolean
  warnings: PairingCodeWarning[]
}

export interface InspectPairingCodeOptions {
  localNodeId?: string
  nowMs?: number
}

export type ImDiagnosisIssueCode =
  | 'local_loopback_only'
  | 'peer_pending_approval'
  | 'peer_endpoint_missing'
  | 'peer_reverse_offline'
  | 'peer_disabled'
  | 'peer_never_verified'

export interface ImDiagnosisIssue {
  code: ImDiagnosisIssueCode
  severity: 'info' | 'warning' | 'error'
  peer_node_id?: string
  remediation: string
}

export interface ImPeerDiagnosis {
  node_id: string
  name: string
  enabled: boolean
  paired: boolean
  pairing_state?: 'paired' | 'pending_outbound'
  reachability?: ImNodeReachability
  endpoint?: string
  relay_url?: string
  relay_token_configured: boolean
  via_node_id?: string
  transport_mode: 'direct' | 'relay' | 'multi_hop' | 'reverse_stream' | 'unconfigured'
  reverse_connected: boolean
  online: boolean
  last_verified_at?: string
  outbound_endpoint_missing: boolean
  issues: ImDiagnosisIssue[]
}

export interface ImNodeDiagnosis {
  node: {
    node_id: string
    name: string
    reachability: ImNodeReachability
    endpoints: string[]
    scope: EndpointReachabilityScope
    capabilities: NodeCapabilities
    tunnel_url?: string | null
    relay_connected?: boolean
    relay_url?: string | null
  }
  peers: ImPeerDiagnosis[]
  issues: ImDiagnosisIssue[]
}

export function formatPublicKeyFingerprint(publicKey: string): string {
  return (publicKey.match(/.{1,4}/g) ?? []).slice(0, 5).join(' ')
}

export function classifyEndpointScope(
  endpoints: readonly string[],
  reachability?: ImNodeReachability,
): EndpointReachabilityScope {
  const safe = endpoints.map((item) => item.trim()).filter((item) => isSafeDirectUrl(item))
  if (safe.some((url) => url.startsWith('https://') && !isLoopbackUrl(url))) {
    return 'direct_https'
  }
  if (reachability === 'outbound_only') return 'outbound_only'
  if (safe.some((url) => isLoopbackUrl(url))) return 'loopback_only'
  return 'missing_endpoint'
}

export async function inspectPairingCode(
  code: string,
  options: InspectPairingCodeOptions = {},
): Promise<PairingCodeInspection> {
  const trimmed = typeof code === 'string' ? code.trim() : ''
  if (!trimmed) {
    return { valid: false, error: 'empty', warnings: [] }
  }
  if (new TextEncoder().encode(trimmed).byteLength > MAX_PAIRING_BYTES) {
    return { valid: false, error: 'too_long', warnings: [] }
  }
  const nowMs = options.nowMs ?? Date.now()
  if (trimmed.startsWith(IM_PAIRING_INVITE_PREFIX)) {
    try {
      const decoded = await decodePairingInvite(trimmed)
      const ext = decoded.peerExtension
      const rawEndpoints = [
        ...(decoded.card.url?.trim() ? [decoded.card.url.trim()] : []),
        ...(ext.endpoints ?? []),
      ].filter((value, index, list) => Boolean(value) && list.indexOf(value) === index)
      const endpoint = rawEndpoints[0]
      const scope = classifyEndpointScope(rawEndpoints, ext.reachability)
      const expired = Date.parse(decoded.expires_at) <= nowMs
      const warnings: PairingCodeWarning[] = []
      if (options.localNodeId && ext.node_id === options.localNodeId) warnings.push('self_node')
      if (expired) warnings.push('expired')
      if (scope === 'loopback_only') warnings.push('loopback_only')
      if (scope === 'outbound_only') warnings.push('outbound_only_invite')
      if (scope === 'missing_endpoint') warnings.push('missing_endpoint')
      return {
        valid: !warnings.includes('self_node'),
        ...(warnings.includes('self_node') ? { error: 'self_node' as const } : {}),
        kind: 'invite',
        version: 1,
        node_id: ext.node_id,
        name: decoded.card.name,
        public_key: ext.public_key,
        fingerprint: formatPublicKeyFingerprint(ext.public_key),
        actors: [...(ext.actors ?? ['main'])],
        capabilities: { ...ext.capabilities },
        ...(ext.reachability ? { reachability: ext.reachability } : {}),
        endpoints: rawEndpoints,
        ...(endpoint ? { endpoint } : {}),
        scope,
        token_id: decoded.token_id,
        expires_at: decoded.expires_at,
        expired,
        warnings,
      }
    } catch {
      return { valid: false, error: 'invalid_format', warnings: [] }
    }
  }
  if (!trimmed.startsWith(IM_PAIRING_BUNDLE_PREFIX) && !trimmed.startsWith('{')) {
    return { valid: false, error: 'invalid_format', warnings: [] }
  }
  try {
    const decoded = await decodePairingBundle(trimmed)
    const ext = decoded.peerExtension
    if (!ext) {
      return { valid: false, error: 'invalid_identity', warnings: [] }
    }
    const rawEndpoints = [
      ...(decoded.card.url?.trim() ? [decoded.card.url.trim()] : []),
      ...(ext.endpoints ?? []),
    ].filter((value, index, list) => Boolean(value) && list.indexOf(value) === index)
    const endpoint = rawEndpoints[0]
    const scope = classifyEndpointScope(rawEndpoints, ext.reachability)
    const warnings: PairingCodeWarning[] = []
    if (options.localNodeId && ext.node_id === options.localNodeId) warnings.push('self_node')
    if (scope === 'loopback_only') warnings.push('loopback_only')
    if (scope === 'missing_endpoint') warnings.push('missing_endpoint')
    return {
      valid: !warnings.includes('self_node'),
      ...(warnings.includes('self_node') ? { error: 'self_node' as const } : {}),
      kind: 'bundle',
      version: 1,
      node_id: ext.node_id,
      name: decoded.card.name,
      public_key: ext.public_key,
      fingerprint: formatPublicKeyFingerprint(ext.public_key),
      actors: [...(ext.actors ?? ['main'])],
      capabilities: { ...ext.capabilities },
      ...(ext.reachability ? { reachability: ext.reachability } : {}),
      endpoints: rawEndpoints,
      ...(endpoint ? { endpoint } : {}),
      scope,
      warnings,
    }
  } catch {
    return { valid: false, error: 'invalid_format', warnings: [] }
  }
}

export function buildPeerDiagnosis(peer: ImPeer, reverseConnected: boolean): ImPeerDiagnosis {
  const hasDirect = Boolean(peer.endpoint || peer.endpoints?.length)
  const hasRelay = Boolean(peer.relay_url)
  const hasMultiHop = Boolean(peer.via_node_id)
  const isReverse =
    reverseConnected || (!hasDirect && !hasRelay && peer.reachability === 'outbound_only')
  const transport_mode: ImPeerDiagnosis['transport_mode'] = hasMultiHop
    ? 'multi_hop'
    : hasRelay
      ? 'relay'
      : isReverse
        ? 'reverse_stream'
        : hasDirect
          ? 'direct'
          : 'unconfigured'
  const outbound_endpoint_missing =
    !hasDirect &&
    !hasRelay &&
    !hasMultiHop &&
    !reverseConnected &&
    peer.reachability !== 'outbound_only'
  const issues: ImDiagnosisIssue[] = []
  if (!peer.enabled) {
    issues.push({
      code: 'peer_disabled',
      severity: 'info',
      peer_node_id: peer.node_id,
      remediation: 'Re-enable this peer to resume inbound and outbound messaging.',
    })
  } else if (peer.pairing_state === 'pending_outbound') {
    issues.push({
      code: 'peer_pending_approval',
      severity: 'info',
      peer_node_id: peer.node_id,
      remediation: 'Wait for the remote approver to accept the friend request, or resend it.',
    })
  } else if (
    peer.reachability === 'outbound_only' &&
    !hasDirect &&
    !hasRelay &&
    !reverseConnected
  ) {
    issues.push({
      code: 'peer_reverse_offline',
      severity: 'info',
      peer_node_id: peer.node_id,
      remediation:
        'This peer uses outbound-only reverse delivery and is currently offline; messages will deliver automatically once it reconnects.',
    })
  } else if (outbound_endpoint_missing) {
    issues.push({
      code: 'peer_endpoint_missing',
      severity: 'warning',
      peer_node_id: peer.node_id,
      remediation:
        'Peer has no reachable outbound endpoint (e.g. remote loopback was stripped). Configure a reachable endpoint, relay, or reconnect via outbound-only reverse stream.',
    })
  } else if (!peer.online) {
    issues.push({
      code: 'peer_never_verified',
      severity: 'info',
      peer_node_id: peer.node_id,
      remediation: 'No recent verified traffic with this peer yet.',
    })
  }
  return {
    node_id: peer.node_id,
    name: peer.display_name || peer.name || peer.node_id,
    enabled: peer.enabled,
    paired: peer.paired,
    ...(peer.pairing_state ? { pairing_state: peer.pairing_state } : {}),
    ...(peer.reachability ? { reachability: peer.reachability } : {}),
    ...(peer.endpoint ? { endpoint: peer.endpoint } : {}),
    ...(peer.relay_url ? { relay_url: peer.relay_url } : {}),
    relay_token_configured: Boolean(peer.relay_token_configured),
    ...(peer.via_node_id ? { via_node_id: peer.via_node_id } : {}),
    transport_mode,
    reverse_connected: reverseConnected,
    online: peer.online,
    ...(peer.last_verified_at ? { last_verified_at: peer.last_verified_at } : {}),
    outbound_endpoint_missing,
    issues,
  }
}

export function buildNodeDiagnosis(input: {
  nodeId: string
  name: string
  reachability: ImNodeReachability
  endpoints: readonly string[]
  capabilities: NodeCapabilities
  peers: readonly ImPeer[]
  isReverseConnected: (nodeId: string) => boolean
  tunnelUrl?: string | null
  relayConnected?: boolean
  relayUrl?: string | null
}): ImNodeDiagnosis {
  const scope = classifyEndpointScope(input.endpoints, input.reachability)
  const peerDiagnoses = input.peers.map((peer) =>
    buildPeerDiagnosis(peer, input.isReverseConnected(peer.node_id)),
  )
  const issues: ImDiagnosisIssue[] = []
  if (scope === 'loopback_only' && !input.relayConnected) {
    issues.push({
      code: 'local_loopback_only',
      severity: 'info',
      remediation:
        'Node currently advertises only a loopback address (same-machine pairing). Configure a public HTTPS endpoint, Tunnel, or Relay for cross-device incoming invitations.',
    })
  }
  for (const peer of peerDiagnoses) {
    for (const issue of peer.issues) {
      if (issue.severity !== 'info' || issue.code === 'peer_pending_approval') {
        issues.push(issue)
      }
    }
  }
  return {
    node: {
      node_id: input.nodeId,
      name: input.name,
      reachability: input.reachability,
      endpoints: [...input.endpoints],
      scope,
      capabilities: { ...input.capabilities },
      ...(input.tunnelUrl !== undefined ? { tunnel_url: input.tunnelUrl } : {}),
      ...(input.relayConnected !== undefined ? { relay_connected: input.relayConnected } : {}),
      ...(input.relayUrl !== undefined ? { relay_url: input.relayUrl } : {}),
    },
    peers: peerDiagnoses,
    issues,
  }
}
