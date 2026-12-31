/* Peer room and event payload validation. Isomorphic: no Node imports. */

import type { PeerEventType, SignedInviteTicket } from './types.js'
import {
  ATTACHMENT_CHUNK_BYTES,
  MAX_PAIRING_NOTE_LENGTH,
  decodeBase64Url,
  isA2aAgentCardShape,
  isImNodeIdentityPublic,
  isPeerRelayFrame,
  nonEmpty,
  objectArray,
  optionalString,
  optionalStringOrNull,
  record,
  signatureIsValid,
  string,
  stringArray,
  validInteger,
  validNodeId,
  validPairTokenId,
  validPairTokenSecret,
  validRoomActor,
  validRoomId,
  validTimestamp,
} from './types.js'

export function validSealedRoomDmFrame(
  value: unknown,
  roomId: string,
  fromNodeId: string,
  toNodeId: string,
): boolean {
  const frame = record(value)
  if (
    !frame ||
    frame['room_id'] !== roomId ||
    frame['origin_node_id'] !== fromNodeId ||
    frame['priority'] !== 'chat' ||
    frame['hop_limit'] !== 0 ||
    !Number.isFinite(frame['expires_at']) ||
    !Array.isArray(frame['target_node_ids']) ||
    frame['target_node_ids'].length !== 1 ||
    frame['target_node_ids'][0] !== toNodeId ||
    !Array.isArray(frame['route_trace']) ||
    frame['route_trace'].length !== 1 ||
    frame['route_trace'][0] !== fromNodeId ||
    Object.keys(frame).some((key) => !ROOM_DM_FRAME_FIELDS.has(key))
  )
    return false

  // Limit encoded sizes before invoking the general relay frame decoder.
  const sealed = record(frame['encrypted'])
  if (!sealed || !Array.isArray(sealed['recipients']) || sealed['recipients'].length !== 1)
    return false
  const recipient = record(sealed['recipients'][0])
  return (
    Object.keys(sealed).length === 5 &&
    string(sealed['ephemeral_pub']) &&
    sealed['ephemeral_pub'].length === 43 &&
    string(sealed['nonce']) &&
    sealed['nonce'].length === 16 &&
    string(sealed['ciphertext']) &&
    sealed['ciphertext'].length <= 32 * 1024 &&
    recipient !== null &&
    Object.keys(recipient).length === 4 &&
    recipient['node_id'] === toNodeId &&
    string(recipient['wrap_nonce']) &&
    recipient['wrap_nonce'].length === 16 &&
    string(recipient['wrapped_dek']) &&
    recipient['wrapped_dek'].length === 64 &&
    isPeerRelayFrame(value)
  )
}
export const ROOM_DM_FRAME_FIELDS = new Set([
  'type',
  'event_id',
  'origin_node_id',
  'target_node_ids',
  'room_id',
  'priority',
  'hop_limit',
  'route_trace',
  'encrypted',
  'created_at',
  'expires_at',
])

export function validateInviteTicket(value: unknown): value is SignedInviteTicket {
  const item = record(value)
  if (
    !item ||
    !nonEmpty(item['invite_id']) ||
    !validRoomId(item['room_id']) ||
    !string(item['room_name']) ||
    !['group', 'channel', 'voice', 'space'].includes(String(item['room_kind'])) ||
    !isImNodeIdentityPublic(item['host']) ||
    !validNodeId(item['inviter_node_id']) ||
    (item['inviter_actor'] !== undefined && !nonEmpty(item['inviter_actor'])) ||
    (item['target_actor'] !== undefined &&
      (!nonEmpty(item['target_actor']) || !validNodeId(item['target_node_id']))) ||
    (item['target_node_id'] !== undefined && !validNodeId(item['target_node_id'])) ||
    !['direct', 'opt_in'].includes(String(item['mode'])) ||
    !['since_joined', 'recent_20', 'all'].includes(String(item['history_mode'])) ||
    !validTimestamp(item['issued_at']) ||
    !validTimestamp(item['expires_at']) ||
    !signatureIsValid(item['host_signature'])
  )
    return false
  return Date.parse(item['expires_at']) > Date.parse(item['issued_at'])
}

export function validatePeerRoomEvent(value: Record<string, unknown>): boolean {
  if (
    !validRoomId(value['room_id']) ||
    !validInteger(value['event_seq'], 1) ||
    !['edit', 'recall', 'reaction', 'member_changed'].includes(String(value['event_type']))
  )
    return false
  if (value['space_policy_removal'] !== undefined) {
    const parent = record(value['space_policy_removal'])
    if (
      value['event_type'] !== 'member_changed' ||
      value['removed'] !== true ||
      value['view'] !== undefined ||
      !nonEmpty(value['actor']) ||
      !validInteger(value['room_state_version'], 1) ||
      !parent ||
      Object.keys(parent).length !== 3 ||
      !validNodeId(parent['host_node_id']) ||
      !validRoomId(parent['room_id']) ||
      !validInteger(parent['room_state_version'], 1)
    )
      return false
  }
  if (value['event_type'] === 'member_changed') return true
  if (!nonEmpty(value['message_id']) || !validInteger(value['seq'], 1)) return false
  if (value['event_type'] === 'edit') {
    return (
      validInteger(value['edit_version'], 1) &&
      (value['content'] === undefined || string(value['content']))
    )
  }
  if (value['event_type'] === 'recall') {
    return (
      validTimestamp(value['recalled_at']) &&
      nonEmpty(value['recalled_by']) &&
      (value['content'] === undefined || value['content'] === '')
    )
  }
  return (
    ['add', 'remove'].includes(String(value['reaction'])) &&
    nonEmpty(value['emoji']) &&
    nonEmpty(value['member_id'])
  )
}
export function validatePeerEventPayload(type: PeerEventType, value: unknown): boolean {
  const item = record(value)
  if (!item) return false
  switch (type) {
    case 'peer.room.post':
      return (
        nonEmpty(item['client_msg_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        nonEmpty(item['speaker_actor']) &&
        string(item['speaker_name']) &&
        string(item['content']) &&
        (item['mentions'] === undefined || stringArray(item['mentions'])) &&
        (item['attachments'] === undefined || Array.isArray(item['attachments'])) &&
        optionalStringOrNull(item, 'reply_to_id') &&
        optionalStringOrNull(item, 'thread_root_id') &&
        (item['extra'] === undefined || record(item['extra']) !== null)
      )
    case 'peer.room.post_ack':
      return (
        nonEmpty(item['client_msg_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        ['accepted', 'duplicate', 'rejected'].includes(String(item['status'])) &&
        optionalString(item, 'message_id') &&
        (item['seq'] === undefined || validInteger(item['seq'], 1)) &&
        (item['accepted_at'] === undefined || validTimestamp(item['accepted_at'])) &&
        optionalString(item, 'error_code') &&
        optionalString(item, 'error_detail')
      )
    case 'peer.room.message':
      return (
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        validInteger(item['room_state_version']) &&
        record(item['message']) !== null &&
        stringArray(item['mentions']) &&
        (item['piggyback_ack'] === undefined ||
          Boolean(
            record(item['piggyback_ack']) &&
            nonEmpty(record(item['piggyback_ack'])!['client_msg_id']) &&
            validNodeId(record(item['piggyback_ack'])!['speaker_node_id']) &&
            validInteger(record(item['piggyback_ack'])!['seq'], 1),
          ))
      )
    case 'peer.room.action':
      return (
        nonEmpty(item['action_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        nonEmpty(item['actor']) &&
        nonEmpty(item['action']) &&
        record(item['params']) !== null
      )
    case 'peer.room.action_ack':
      return (
        nonEmpty(item['action_id']) &&
        validRoomId(item['room_id']) &&
        typeof item['ok'] === 'boolean' &&
        (item['result'] === undefined || record(item['result']) !== null) &&
        optionalString(item, 'error_code') &&
        optionalString(item, 'error_detail')
      )
    case 'peer.room.invite_delivery':
      return validateInviteTicket(item['ticket']) && optionalString(item, 'inviter_note')
    case 'peer.room.invite_response':
      return (
        nonEmpty(item['invite_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        ['accept', 'decline'].includes(String(item['decision'])) &&
        isImNodeIdentityPublic(item['invitee']) &&
        nonEmpty(item['actor']) &&
        string(item['display_name'])
      )
    case 'peer.room.invite_confirmed':
      return (
        nonEmpty(item['invite_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        ['joined', 'expired', 'revoked', 'rejected'].includes(String(item['status'])) &&
        (item['room_snapshot'] === undefined || record(item['room_snapshot']) !== null) &&
        (item['room_state_version'] === undefined || validInteger(item['room_state_version'])) &&
        (item['history_visible_from_seq'] === undefined ||
          validInteger(item['history_visible_from_seq'])) &&
        optionalString(item, 'error_code')
      )
    case 'peer.room.sync_request': {
      const cursor = record(item['cursor'])
      return (
        nonEmpty(item['sync_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        cursor !== null &&
        validInteger(cursor['after_seq']) &&
        validInteger(cursor['room_state_version']) &&
        validInteger(cursor['after_event_seq']) &&
        (item['limit'] === undefined ||
          (validInteger(item['limit'], 1) && Number(item['limit']) <= 500))
      )
    }
    case 'peer.room.sync_response':
      return (
        nonEmpty(item['sync_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        validInteger(item['room_state_version']) &&
        (item['room_snapshot'] === undefined || record(item['room_snapshot']) !== null) &&
        objectArray(item['messages']) &&
        objectArray(item['events']) &&
        validInteger(item['latest_seq']) &&
        validInteger(item['latest_event_seq']) &&
        typeof item['has_more'] === 'boolean'
      )
    case 'peer.room.dm':
      return (
        (item['phase'] === 'submit' || item['phase'] === 'delivery') &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        validNodeId(item['from_node_id']) &&
        validRoomActor(item['from_actor']) &&
        validNodeId(item['to_node_id']) &&
        validRoomActor(item['to_actor']) &&
        Object.keys(item).length === 8 &&
        validSealedRoomDmFrame(
          item['frame'],
          item['room_id'],
          item['from_node_id'],
          item['to_node_id'],
        )
      )
    case 'peer.dm':
      return (
        nonEmpty(item['dm_id']) &&
        nonEmpty(item['from_actor']) &&
        string(item['from_name']) &&
        nonEmpty(item['to_actor']) &&
        (item['room_id'] === undefined || validRoomId(item['room_id'])) &&
        (item['host_node_id'] === undefined ||
          (validRoomId(item['room_id']) && validNodeId(item['host_node_id']))) &&
        (item['to_node_id'] === undefined ||
          (validNodeId(item['host_node_id']) && validNodeId(item['to_node_id']))) &&
        string(item['content']) &&
        (item['attachments'] === undefined || Array.isArray(item['attachments'])) &&
        (item['extra'] === undefined || record(item['extra']) !== null)
      )
    case 'peer.pair.request':
      return (
        Object.keys(item).every((key) =>
          ['request_id', 'token_id', 'token_secret', 'requester_card', 'note'].includes(key),
        ) &&
        nonEmpty(item['request_id']) &&
        item['request_id'].length <= 128 &&
        validPairTokenId(item['token_id']) &&
        validPairTokenSecret(item['token_secret']) &&
        isA2aAgentCardShape(item['requester_card']) &&
        (item['note'] === undefined ||
          (string(item['note']) && item['note'].length <= MAX_PAIRING_NOTE_LENGTH))
      )
    case 'peer.pair.result':
      return (
        Object.keys(item).every((key) =>
          ['request_id', 'token_id', 'decision', 'responder_card'].includes(key),
        ) &&
        nonEmpty(item['request_id']) &&
        item['request_id'].length <= 128 &&
        validPairTokenId(item['token_id']) &&
        item['decision'] === 'accepted' &&
        isA2aAgentCardShape(item['responder_card'])
      )
    case 'peer.voice.presence':
      return (
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        nonEmpty(item['actor_id']) &&
        typeof item['joined'] === 'boolean' &&
        typeof item['muted'] === 'boolean' &&
        typeof item['cam_on'] === 'boolean' &&
        typeof item['screen_sharing'] === 'boolean' &&
        typeof item['live_streaming'] === 'boolean' &&
        validTimestamp(item['timestamp'])
      )
    case 'peer.voice.signal':
      return (
        validRoomId(item['room_id']) &&
        nonEmpty(item['session_id']) &&
        nonEmpty(item['from_actor']) &&
        nonEmpty(item['to_actor']) &&
        nonEmpty(item['signal_type']) &&
        record(item['data']) !== null
      )
    case 'peer.space.view':
      return (
        nonEmpty(item['space_id']) &&
        validNodeId(item['host_node_id']) &&
        validInteger(item['space_state_version']) &&
        typeof item['members_visible'] === 'boolean' &&
        Array.isArray(item['tags']) &&
        item['tags'].every((tag) =>
          Boolean(
            record(tag) &&
            nonEmpty(record(tag)!['tag_id']) &&
            string(record(tag)!['name']) &&
            optionalString(record(tag)!, 'color') &&
            optionalString(record(tag)!, 'description'),
          ),
        ) &&
        stringArray(item['self_tag_ids']) &&
        Array.isArray(item['visible_rooms']) &&
        item['visible_rooms'].every((room) => {
          const entry = record(room)
          return Boolean(
            entry &&
            validRoomId(entry['room_id']) &&
            validNodeId(entry['host_node_id']) &&
            ['group', 'channel', 'voice'].includes(String(entry['kind'])) &&
            string(entry['name']) &&
            stringArray(entry['access_tags']) &&
            ['any', 'all'].includes(String(entry['tag_match_mode'])),
          )
        })
      )
    case 'peer.relay.route_status':
      return (
        validRoomId(item['room_id']) &&
        ['upstream_down', 'upstream_up', 'downstream_down', 'downstream_up'].includes(
          String(item['state']),
        ) &&
        (item['affected_node_ids'] === undefined ||
          (stringArray(item['affected_node_ids']) &&
            item['affected_node_ids'].every(validNodeId))) &&
        optionalString(item, 'reason')
      )
    case 'peer.room.event':
      return validatePeerRoomEvent(item)
    case 'peer.blob.chunk': {
      if (
        !nonEmpty(item['attachment_id']) ||
        !/^[A-Za-z0-9_-]{43}$/.test(String(item['blob_token'])) ||
        !validInteger(item['chunk_index']) ||
        !nonEmpty(item['nonce']) ||
        !nonEmpty(item['ciphertext']) ||
        !/^[a-f0-9]{64}$/.test(String(item['chunk_sha256']))
      )
        return false
      try {
        const nonce = decodeBase64Url(String(item['nonce']))
        const ciphertext = decodeBase64Url(String(item['ciphertext']))
        return (
          nonce.length === 12 &&
          ciphertext.length >= 16 &&
          ciphertext.length <= ATTACHMENT_CHUNK_BYTES
        )
      } catch {
        return false
      }
    }
    case 'peer.blob.request':
      return (
        nonEmpty(item['attachment_id']) &&
        /^[A-Za-z0-9_-]{43}$/.test(String(item['blob_token'])) &&
        validNodeId(item['requester_node_id']) &&
        Array.isArray(item['chunk_indexes']) &&
        item['chunk_indexes'].length > 0 &&
        item['chunk_indexes'].length <= 1024 &&
        item['chunk_indexes'].every((index) => validInteger(index))
      )
    case 'peer.room.read_cursor':
    case 'peer.room.typing':
    case 'peer.room.ping':
      return true
  }
}

export function isSignedInviteTicket(value: unknown): value is SignedInviteTicket {
  return validateInviteTicket(value)
}
