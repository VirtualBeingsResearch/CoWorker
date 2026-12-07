import { describe, expect, it } from 'vitest'
import type { HumanImMessage, HumanImPeer } from '../src/client/api.js'
import { conversationLocale } from '../src/client/conversationLocale.js'
import {
  conversationRows,
  dmKey,
  matchesConversation,
  resolveConversation,
  roomKey,
  threadKey,
} from '../src/client/conversations.js'
import {
  decodeLocalRead,
  DM_HISTORY_LIMIT,
  encodeLocalRead,
  markLocalRead,
  noteIncomingDm,
  pruneDmHistory,
  type LocalRead,
} from '../src/client/localRead.js'
import type { InboxRow, RoomMessage, RoomView } from '../src/client/rooms/types.js'

const peer = {
  nodeId: 'paired',
  name: 'Workstation',
  endpoint: 'https://example.test',
  actors: ['Lin', 'Qian'],
} as HumanImPeer

function room(host: string, kind: RoomView['kind'] = 'group'): RoomView {
  return {
    host_node_id: host,
    room_id: 'shared-id',
    kind,
    name: 'Project room',
    actor: 'human',
    reachable: false,
    members: [],
    messages: [],
  } as unknown as RoomView
}

function event(from: string, to: string, roomId = 'shared-id'): InboxRow {
  return {
    id: `${from}-${to}`,
    type: 'room.migrated',
    room_id: roomId,
    timestamp: 0,
    details: {
      notice: {
        old_host_node_id: from,
        old_room_id: 'shared-id',
        new_host: { node_id: to },
        new_room_id: 'shared-id',
      },
    },
  }
}

function rows(
  rooms: RoomView[],
  options: { previews?: HumanImMessage[]; locale?: 0 | 1; localRead?: LocalRead } = {},
) {
  const language = options.locale ?? 0
  const strings = conversationLocale(language)
  return conversationRows({
    rooms,
    peers: [peer],
    previews: options.previews ?? [],
    localRead: options.localRead,
    aliases: { 'latest/shared-id': 'Local alias' },
    drafts: new Map([[roomKey('latest/shared-id'), 'Unsent room message']]),
    nodeId: 'local',
    locale: language ? 'zh-CN' : 'en',
    t: (key) => strings[key] ?? key,
  })
}

describe('unified conversation list', () => {
  it('merges peers and rooms with actor-specific previews, labels and host-scoped drafts', () => {
    const direct = {
      id: 'dm-1',
      peerNodeId: peer.nodeId,
      actorId: 'Qian',
      direction: 'outbound',
      text: 'Hello',
      timestamp: '2026-01-01T00:00:00.000Z',
      status: 'queued',
    } satisfies HumanImMessage
    const unified = rows([room('other'), room('latest', 'channel')], {
      previews: [direct],
      locale: 1,
    })
    expect(unified[0]).toMatchObject({
      key: dmKey('paired', 'Qian'),
      preview: 'Hello',
      state: 'status.queued',
    })
    expect(unified.find((row) => row.key === dmKey('paired', 'Lin'))?.preview).toBe('暂无消息')
    const channel = unified.find((row) => row.key === roomKey('latest/shared-id'))!
    expect(channel).toMatchObject({ kind: 'channel', title: 'Local alias', state: '草稿' })
    expect(matchesConversation(channel, 'ｌｏｃａｌ project 频道', '频道')).toBe(true)
    expect(matchesConversation(channel, 'unknown', '频道')).toBe(false)
    expect(unified.find((row) => row.key === roomKey('other/shared-id'))?.state).toBe(
      'Host 无法连接',
    )
    expect(threadKey('latest/shared-id', 'post')).not.toBe(threadKey('other/shared-id', 'post'))
  })

  it('keeps incoming DMs unread across outbound previews and local reloads', () => {
    const inbound: HumanImMessage = {
      id: 'incoming',
      peerNodeId: peer.nodeId,
      actorId: 'Qian',
      direction: 'inbound',
      text: 'private text',
      timestamp: '2026-01-01T00:00:00.000Z',
      status: 'received',
    }
    const outbound = { ...inbound, direction: 'outbound', status: 'sent' } as const
    const key = dmKey(peer.nodeId, inbound.actorId)
    const unread = (localRead: LocalRead, preview = outbound as HumanImMessage) =>
      rows([], { previews: [preview], localRead }).find((row) => row.key === key)?.unread
    expect(unread(new Map(), inbound)).toBe(true)
    expect(unread(new Map())).toBe(false)
    const pending = noteIncomingDm(new Map(), key, inbound)
    const persisted = encodeLocalRead(pending)
    expect(persisted).not.toContain(inbound.text)
    expect(unread(decodeLocalRead(persisted))).toBe(true)
    expect(unread(markLocalRead(pending, dmKey(peer.nodeId, 'Lin'), inbound.id))).toBe(true)
    const seen = markLocalRead(pending, key, inbound.id)
    expect(unread(seen, inbound)).toBe(false)
    expect(noteIncomingDm(seen, key, inbound)).toBe(seen)
    expect(unread(noteIncomingDm(seen, key, { ...inbound, id: 'delayed-inbound' }))).toBe(true)
    const fullWindow = Array.from({ length: DM_HISTORY_LIMIT }, (_, index) => ({
      id: `${index}`,
      timestamp: '2026-01-02T00:00:00.000Z',
    }))
    expect(unread(pruneDmHistory(pending, key, fullWindow.slice(1)))).toBe(true)
    expect(unread(pruneDmHistory(pending, key, fullWindow))).toBe(false)
    expect(decodeLocalRead('broken')).toEqual(new Map())
  })

  it('uses only locally viewed room messages, independent of shared receipts', () => {
    const incoming = {
      seq: 1,
      message_id: 'incoming',
      client_msg_id: 'incoming-client',
      speaker_name: 'Peer',
      speaker_node_id: 'remote',
      speaker_actor: 'human',
      content: 'Incoming message',
      created_at: '2026-01-01T00:00:00.000Z',
      attachments: [],
      mentions: [],
      mention_all: false,
      edit_version: 0,
      reactions: [],
    } satisfies RoomMessage
    const group = room('latest')
    group.messages = [
      incoming,
      { ...incoming, seq: 2, message_id: 'thread', thread_root_id: incoming.message_id },
      { ...incoming, seq: 3, message_id: 'own', speaker_node_id: 'local' },
      { ...incoming, seq: 4, message_id: 'recalled', recalled_at: incoming.created_at },
    ]
    const key = roomKey('latest/shared-id')
    const unread = (localRead: LocalRead, receipts: boolean) =>
      rows([{ ...group, read_receipts_enabled: receipts }], { localRead }).find(
        (row) => row.key === key,
      )?.unread
    const readThread = markLocalRead(new Map(), key, 'thread')
    expect(unread(new Map(), false)).toBe(true)
    expect(unread(readThread, true)).toBe(true)
    expect(unread(readThread, false)).toBe(true)
    expect(unread(markLocalRead(readThread, roomKey('other/shared-id'), 'incoming'), false)).toBe(
      true,
    )
    const readBoth = markLocalRead(readThread, key, 'incoming')
    expect(unread(decodeLocalRead(encodeLocalRead(readBoth)), false)).toBe(false)
    expect(unread(readBoth, true)).toBe(false)
  })

  it('follows persisted migrations after removal of the old view and scopes matching room ids by host', () => {
    const retired = room('retired')
    const current = room('latest')
    const other = room('other')
    const inbox = [event('middle', 'latest'), event('retired', 'middle')]
    const selected = roomKey('retired/shared-id')
    expect(resolveConversation(rows([retired, current, other]), selected, inbox)?.key).toBe(
      selected,
    )
    expect(resolveConversation(rows([current, other]), selected, inbox)?.key).toBe(
      roomKey('latest/shared-id'),
    )
    expect(resolveConversation(rows([other]), selected, inbox)).toBeUndefined()
    expect(
      resolveConversation(rows([current]), selected, [event('retired', 'latest', 'wrong')]),
    ).toBeUndefined()
    expect(
      resolveConversation(rows([current]), selected, [
        ...inbox.slice(1),
        event('middle', 'retired'),
      ]),
    ).toBeUndefined()
  })
})
