import { describe, expect, it, vi } from 'vitest'
import { createImApi, errorCode, type ConnectionRpc } from '../src/client/api.js'
import { conversationRows, dmKey } from '@coworker/ui/im'
import { hasUnreadDm, markLocalRead, noteIncomingDm, type LocalRead } from '@coworker/ui/im'
import {
  canOpenRoomDm,
  projectRoomDmThreads,
  roomDmKey,
  type RoomDmMessage,
  type RoomDmRoom,
} from '@coworker/ui/im'
import { roomEn, roomZh } from '../src/client/rooms/locales.js'
import { memberProfile } from '@coworker/ui/im'
import type { ActorMember } from '@coworker/ui/im'

const ownId = 'human@local'
const scope = { roomId: 'room', hostNodeId: 'host-a', peerNodeId: 'sender', actorId: 'human' }
const otherHostScope = { ...scope, hostNodeId: 'host-b' }
const otherNodeScope = { ...scope, peerNodeId: 'other-sender' }
const member = (
  nodeId: string,
  available = true,
): ActorMember & { room_dm_key_available: boolean } => ({
  member_id: `human@${nodeId}`,
  node_id: nodeId,
  actor: 'human',
  role: 'member',
  tag_ids: [],
  history_visible_from_seq: 0,
  last_read_seq: 0,
  room_dm_key_available: available,
})
const room = (overrides: Partial<RoomDmRoom> = {}): RoomDmRoom =>
  ({
    room_id: scope.roomId,
    host_node_id: scope.hostNodeId,
    kind: 'group',
    name: 'Group',
    role: 'member',
    members_visible: true,
    allow_member_dm: true,
    member_dm_via_host: true,
    members: [member(scope.peerNodeId), member('local'), member(otherNodeScope.peerNodeId)],
    messages: [],
    tags: [],
    ...overrides,
  }) as RoomDmRoom
const inbound = (overrides: Partial<RoomDmMessage> = {}): RoomDmMessage => ({
  ...scope,
  id: 'same-id',
  text: 'Hello',
  direction: 'inbound',
  status: 'received',
  timestamp: '2026-05-01T00:00:00Z',
  ...overrides,
})

describe('room private chat client', () => {
  it('prefers an exact paired actor, and gates the room fallback by projection and kind', () => {
    const source = { memberId: `human@${scope.peerNodeId}` }
    for (const kind of ['group', 'channel'] as const) {
      expect(memberProfile(room({ kind }), source, ownId, [])?.roomRecipient).toEqual(scope)
    }
    expect(memberProfile(room({ kind: 'space' }), source, ownId, [])?.roomRecipient).toBeUndefined()
    expect(memberProfile(room({ kind: 'voice' }), source, ownId, [])?.roomRecipient).toBeUndefined()
    expect(memberProfile(room({ members_visible: false }), source, ownId, [])).toBeUndefined()
    expect(
      memberProfile(room(), source, ownId, [
        { nodeId: scope.peerNodeId, name: 'Peer', actors: ['human'] },
      ]),
    ).toMatchObject({ directRecipient: { nodeId: scope.peerNodeId, actor: 'human' } })
    expect(
      memberProfile(room(), source, ownId, [
        { nodeId: scope.peerNodeId, name: 'Peer', actors: ['human'] },
      ])?.roomRecipient,
    ).toBeUndefined()
    expect(canOpenRoomDm(room({ allow_member_dm: false }), scope, ownId)).toBe(false)
    expect(canOpenRoomDm(room({ member_dm_via_host: undefined }), scope, ownId)).toBe(false)
    expect(canOpenRoomDm(room({ members: [member(scope.peerNodeId, false)] }), scope, ownId)).toBe(
      false,
    )
    expect(canOpenRoomDm(room(), { ...scope, peerNodeId: 'local' }, ownId)).toBe(false)
    expect(canOpenRoomDm(room(), otherHostScope, ownId)).toBe(false)
  })

  it('discovers inbound-only threads in their exact room and preserves unread scope', () => {
    const first = inbound()
    const secondHost = inbound(otherHostScope)
    const secondNode = inbound(otherNodeScope)
    const supersedingReply = inbound({
      id: 'reply',
      direction: 'outbound',
      status: 'sent',
      timestamp: '2026-05-02T00:00:00Z',
    })
    const rooms = [
      room(),
      room({ host_node_id: 'host-b' }),
      room({ host_node_id: 'disabled', allow_member_dm: false }),
    ]
    const projection = projectRoomDmThreads(
      {
        latest: [first, supersedingReply],
        inbound: [
          first,
          secondHost,
          secondNode,
          inbound({ hostNodeId: 'disabled' }),
          inbound({ peerNodeId: 'access-lost' }),
        ],
      },
      rooms,
      ownId,
    )
    expect([...projection.threads]).toEqual([
      ['host-a/room', [supersedingReply, secondNode]],
      ['host-b/room', [secondHost]],
    ])
    expect(projection.inbound).toEqual([first, secondHost, secondNode])
    const unread = projection.inbound.reduce<LocalRead>(
      (current, message) => noteIncomingDm(current, roomDmKey(message), message),
      new Map(),
    )
    const read = markLocalRead(unread, roomDmKey(first), first.id)
    expect(hasUnreadDm(unread, roomDmKey(first), supersedingReply)).toBe(true)
    expect(hasUnreadDm(read, roomDmKey(first), first)).toBe(false)
    expect(hasUnreadDm(read, roomDmKey(secondHost), secondHost)).toBe(true)
    expect(hasUnreadDm(read, roomDmKey(secondNode), secondNode)).toBe(true)
    expect(hasUnreadDm(read, dmKey(first.peerNodeId, first.actorId))).toBe(false)
    expect(
      conversationRows({
        peers: [],
        rooms,
        previews: [],
        aliases: {},
        drafts: new Map(),
        nodeId: 'local',
        t: (key) => key,
        locale: 'en',
        unreadPrivateRooms: new Set(['host-b/room']),
      })
        .filter((row) => row.unread)
        .map((row) => row.key),
    ).toEqual([JSON.stringify(['room', 'host-b/room'])])
  })

  it('uses flat RPC scope, rejects crossed identities and requires accepted delivery', async () => {
    const sent = inbound({ direction: 'outbound', status: 'sent' })
    const call = vi
      .fn<ConnectionRpc['call']>()
      .mockResolvedValueOnce({ ok: true, value: { latest: [], inbound: [inbound()] } })
      .mockResolvedValueOnce({ ok: true, value: [inbound(otherHostScope)] })
      .mockResolvedValueOnce({ ok: true, value: sent })
      .mockResolvedValueOnce({ ok: true, value: { ...sent, status: 'queued' } })
      .mockResolvedValueOnce({ ok: false, error: { code: 'upstream_unreachable' } })
    const api = createImApi({ call })
    const signal = new AbortController().signal
    await expect(api.roomDmPreviews(signal)).resolves.toEqual({ latest: [], inbound: [inbound()] })
    await expect(api.roomDmMessages(scope, signal)).rejects.toThrow('unavailable')
    await expect(api.sendRoomDm(scope, 'Hello', signal)).resolves.toEqual(sent)
    await expect(api.sendRoomDm(scope, 'Hello', signal)).rejects.toThrow('unavailable')
    await expect(api.sendRoomDm(scope, 'Hello', signal).catch(errorCode)).resolves.toBe(
      'upstream_unreachable',
    )
    expect(call.mock.calls.map((call) => call[2])).toEqual([
      { method: 'listRoomDmPreviews', payload: {} },
      { method: 'listRoomDmMessages', payload: scope },
      ...Array.from({ length: 3 }, () => ({
        method: 'sendRoomDm',
        payload: { ...scope, text: 'Hello' },
      })),
    ])
  })

  it('deletes direct and room-scoped history through validated RPCs', async () => {
    const call = vi
      .fn<ConnectionRpc['call']>()
      .mockResolvedValueOnce({ ok: true, value: true })
      .mockResolvedValueOnce({ ok: true, value: true })
      .mockResolvedValueOnce({ ok: true, value: [] })
    const api = createImApi({ call })
    const signal = new AbortController().signal
    const direct = { peerNodeId: 'peer', actorId: 'human' }
    await expect(api.deleteDm(direct, signal)).resolves.toBe(true)
    await expect(api.deleteRoomDm(scope, signal)).resolves.toBe(true)
    await expect(api.deleteRoomDm(scope, signal)).rejects.toThrow('unavailable')
    expect(call.mock.calls.map((call) => call[2])).toEqual([
      { method: 'deleteDm', payload: direct },
      { method: 'deleteRoomDm', payload: scope },
      { method: 'deleteRoomDm', payload: scope },
    ])
  })

  it('provides English and Chinese encryption and delivery feedback', () => {
    expect(roomEn['rooms.dm.help']).toContain('end-to-end encrypted')
    expect(roomZh['rooms.dm.help']).toContain('端到端加密')
    expect(roomEn['rooms.dm.unreachable']).toContain('Delivery could not be confirmed')
    expect(roomZh['rooms.dm.unreachable']).toContain('无法确认送达')
  })
})
