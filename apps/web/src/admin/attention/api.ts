import { adminApi } from '../../api/client'
import {
  attentionOwnerPath,
  buildChannelModeRequest,
  buildFocusRequest,
  buildLockRequest,
  buildRollbackRequest,
  normalizeInspection,
  type AttentionInspection,
  type AttentionMode,
  type ImInvite,
  type ImNetworkView,
  type ImNode,
  type ImPairInvite,
  type ImPairInviteCreated,
  type ImPairRequest,
  type ImPeer,
  type ImRoom,
} from './model'

export const fetchImNode = () => adminApi<ImNode>('/api/admin/im/node')
export const fetchImNetwork = async (): Promise<ImNetworkView | null> => {
  try {
    const data = await adminApi<Partial<ImNetworkView>>('/api/admin/im/network')
    if (!data || !Array.isArray(data.endpoints) || !Array.isArray(data.candidates)) return null
    return data as ImNetworkView
  } catch {
    return null
  }
}
export const patchImNetwork = (public_endpoint: string | null) =>
  adminApi<ImNetworkView & { pairing_code: string; card: Record<string, unknown> }>(
    '/api/admin/im/network',
    {
      method: 'PATCH',
      body: JSON.stringify({ public_endpoint }),
    },
  )
export const fetchPairingBundle = () =>
  adminApi<{ pairing_code: string; card: Record<string, unknown> }>('/api/admin/im/pairing')
export const patchImSettings = (patch: Record<string, unknown>) =>
  adminApi('/api/admin/im/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
export async function fetchPeers(): Promise<ImPeer[]> {
  const result = await adminApi<{ peers: ImPeer[] }>('/api/admin/im/peers')
  return result.peers
}
export const addPeer = (pairing_code: string, note?: string) =>
  adminApi<{ peer: ImPeer; pair_status?: 'static' | 'paired' | 'pending' | 'unreachable' }>(
    '/api/admin/im/peers',
    {
      method: 'POST',
      body: JSON.stringify({ pairing_code, ...(note?.trim() ? { note: note.trim() } : {}) }),
    },
  )
export const resendPeerPairing = (nodeId: string) =>
  adminApi<{ peer: ImPeer; pair_status?: 'paired' | 'pending' | 'unreachable' }>(
    `/api/admin/im/peers/${encodeURIComponent(nodeId)}/resend-pairing`,
    { method: 'POST' },
  )
export async function fetchPairInvites(): Promise<ImPairInvite[]> {
  try {
    const result = await adminApi<{ invites: ImPairInvite[] }>('/api/admin/im/pair-invites')
    return Array.isArray(result.invites) ? result.invites : []
  } catch {
    return []
  }
}
export const createPairInvite = (input: {
  label?: string
  ttl_ms?: number
  max_uses?: number
  mode?: 'confirm' | 'auto_accept'
}) =>
  adminApi<ImPairInviteCreated>('/api/admin/im/pair-invites', {
    method: 'POST',
    body: JSON.stringify(input),
  })
export const revokePairInvite = (tokenId: string) =>
  adminApi<{ revoked: boolean }>(`/api/admin/im/pair-invites/${encodeURIComponent(tokenId)}`, {
    method: 'DELETE',
  })
export async function fetchPairRequests(): Promise<ImPairRequest[]> {
  try {
    const result = await adminApi<{ requests: ImPairRequest[] }>('/api/admin/im/pair-requests')
    return Array.isArray(result.requests) ? result.requests : []
  } catch {
    return []
  }
}
export const respondPairRequest = (
  requestId: string,
  body: { decision: 'accept' | 'decline'; re_enable?: boolean; keep_loopback_endpoint?: boolean },
) =>
  adminApi<{ request: ImPairRequest; peer?: ImPeer }>(
    `/api/admin/im/pair-requests/${encodeURIComponent(requestId)}/respond`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  )
export const patchPeer = (nodeId: string, patch: Record<string, unknown>) =>
  adminApi<ImPeer>(`/api/admin/im/peers/${encodeURIComponent(nodeId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
export const deletePeer = (nodeId: string) =>
  adminApi<{ deleted: boolean }>(`/api/admin/im/peers/${encodeURIComponent(nodeId)}`, {
    method: 'DELETE',
  })
export async function fetchRooms(): Promise<ImRoom[]> {
  const result = await adminApi<{ rooms: ImRoom[] }>('/api/admin/im/rooms')
  return result.rooms
}
export const patchRoomQuota = (roomId: string, quota_bytes: number) =>
  adminApi(`/api/admin/im/rooms/${encodeURIComponent(roomId)}/quota`, {
    method: 'PATCH',
    body: JSON.stringify({ quota_bytes }),
  })
export const retireRoom = (roomId: string) =>
  adminApi<{ eviction_at: string }>(`/api/admin/im/rooms/${encodeURIComponent(roomId)}/retire`, {
    method: 'POST',
  })
export const purgeRoom = (roomId: string) =>
  adminApi<{ removed_chunks: number }>(`/api/admin/im/rooms/${encodeURIComponent(roomId)}/purge`, {
    method: 'POST',
  })
export const fetchRoomAudit = (roomId: string, actor: string) => {
  const query = new URLSearchParams({ actor })
  return adminApi<{ messages?: unknown[]; room?: Record<string, unknown> }>(
    `/api/admin/im/rooms/${encodeURIComponent(roomId)}/audit?${query.toString()}`,
  )
}
export const fetchRelayHealth = () =>
  adminApi<{ health: { outbox?: unknown[] } & Record<string, unknown>; attachment_bytes: number }>(
    '/api/admin/im/relay',
  )
export const flushOutbox = () =>
  adminApi<{ flushed: boolean }>('/api/admin/im/relay/flush', { method: 'POST' })
export const dropExpiredChat = () =>
  adminApi<{ dropped: boolean }>('/api/admin/im/relay/drop-expired-chat', { method: 'POST' })
export const fetchActorAttention = async (actor: string) => {
  const result = await adminApi<{ policy: unknown; rooms: ImRoom[] }>(
    `/api/admin/im/attention/${encodeURIComponent(actor)}`,
  )
  return { policy: normalizeInspection(result.policy), rooms: result.rooms }
}
export async function fetchActorInvites(actor: string): Promise<ImInvite[]> {
  const result = await adminApi<{ invites: ImInvite[] }>(
    `/api/admin/im/attention/${encodeURIComponent(actor)}/invites`,
  )
  return result.invites
}
export async function setAttentionLock(
  ownerId: string,
  channelKey: string,
  mode: AttentionMode | null,
  reason = '',
): Promise<AttentionInspection> {
  const result = await adminApi<unknown>(attentionOwnerPath(ownerId, 'lock'), {
    method: 'POST',
    body: JSON.stringify(buildLockRequest(channelKey, mode, reason)),
  })
  return normalizeInspection(result)
}
export async function setAttentionMode(
  ownerId: string,
  channelKey: string,
  mode: AttentionMode,
): Promise<AttentionInspection> {
  const result = await adminApi<unknown>(attentionOwnerPath(ownerId, 'policy'), {
    method: 'POST',
    body: JSON.stringify(buildChannelModeRequest(channelKey, mode)),
  })
  return normalizeInspection(result)
}
export async function saveAttentionFocus(
  ownerId: string,
  focus: readonly string[],
): Promise<AttentionInspection> {
  const result = await adminApi<unknown>(attentionOwnerPath(ownerId, 'policy'), {
    method: 'POST',
    body: JSON.stringify(buildFocusRequest(focus)),
  })
  return normalizeInspection(result)
}
export async function rollbackAttentionPolicy(
  ownerId: string,
  version: number,
): Promise<AttentionInspection> {
  const result = await adminApi<unknown>(attentionOwnerPath(ownerId, 'rollback'), {
    method: 'POST',
    body: JSON.stringify(buildRollbackRequest(version)),
  })
  return normalizeInspection(result)
}
