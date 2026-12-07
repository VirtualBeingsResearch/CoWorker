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
import type { InboxRow, RoomView } from '../src/client/rooms/types.js'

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

function rows(rooms: RoomView[], options: { previews?: HumanImMessage[]; locale?: 0 | 1 } = {}) {
  const language = options.locale ?? 0
  const strings = conversationLocale(language)
  return conversationRows({
    rooms,
    peers: [peer],
    previews: options.previews ?? [],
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
