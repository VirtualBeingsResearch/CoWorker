/**
 * Authenticated HTTP bridge for the attention and rooms surfaces.
 *
 * Room, mailbox, and attention-snapshot routes are communication-token guarded
 * when the instance has an explicit token (and always behind Relay). The admin
 * console only stores the admin token, so it reads the effective communication
 * token through the admin API once per request and uses it for those reads.
 * Mutating attention routes stay on the admin Bearer token.
 */
import { adminApi } from '../../api/client';
import {
  attentionOwnerPath,
  buildChannelModeRequest,
  buildFocusRequest,
  buildLockRequest,
  buildRollbackRequest,
  buildRoomCreateRequest,
  buildRoomMessageRequest,
  buildRoomUpdateRequest,
  normalizeAttentionInspection,
  normalizeAttentionSnapshot,
  normalizeRoom,
  normalizeRoomMessages,
  normalizeRoomPostResult,
  normalizeRooms,
  normalizeUnreadChannels,
  roomApiPath,
  type AttentionInspection,
  type AttentionMode,
  type AttentionSnapshot,
  type RoomCreateDraft,
  type RoomCreateRequest,
  type RoomMember,
  type RoomMessage,
  type RoomPostResult,
  type RoomRecord,
  type RoomUpdateDraft,
  type RoomUpdateRequest,
  type UnreadChannelSummary,
} from './model';

export async function fetchCommunicationToken(): Promise<string> {
  const data = await adminApi<{ communication_token?: unknown }>('/api/admin/communication-token');
  return typeof data.communication_token === 'string' ? data.communication_token : '';
}

function communicationInit(token: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      ...init.headers,
      Authorization: `Bearer ${token}`,
    },
  };
}

export async function fetchAttentionSnapshot(token: string): Promise<AttentionSnapshot> {
  const raw = await adminApi<unknown>(
    '/api/attention/snapshot',
    communicationInit(token),
  );
  return normalizeAttentionSnapshot(raw);
}

export async function fetchMailboxUnread(
  token: string,
  ownerId: string,
): Promise<UnreadChannelSummary[]> {
  const query = new URLSearchParams({ owner: ownerId });
  const raw = await adminApi<unknown>(
    `/api/mailbox/unread?${query.toString()}`,
    communicationInit(token),
  );
  return normalizeUnreadChannels(raw);
}

export async function fetchRooms(token: string): Promise<RoomRecord[]> {
  const raw = await adminApi<unknown>(roomApiPath(), communicationInit(token));
  return normalizeRooms(raw);
}

export async function createRoom(
  token: string,
  draft: RoomCreateDraft,
): Promise<RoomRecord | null> {
  const body: RoomCreateRequest = buildRoomCreateRequest(draft);
  const raw = await adminApi<unknown>(roomApiPath(), communicationInit(token, {
    method: 'POST',
    body: JSON.stringify(body),
  }));
  return normalizeRoom(raw);
}

export async function updateRoom(
  token: string,
  roomId: string,
  draft: RoomUpdateDraft,
): Promise<RoomRecord | null> {
  const body: RoomUpdateRequest = buildRoomUpdateRequest(draft);
  const raw = await adminApi<unknown>(roomApiPath(roomId), communicationInit(token, {
    method: 'PATCH',
    body: JSON.stringify(body),
  }));
  return normalizeRoom(raw);
}

export async function deleteRoom(token: string, roomId: string): Promise<void> {
  await adminApi<unknown>(roomApiPath(roomId), communicationInit(token, { method: 'DELETE' }));
}

export async function fetchRoomMessages(
  token: string,
  roomId: string,
  limit = 100,
): Promise<RoomMessage[]> {
  const query = new URLSearchParams({ limit: String(limit) });
  const raw = await adminApi<unknown>(
    `${roomApiPath(roomId, 'messages')}?${query.toString()}`,
    communicationInit(token),
  );
  return normalizeRoomMessages(raw);
}

export async function postRoomMessage(
  token: string,
  roomId: string,
  content: string,
  sender: RoomMember | null,
): Promise<RoomPostResult> {
  const body = buildRoomMessageRequest(content, sender);
  const raw = await adminApi<unknown>(roomApiPath(roomId, 'messages'), communicationInit(token, {
    method: 'POST',
    body: JSON.stringify(body),
  }));
  return normalizeRoomPostResult(raw);
}

export async function setAttentionLock(
  ownerId: string,
  channelKey: string,
  mode: AttentionMode | null,
  reason = '',
): Promise<AttentionInspection> {
  const raw = await adminApi<unknown>(attentionOwnerPath(ownerId, 'lock'), {
    method: 'POST',
    body: JSON.stringify(buildLockRequest(channelKey, mode, reason)),
  });
  return normalizeAttentionInspection(raw);
}

export async function saveAttentionFocus(
  ownerId: string,
  focus: readonly string[],
): Promise<AttentionInspection> {
  const raw = await adminApi<unknown>(attentionOwnerPath(ownerId, 'policy'), {
    method: 'POST',
    body: JSON.stringify(buildFocusRequest(focus)),
  });
  return normalizeAttentionInspection(raw);
}

export async function saveAttentionChannelMode(
  ownerId: string,
  channelKey: string,
  mode: AttentionMode,
): Promise<AttentionInspection> {
  const raw = await adminApi<unknown>(attentionOwnerPath(ownerId, 'policy'), {
    method: 'POST',
    body: JSON.stringify(buildChannelModeRequest(channelKey, mode)),
  });
  return normalizeAttentionInspection(raw);
}

export async function rollbackAttentionPolicy(
  ownerId: string,
  version: number,
): Promise<AttentionInspection> {
  const raw = await adminApi<unknown>(attentionOwnerPath(ownerId, 'rollback'), {
    method: 'POST',
    body: JSON.stringify(buildRollbackRequest(version)),
  });
  return normalizeAttentionInspection(raw);
}
