export const ATTENTION_MODES = ['immediate', 'digest', 'badge', 'mention_or_badge'] as const
export type AttentionMode = (typeof ATTENTION_MODES)[number]
export type AttentionInspection = {
  owner_id: string
  version: number
  updated_at: string
  l0_locks: Record<string, { mode: AttentionMode; reason?: string }>
  channel_defaults: Record<string, AttentionMode>
  active_focus: string[]
  history_versions: number[]
}
export type ImRoom = Record<string, unknown> & {
  room_id: string
  name?: string
  kind?: string
  owner_node_id?: string
  host_node_id?: string
  members?: unknown[]
  seq?: number
  attachment_bytes?: number
  quota_bytes?: number
  max_auto_hops?: number
}
export type ImPeer = Record<string, unknown> & {
  node_id: string
  name?: string
  endpoint?: string
  endpoints?: string[]
  reachability?: 'direct' | 'outbound_only'
  reverse_connected?: boolean
  enabled?: boolean
  reachable?: boolean
  allow_relay?: boolean
  pairing_state?: 'paired' | 'pending_outbound'
  pending_expires_at?: string
}
export type ImPairInvite = {
  token_id: string
  label?: string
  mode: 'confirm' | 'auto_accept'
  max_uses: number
  used_count: number
  pending_count: number
  status: 'active' | 'claimed' | 'consumed' | 'revoked' | 'expired'
  created_at: string
  expires_at: string
  revoked_at?: string
}
export type ImPairInviteCreated = {
  invite: ImPairInvite
  invite_code: string
}
export type ImPairRequest = {
  request_id: string
  token_id: string
  invite_label?: string
  requester_node_id: string
  requester_name: string
  requester_public_key: string
  requester_endpoint?: string
  requester_reachability?: 'direct' | 'outbound_only'
  requester_actors: string[]
  requester_capabilities: { participant: boolean; relay: boolean; host: boolean }
  requester_room_dm?: boolean
  note?: string
  loopback_warning?: boolean
  existing_disabled?: boolean
  created_at: string
  expires_at: string
  status: 'pending' | 'accepted' | 'declined' | 'expired'
}
export type ImSettings = {
  capabilities: { participant: boolean; relay: boolean; host: boolean }
  allow_auto_join_rooms: boolean
  allow_relay: boolean
  relay_locked: boolean
  max_auto_hops: number
  exposed_sprites: 'all' | 'none' | string[]
}
export type ImNode = {
  identity: Record<string, unknown> & { node_id: string; capabilities?: ImSettings['capabilities'] }
  name: string
  settings: ImSettings
  card: Record<string, unknown>
}
export type ImEndpointCandidate = {
  kind: 'tailscale' | 'tunnel' | 'configured'
  label: string
  url: string
}
export type ImNetworkView = {
  public_endpoint: string | null
  effective_endpoint?: string | null
  endpoint_source?: 'manual' | 'tunnel' | 'none'
  endpoints: string[]
  scope: 'direct_https' | 'loopback_only' | 'outbound_only' | 'missing_endpoint'
  reachability: 'direct' | 'outbound_only'
  tunnel_url: string | null
  tunnel_mode?: 'named' | 'quick' | null
  relay_connected: boolean
  relay_url: string | null
  candidates: ImEndpointCandidate[]
}
export type ImInvite = Record<string, unknown> & {
  invite_id?: string
  room_id?: string
  expires_at?: string
}

export function normalizeMaxAutoHops(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0
}

export function attentionOwnerPath(
  ownerId: string,
  action: 'lock' | 'policy' | 'rollback',
): string {
  const owner = ownerId.trim()
  if (!/^(?:main|sprite:[a-z0-9][a-z0-9_-]{0,47})$/.test(owner))
    throw new Error('invalid attention owner')
  return `/api/admin/attention/${encodeURIComponent(owner)}/${action}`
}

export function buildLockRequest(channelKey: string, mode: AttentionMode | null, reason = '') {
  const channel_key = channelKey.trim()
  if (!channel_key) throw new Error('channel_key is required')
  return { channel_key, mode, ...(reason.trim() ? { reason: reason.trim() } : {}) }
}

export function buildChannelModeRequest(channelKey: string, mode: AttentionMode) {
  const channel_key = channelKey.trim()
  if (!channel_key) throw new Error('channel_key is required')
  return { channel_key, mode }
}

export function buildFocusRequest(active_focus: readonly string[]) {
  return { active_focus: [...new Set(active_focus.map((value) => value.trim()).filter(Boolean))] }
}

export function buildRollbackRequest(version: number) {
  if (!Number.isInteger(version) || version < 1) throw new Error('invalid attention version')
  return { version }
}

export function normalizeInspection(value: unknown): AttentionInspection {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    owner_id: String(raw.owner_id || 'main'),
    version: Number(raw.version || 0),
    updated_at: String(raw.updated_at || ''),
    l0_locks:
      raw.l0_locks && typeof raw.l0_locks === 'object'
        ? (raw.l0_locks as AttentionInspection['l0_locks'])
        : {},
    channel_defaults:
      raw.channel_defaults && typeof raw.channel_defaults === 'object'
        ? (raw.channel_defaults as Record<string, AttentionMode>)
        : {},
    active_focus: Array.isArray(raw.active_focus)
      ? raw.active_focus.filter((item): item is string => typeof item === 'string')
      : [],
    history_versions: Array.isArray(raw.history_versions)
      ? raw.history_versions.map(Number).filter(Number.isFinite)
      : [],
  }
}
