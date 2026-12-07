import { describe, expect, it } from 'vitest'
import type { HumanImMessage, HumanImPeer } from '../src/client/api.js'
import { conversationLocale } from '../src/client/conversationLocale.js'
import {
  createConversationPreferenceStore,
  type ConversationPreferences,
} from '../src/client/conversationPreferences.js'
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
  options: {
    previews?: HumanImMessage[]
    locale?: 0 | 1
    localRead?: LocalRead
    preferences?: ConversationPreferences
    peers?: readonly HumanImPeer[]
    roomNoticeIds?: ReadonlyMap<string, readonly string[]>
    unreadPrivateRooms?: ReadonlySet<string>
  } = {},
) {
  const language = options.locale ?? 0
  const strings = conversationLocale(language)
  return conversationRows({
    rooms,
    peers: options.peers ?? [peer],
    previews: options.previews ?? [],
    localRead: options.localRead,
    preferences: options.preferences,
    roomNoticeIds: options.roomNoticeIds,
    unreadPrivateRooms: options.unreadPrivateRooms,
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

  it('uses direct aliases in titles and matches aliases, peer names, and Actor IDs in search', () => {
    const store = createConversationPreferenceStore('local')
    const direct = dmKey(peer.nodeId, 'Lin')
    store.setAlias(direct, '  Design partner  ')
    store.setAlias(roomKey('latest/shared-id'), 'Ignored room alias')
    const project = () => rows([room('latest')], { preferences: store.getSnapshot() })
    const projected = project()
    const aliased = projected.find((row) => row.key === direct)!
    expect(aliased.title).toBe('Design partner')
    expect(matchesConversation(aliased, 'ｄｅｓｉｇｎ Workstation Lin', 'Direct')).toBe(true)
    expect(projected.find((row) => row.key === dmKey(peer.nodeId, 'Qian'))?.title).toBe('Qian')
    expect(projected.find((row) => row.key === roomKey('latest/shared-id'))?.title).toBe(
      'Local alias',
    )
    const singleActor = rows([], {
      preferences: store.getSnapshot(),
      peers: [{ ...peer, actors: ['Lin'] }],
    })[0]!
    expect(singleActor.title).toBe('Design partner')
    expect(matchesConversation(singleActor, 'Workstation', 'Direct')).toBe(true)
    store.setAlias(direct, '  ')
    expect(project().find((row) => row.key === direct)?.title).toBe('Lin')
  })

  it('sorts pinned conversations first by activity and keeps muted rows unread for the UI', () => {
    const pinnedRoom = roomKey('latest/shared-id')
    const pinnedDirect = dmKey(peer.nodeId, 'Lin')
    const freshDirect = dmKey(peer.nodeId, 'Qian')
    const store = createConversationPreferenceStore('local')
    store.setPinned(pinnedRoom, true)
    store.setPinned(pinnedDirect, true)
    store.setMuted(pinnedRoom, true)
    store.setMuted(pinnedDirect, true)
    const inbound: HumanImMessage = {
      id: 'pinned-incoming',
      peerNodeId: peer.nodeId,
      actorId: 'Lin',
      direction: 'inbound',
      text: 'Unread text',
      timestamp: '2026-01-01T00:00:00.000Z',
      status: 'received',
    }
    const project = () =>
      rows([room('other'), room('latest')], {
        preferences: store.getSnapshot(),
        roomNoticeIds: new Map([['latest/shared-id', ['joined']]]),
        unreadPrivateRooms: new Set(['latest/shared-id']),
        previews: [
          inbound,
          { ...inbound, id: 'fresh', actorId: 'Qian', timestamp: '2026-02-01T00:00:00.000Z' },
        ],
      })
    const sorted = project()
    expect(sorted.map((row) => row.key)).toEqual([
      pinnedDirect,
      pinnedRoom,
      freshDirect,
      roomKey('other/shared-id'),
    ])
    expect(sorted[0]).toMatchObject({
      pinned: true,
      muted: true,
      unread: true,
      preview: inbound.text,
    })
    expect(sorted[1]).toMatchObject({ pinned: true, muted: true, unread: true, roomNotice: true })
    expect(sorted[2]).toMatchObject({ pinned: false, muted: false, unread: true })
    store.setPinned(pinnedDirect, false)
    expect(project().map((row) => row.key)).toEqual([
      pinnedRoom,
      freshDirect,
      pinnedDirect,
      roomKey('other/shared-id'),
    ])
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

describe('local conversation preferences', () => {
  it('persists across panel opens and isolates identities, Actors, and room Hosts', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    }
    const direct = dmKey(peer.nodeId, 'Lin')
    const room = roomKey('host-a/shared-id')
    const one = createConversationPreferenceStore('node-one', storage)
    const two = createConversationPreferenceStore('node-two', storage)
    const observed: ConversationPreferences[] = []
    const dispose = one.subscribe(() => observed.push(one.getSnapshot()))
    one.setAlias(direct, 'Partner')
    one.setPinned(direct, true)
    one.setMuted(room, true)
    one.setPinned(direct, true)
    dispose()
    one.setMuted(direct, true)
    two.setMuted(direct, true)
    expect(observed).toHaveLength(3)
    expect(observed[0]!.get(direct)).toEqual({ alias: 'Partner', pinned: false, muted: false })
    const reload = createConversationPreferenceStore('node-one', storage)
    expect(reload.getSnapshot().get(direct)).toEqual({
      alias: 'Partner',
      pinned: true,
      muted: true,
    })
    expect(reload.getSnapshot().get(dmKey(peer.nodeId, 'Qian'))).toBeUndefined()
    expect(reload.getSnapshot().get(room)).toEqual({ pinned: false, muted: true })
    expect(reload.getSnapshot().get(roomKey('host-b/shared-id'))).toBeUndefined()
    expect(
      createConversationPreferenceStore('node-two', storage).getSnapshot().get(direct),
    ).toEqual({ pinned: false, muted: true })
    reload.setAlias(direct, '')
    reload.setPinned(direct, false)
    reload.setMuted(direct, false)
    expect(createConversationPreferenceStore('node-one', storage).getSnapshot().has(direct)).toBe(
      false,
    )
  })

  it('validates cached preferences and keeps working when browser storage is unavailable', () => {
    const direct = dmKey(peer.nodeId, 'Lin')
    const room = roomKey('host-a/shared-id')
    const thread = threadKey('host-a/shared-id', 'nested')
    const storage = {
      getItem: () =>
        JSON.stringify([
          [direct, { alias: ' Partner ', pinned: 'true', muted: true }],
          [room, { alias: 'Ignored', pinned: true, muted: 1 }],
          [thread, { alias: 'Ignored', muted: true }],
          ['__proto__', { pinned: true }],
          ['invalid'],
        ]),
      setItem: () => {
        throw new Error('unavailable')
      },
    }
    const store = createConversationPreferenceStore('local', storage)
    expect([...store.getSnapshot()]).toEqual([
      [direct, { alias: 'Partner', pinned: false, muted: true }],
      [room, { pinned: true, muted: false }],
    ])
    store.setPinned(direct, true)
    store.setMuted(thread, true)
    expect(store.getSnapshot().get(direct)?.pinned).toBe(true)
    expect(store.getSnapshot().has(thread)).toBe(false)
    expect(
      createConversationPreferenceStore('local', { ...storage, getItem: () => '{' }).getSnapshot()
        .size,
    ).toBe(0)
  })
})
