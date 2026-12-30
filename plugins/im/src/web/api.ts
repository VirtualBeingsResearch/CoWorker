import type { WebApiService } from '@coworker/web-contracts'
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
} from './model.js'

export function createImApiClient(webApi: WebApiService) {
  const request = <T>(path: string, init?: RequestInit) => webApi.request<T>(path, init)
  return {
    fetchImNode: (signal?: AbortSignal) => request<ImNode>('/api/admin/im/node', { signal }),
    fetchImNetwork: async (signal?: AbortSignal): Promise<ImNetworkView | null> => {
      try {
        const data = await request<Partial<ImNetworkView>>('/api/admin/im/network', { signal })
        if (!data || !Array.isArray(data.endpoints) || !Array.isArray(data.candidates)) return null
        return data as ImNetworkView
      } catch {
        return null
      }
    },
    patchImNetwork: (public_endpoint: string | null) =>
      request<ImNetworkView & { pairing_code: string; card: Record<string, unknown> }>(
        '/api/admin/im/network',
        {
          method: 'PATCH',
          body: JSON.stringify({ public_endpoint }),
        },
      ),
    fetchPairingBundle: (signal?: AbortSignal) =>
      request<{ pairing_code: string; card: Record<string, unknown> }>('/api/admin/im/pairing', {
        signal,
      }),
    patchImSettings: (patch: Record<string, unknown>) =>
      request('/api/admin/im/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    fetchPeers: async (signal?: AbortSignal): Promise<ImPeer[]> => {
      const result = await request<{ peers: ImPeer[] }>('/api/admin/im/peers', { signal })
      return result.peers
    },
    addPeer: (pairing_code: string, note?: string) =>
      request<{ peer: ImPeer; pair_status?: 'static' | 'paired' | 'pending' | 'unreachable' }>(
        '/api/admin/im/peers',
        {
          method: 'POST',
          body: JSON.stringify({ pairing_code, ...(note?.trim() ? { note: note.trim() } : {}) }),
        },
      ),
    resendPeerPairing: (nodeId: string) =>
      request<{ peer: ImPeer; pair_status?: 'paired' | 'pending' | 'unreachable' }>(
        `/api/admin/im/peers/${encodeURIComponent(nodeId)}/resend-pairing`,
        { method: 'POST' },
      ),
    fetchPairInvites: async (signal?: AbortSignal): Promise<ImPairInvite[]> => {
      try {
        const result = await request<{ invites: ImPairInvite[] }>('/api/admin/im/pair-invites', {
          signal,
        })
        return Array.isArray(result.invites) ? result.invites : []
      } catch {
        return []
      }
    },
    createPairInvite: (input: {
      label?: string
      ttl_ms?: number
      max_uses?: number
      mode?: 'confirm' | 'auto_accept'
    }) =>
      request<ImPairInviteCreated>('/api/admin/im/pair-invites', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    revokePairInvite: (tokenId: string) =>
      request<{ revoked: boolean }>(`/api/admin/im/pair-invites/${encodeURIComponent(tokenId)}`, {
        method: 'DELETE',
      }),
    fetchPairRequests: async (signal?: AbortSignal): Promise<ImPairRequest[]> => {
      try {
        const result = await request<{ requests: ImPairRequest[] }>('/api/admin/im/pair-requests', {
          signal,
        })
        return Array.isArray(result.requests) ? result.requests : []
      } catch {
        return []
      }
    },
    respondPairRequest: (
      requestId: string,
      body: {
        decision: 'accept' | 'decline'
        re_enable?: boolean
        keep_loopback_endpoint?: boolean
      },
    ) =>
      request<{ request: ImPairRequest; peer?: ImPeer }>(
        `/api/admin/im/pair-requests/${encodeURIComponent(requestId)}/respond`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),
    patchPeer: (nodeId: string, patch: Record<string, unknown>) =>
      request<ImPeer>(`/api/admin/im/peers/${encodeURIComponent(nodeId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    deletePeer: (nodeId: string) =>
      request<{ deleted: boolean }>(`/api/admin/im/peers/${encodeURIComponent(nodeId)}`, {
        method: 'DELETE',
      }),
    fetchRooms: async (signal?: AbortSignal): Promise<ImRoom[]> => {
      const result = await request<{ rooms: ImRoom[] }>('/api/admin/im/rooms', { signal })
      return result.rooms
    },
    patchRoomQuota: (roomId: string, quota_bytes: number) =>
      request(`/api/admin/im/rooms/${encodeURIComponent(roomId)}/quota`, {
        method: 'PATCH',
        body: JSON.stringify({ quota_bytes }),
      }),
    retireRoom: (roomId: string) =>
      request<{ eviction_at: string }>(`/api/admin/im/rooms/${encodeURIComponent(roomId)}/retire`, {
        method: 'POST',
      }),
    purgeRoom: (roomId: string) =>
      request<{ removed_chunks: number }>(
        `/api/admin/im/rooms/${encodeURIComponent(roomId)}/purge`,
        { method: 'POST' },
      ),
    fetchRoomAudit: (roomId: string, actor: string, signal?: AbortSignal) => {
      const query = new URLSearchParams({ actor })
      return request<{ messages?: unknown[]; room?: Record<string, unknown> }>(
        `/api/admin/im/rooms/${encodeURIComponent(roomId)}/audit?${query.toString()}`,
        { signal },
      )
    },
    fetchRelayHealth: (signal?: AbortSignal) =>
      request<{
        health: { outbox?: unknown[] } & Record<string, unknown>
        attachment_bytes: number
      }>('/api/admin/im/relay', { signal }),
    flushOutbox: () =>
      request<{ flushed: boolean }>('/api/admin/im/relay/flush', { method: 'POST' }),
    dropExpiredChat: () =>
      request<{ dropped: boolean }>('/api/admin/im/relay/drop-expired-chat', { method: 'POST' }),
    fetchActorAttention: async (actor: string, signal?: AbortSignal) => {
      const result = await request<{ policy: unknown; rooms: ImRoom[] }>(
        `/api/admin/im/attention/${encodeURIComponent(actor)}`,
        { signal },
      )
      return { policy: normalizeInspection(result.policy), rooms: result.rooms }
    },
    fetchActorInvites: async (actor: string, signal?: AbortSignal): Promise<ImInvite[]> => {
      const result = await request<{ invites: ImInvite[] }>(
        `/api/admin/im/attention/${encodeURIComponent(actor)}/invites`,
        { signal },
      )
      return result.invites
    },
    setAttentionLock: async (
      ownerId: string,
      channelKey: string,
      mode: AttentionMode | null,
      reason = '',
    ): Promise<AttentionInspection> => {
      const result = await request<unknown>(attentionOwnerPath(ownerId, 'lock'), {
        method: 'POST',
        body: JSON.stringify(buildLockRequest(channelKey, mode, reason)),
      })
      return normalizeInspection(result)
    },
    setAttentionMode: async (
      ownerId: string,
      channelKey: string,
      mode: AttentionMode,
    ): Promise<AttentionInspection> => {
      const result = await request<unknown>(attentionOwnerPath(ownerId, 'policy'), {
        method: 'POST',
        body: JSON.stringify(buildChannelModeRequest(channelKey, mode)),
      })
      return normalizeInspection(result)
    },
    saveAttentionFocus: async (
      ownerId: string,
      focus: readonly string[],
    ): Promise<AttentionInspection> => {
      const result = await request<unknown>(attentionOwnerPath(ownerId, 'policy'), {
        method: 'POST',
        body: JSON.stringify(buildFocusRequest(focus)),
      })
      return normalizeInspection(result)
    },
    rollbackAttentionPolicy: async (
      ownerId: string,
      version: number,
    ): Promise<AttentionInspection> => {
      const result = await request<unknown>(attentionOwnerPath(ownerId, 'rollback'), {
        method: 'POST',
        body: JSON.stringify(buildRollbackRequest(version)),
      })
      return normalizeInspection(result)
    },
  }
}

export type ImApiClient = ReturnType<typeof createImApiClient>
