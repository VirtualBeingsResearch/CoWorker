import {
  composerDocumentFromText,
  type ComposerDocument,
} from '@coworker/ui/patterns/composerDocument'
import { describe, expect, it } from 'vitest'
import type { HumanImMessage, HumanImPeer } from '../src/client/api.js'
import { conversationLocale } from '../src/client/conversationLocale.js'
import { createConversationPreferenceStore, type ConversationPreferences } from '@coworker/ui/im'
import {
  PERSONAL_SPACE_ID,
  conversationRows,
  conversationSections,
  dmKey,
  isRoomConversation,
  matchesConversation,
  resolveConversation,
  roomKey,
  spaceContextSections,
  threadKey,
} from '@coworker/ui/im'
import {
  decodeLocalRead,
  DM_HISTORY_LIMIT,
  encodeLocalRead,
  hasUnreadDm,
  hasUnreadRoomDmReminder,
  markLocalRead,
  noteIncomingDm,
  pruneDmHistory,
  type LocalRead,
} from '@coworker/ui/im'
import { roomDmKey, type RoomDmMessage, type RoomDmRoom, type RoomDmScope } from '@coworker/ui/im'
import { keyOf, type RoomMessage, type RoomView } from '@coworker/ui/im'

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

const scopedRecipient = {
  hostNodeId: 'latest',
  roomId: 'shared-id',
  peerNodeId: 'paired',
  actorId: 'Lin',
}
const roomDmPreview: RoomDmMessage = {
  ...scopedRecipient,
  id: 'scoped-incoming',
  direction: 'inbound',
  status: 'received',
  text: 'Room private text',
  timestamp: '2026-01-02T00:00:00.000Z',
}

function dmRoom(host = 'latest', overrides: Partial<RoomDmRoom> = {}): RoomDmRoom {
  const member = (node_id: string, actor: string) => ({
    member_id: `${actor}@${node_id}`,
    node_id,
    actor,
    role: 'member' as const,
    tag_ids: [],
    history_visible_from_seq: 1,
    last_read_seq: 0,
    room_dm_key_available: true,
  })
  return {
    ...room(host),
    allow_member_dm: true,
    member_dm_via_host: true,
    history_visible_from_seq: 1,
    members: [member('local', 'human'), member('paired', 'Lin'), member('paired', 'Qian')],
    ...overrides,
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
    roomDmMessages?: ReadonlyMap<string, readonly RoomDmMessage[]>
    openedRoomDms?: readonly RoomDmScope[]
    drafts?: ReadonlyMap<string, ComposerDocument>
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
    roomDmMessages: options.roomDmMessages,
    openedRoomDms: options.openedRoomDms,
    aliases: { 'latest/shared-id': 'Local alias' },
    drafts:
      options.drafts ??
      new Map([[roomKey('latest/shared-id'), composerDocumentFromText('Unsent room message')]]),
    nodeId: 'local',
    locale: language ? 'zh-CN' : 'en',
    t: (key) => strings[key] ?? key,
  })
}

describe('unified conversation list', () => {
  it('groups joined child rooms by host-scoped links and preserves their Space in search', () => {
    const group = room('primary')
    group.parent_space = { host_node_id: 'owner-space', room_id: 'shared-id' }
    const channel = room('remote', 'channel')
    const other = room('unrelated', 'channel')
    const links = [channel, group].map(({ host_node_id, room_id, kind, name }, order) => ({
      host_node_id,
      room_id,
      kind: kind as 'channel' | 'group',
      name,
      order,
      access_tags: [],
      tag_match_mode: 'any' as const,
    }))
    const space = { ...room('owner-space', 'space'), name: 'Studio', visible_rooms: links }
    const mirror = { ...room('another-space', 'space'), visible_rooms: [links[1]!] }
    const projected = rows([other, mirror, group, space, channel])
    const grouped = conversationSections(projected, () => true)
    expect(grouped.direct).toHaveLength(2)
    expect(grouped.rooms.map((row) => row.key)).toEqual([roomKey(keyOf(other))])
    expect(grouped.spaces.find(({ row }) => row.key === roomKey(keyOf(mirror)))?.children).toEqual(
      [],
    )
    expect(
      grouped.spaces
        .find(({ row }) => row.key === roomKey(keyOf(space)))
        ?.children.map((row) => row.key),
    ).toEqual([roomKey(keyOf(channel)), roomKey(keyOf(group))])
    const childKey = roomKey(keyOf(channel))
    const filtered = conversationSections(projected, (row) => row.key === childKey)
    expect(
      filtered.spaces.map(({ row, children }) => [row.title, children.map((row) => row.kind)]),
    ).toEqual([['Studio', ['channel']]])
    expect(filtered.rooms).toEqual([])
  })

  it('excludes voice rooms from the conversation view pending the voice delivery', () => {
    const voice = room('remote', 'voice')
    const group = room('primary')
    const projected = rows([voice, group])
    const sections = conversationSections(projected, () => true)
    expect(sections.rooms.map((row) => row.key)).toEqual([roomKey(keyOf(group))])
    expect(sections.spaces).toEqual([])
    const view = spaceContextSections({
      rows: projected,
      activeSpace: PERSONAL_SPACE_ID,
      query: 'Project room',
      kindLabel: (kind) => kind,
    })
    expect(view.search.rooms.map(({ row }) => row.key)).toEqual([roomKey(keyOf(group))])
    const listed = spaceContextSections({
      rows: projected,
      activeSpace: PERSONAL_SPACE_ID,
      query: '',
      kindLabel: (kind) => kind,
    })
    expect(listed.groups.map((row) => row.key)).toEqual([roomKey(keyOf(group))])
  })

  it.each([
    [0, 'Direct messages', 'Rooms in {name}'],
    [1, '私聊', '{name} 的子房间'],
  ] as const)(
    'localizes the sidebar section and Space disclosure in locale %i',
    (language, direct, disclosure) => {
      const strings = conversationLocale(language)
      expect(strings['conversations.sections.direct']).toBe(direct)
      expect(strings['conversations.spaceChildren']).toBe(disclosure)
    },
  )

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

  it('sorts pinned conversations first by activity and keeps unread state while muted', () => {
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

  it('shows scoped room DMs with member names and per-conversation draft, recency, and unread state', () => {
    const group = dmRoom('latest', {
      messages: [
        {
          seq: 1,
          speaker_name: 'Lin from Project',
          speaker_actor: 'Lin',
          speaker_node_id: 'paired',
          content: 'Group message',
          created_at: '2026-01-01T00:00:00.000Z',
          attachments: [],
          mentions: [],
          mention_all: false,
          message_id: 'group-message',
          client_msg_id: 'group-client-message',
          edit_version: 0,
          reactions: [],
        },
      ],
    })
    const key = roomDmKey(scopedRecipient)
    const other = { ...scopedRecipient, actorId: 'Qian' }
    const otherKey = roomDmKey(other)
    const latest: RoomDmMessage = {
      ...roomDmPreview,
      id: 'outbound',
      direction: 'outbound',
      status: 'failed',
      timestamp: '2026-02-01T00:00:00.000Z',
      text: 'Latest reply',
    }
    const read = noteIncomingDm(new Map(), key, roomDmPreview)
    const options = {
      roomDmMessages: new Map([[keyOf(group), [latest, roomDmPreview]]]),
      openedRoomDms: [scopedRecipient, other],
      unreadPrivateRooms: new Set([keyOf(group)]),
      drafts: new Map([[otherKey, composerDocumentFromText('Unsent private message')]]),
      localRead: read,
    }
    const list = rows([group], options)
    expect(list[0]).toMatchObject({
      kind: 'room-dm',
      key,
      room: group,
      scope: scopedRecipient,
      title: 'Lin from Project',
      subtitle: 'Local alias',
      preview: latest.text,
      time: Date.parse(latest.timestamp),
      state: 'status.failed',
      unread: true,
    })
    expect(list[0]?.kind === 'room-dm' && list[0].scope).toEqual(scopedRecipient)
    expect(list.filter((row) => row.key === key)).toHaveLength(1)
    expect(matchesConversation(list[0]!, 'Lin local private chats', 'Private chats')).toBe(true)
    expect(list.find((row) => row.key === otherKey)).toMatchObject({
      title: 'Qian',
      preview: 'Unsent private message',
      state: 'Draft',
      time: undefined,
      unread: false,
    })
    expect(list.find((row) => row.key === dmKey('paired', 'Lin'))?.unread).toBe(false)
    expect(list.find((row) => row.key === roomKey(keyOf(group)))?.unread).toBe(true)
    expect(
      rows([group], { ...options, localRead: markLocalRead(read, key, roomDmPreview.id) })[0]
        ?.unread,
    ).toBe(false)
  })

  it('requires current access for each room DM preview and opened scope', () => {
    const key = roomDmKey(scopedRecipient)
    const project = (
      group: RoomDmRoom,
      preview: RoomDmMessage = roomDmPreview,
      scope = scopedRecipient,
    ) =>
      rows([group], {
        roomDmMessages: new Map([[keyOf(group), [preview]]]),
        openedRoomDms: [scope],
        drafts: new Map([[key, composerDocumentFromText('Unsent private message')]]),
      }).filter((row) => row.kind === 'room-dm')
    const group = dmRoom()
    for (const current of [
      { ...group, archived: true as const },
      { ...group, kind: 'space' as const },
      { ...group, allow_member_dm: false },
      { ...group, member_dm_via_host: false },
      { ...group, actor: 'another-local-actor' },
      { ...group, members: group.members.filter((member) => member.actor !== 'Lin') },
      {
        ...group,
        members: group.members.map((member) => ({ ...member, room_dm_key_available: false })),
      },
      dmRoom('other'),
    ])
      expect(project(current)).toEqual([])
    for (const scope of [
      { ...scopedRecipient, hostNodeId: 'wrong-host' },
      { ...scopedRecipient, roomId: 'wrong-room' },
      { ...scopedRecipient, actorId: 'wrong-actor' },
      { ...scopedRecipient, peerNodeId: 'local', actorId: 'human' },
    ])
      expect(project(group, { ...roomDmPreview, ...scope }, scope)).toEqual([])
    expect(project(group)).toMatchObject([{ key }])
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

  it('resolves an existing conversation by key and returns undefined once removed', () => {
    const current = room('latest')
    const other = room('other')
    const selected = roomKey('latest/shared-id')
    const list = rows([current, other])
    expect(resolveConversation(list, selected)?.key).toBe(selected)
    expect(isRoomConversation(resolveConversation(list, selected)!)).toBe(true)
    expect(resolveConversation(rows([other]), selected)).toBeUndefined()
  })

  it('partitions personal space and collaboration spaces with Element-style DM projection, pinned mixing, cross-space unread, and global search', () => {
    const member = (node_id: string, actor: string) => ({
      member_id: `${actor}@${node_id}`,
      node_id,
      actor,
      role: 'member' as const,
      tag_ids: [],
      history_visible_from_seq: 1,
      last_read_seq: 0,
      room_dm_key_available: true,
    })
    const outsider: HumanImPeer = {
      nodeId: 'outside',
      name: 'Outsider',
      endpoint: 'https://outside.test',
      actors: ['Bao'],
    }
    const childGroup = dmRoom('space-host', {
      room_id: 'design-group',
      name: 'Design sync',
      kind: 'group',
      parent_space: { host_node_id: 'space-host', room_id: 'studio-space' },
      members: [member('local', 'human'), member('paired', 'Lin')],
    })
    const childChannel = {
      ...room('space-host', 'channel'),
      room_id: 'announcements',
      name: 'Release notes',
      parent_space: { host_node_id: 'space-host', room_id: 'studio-space' },
      members: [member('local', 'human')],
    } as unknown as RoomView
    const standaloneGroup = {
      ...room('local', 'group'),
      room_id: 'friends',
      name: 'Weekend',
      members: [member('local', 'human')],
    } as unknown as RoomView
    const standaloneDmRoom = dmRoom('local', {
      room_id: 'book-club',
      name: 'Book club',
      members: [member('local', 'human'), member('outside', 'Bao')],
    })
    const space = {
      ...room('space-host', 'space'),
      room_id: 'studio-space',
      name: 'Studio Space',
      member_count: 3,
      members: [member('local', 'human'), member('paired', 'Lin')],
      visible_rooms: [childGroup, childChannel].map(
        ({ host_node_id, room_id, kind, name }, order) => ({
          host_node_id,
          room_id,
          kind: kind as 'group' | 'channel',
          name,
          order,
          access_tags: [],
          tag_match_mode: 'any' as const,
        }),
      ),
    } as unknown as RoomView

    const spaceRoomDmScope: RoomDmScope = {
      hostNodeId: 'space-host',
      roomId: 'design-group',
      peerNodeId: 'paired',
      actorId: 'Lin',
    }
    const standaloneRoomDmScope: RoomDmScope = {
      hostNodeId: 'local',
      roomId: 'book-club',
      peerNodeId: 'outside',
      actorId: 'Bao',
    }
    const spaceRoomDmMsg: RoomDmMessage = {
      ...spaceRoomDmScope,
      id: 'space-room-dm-1',
      direction: 'inbound',
      status: 'received',
      text: 'Can you review the mockup?',
      timestamp: '2026-03-02T00:00:00.000Z',
    }
    const outsiderDmMsg: HumanImMessage = {
      id: 'outsider-dm-1',
      peerNodeId: 'outside',
      actorId: 'Bao',
      direction: 'inbound',
      text: 'Coffee later?',
      timestamp: '2026-03-03T00:00:00.000Z',
      status: 'received',
    }

    const store = createConversationPreferenceStore('local')
    store.setPinned(dmKey('paired', 'Lin'), true)
    store.setPinned(roomKey(keyOf(standaloneGroup)), true)
    store.setPinned(roomKey(keyOf(childChannel)), true)

    const allRows = rows([space, childGroup, childChannel, standaloneGroup, standaloneDmRoom], {
      peers: [peer, outsider],
      previews: [outsiderDmMsg],
      preferences: store.getSnapshot(),
      roomDmMessages: new Map([[keyOf(childGroup), [spaceRoomDmMsg]]]),
      openedRoomDms: [spaceRoomDmScope, standaloneRoomDmScope],
      drafts: new Map(),
    })

    const spaceId = roomKey(keyOf(space))
    const personalView = spaceContextSections({
      rows: allRows,
      activeSpace: PERSONAL_SPACE_ID,
      query: '',
      kindLabel: (kind) => kind,
    })

    // Personal space mixes pinned direct DMs and pinned standalone rooms,
    // keeps Space child rooms and Space child room-dms out of personal space,
    // and flags unread activity in Studio Space via hasOtherUnread.
    expect(personalView.activeSpace).toBe(PERSONAL_SPACE_ID)
    expect(personalView.pinned.map((row) => row.key)).toEqual([
      dmKey('paired', 'Lin'),
      roomKey(keyOf(standaloneGroup)),
    ])
    expect(personalView.direct.map((row) => row.key)).toEqual([
      dmKey('outside', 'Bao'),
      roomDmKey(standaloneRoomDmScope),
      dmKey('paired', 'Qian'),
    ])
    expect(personalView.groups.map((row) => row.key)).toEqual([roomKey(keyOf(standaloneDmRoom))])
    expect(personalView.channels).toEqual([])
    expect(personalView.hasOtherUnread).toBe(true)
    expect(personalView.spaces).toMatchObject([
      { id: spaceId, host: 'space-host', memberCount: 3, unreadCount: 1, hasAlert: true },
    ])

    // Switching to Studio Space projects both its child-room room-dm AND
    // paired direct DMs for Space members (Lin), without showing non-members (Qian, Bao).
    const spaceView = spaceContextSections({
      rows: allRows,
      activeSpace: spaceId,
      query: '',
      kindLabel: (kind) => kind,
    })
    expect(spaceView.activeSpace).toBe(spaceId)
    expect(spaceView.activeSpaceRow?.key).toBe(spaceId)
    expect(spaceView.pinned.map((row) => row.key)).toEqual([
      dmKey('paired', 'Lin'),
      roomKey(keyOf(childChannel)),
    ])
    expect(spaceView.groups.map((row) => row.key)).toEqual([roomKey(keyOf(childGroup))])
    expect(spaceView.channels).toEqual([])
    expect(spaceView.direct.map((row) => row.key)).toEqual([roomDmKey(spaceRoomDmScope)])
    // Outsider Bao has an unread DM in personal space that is NOT visible in Studio Space.
    expect(spaceView.hasOtherUnread).toBe(true)

    // Muting Bao's unread DM suppresses cross-space unread alert when viewing Studio Space.
    store.setMuted(dmKey('outside', 'Bao'), true)
    const mutedRows = rows([space, childGroup, childChannel, standaloneGroup, standaloneDmRoom], {
      peers: [peer, outsider],
      previews: [outsiderDmMsg],
      preferences: store.getSnapshot(),
      roomDmMessages: new Map([[keyOf(childGroup), [spaceRoomDmMsg]]]),
      openedRoomDms: [spaceRoomDmScope, standaloneRoomDmScope],
      drafts: new Map(),
    })
    const mutedSpaceView = spaceContextSections({
      rows: mutedRows,
      activeSpace: spaceId,
      query: '',
      kindLabel: (kind) => kind,
    })
    expect(mutedSpaceView.hasOtherUnread).toBe(false)

    // Global cross-space search finds Space rooms even when activeSpace is personal,
    // and attaches the owning Space metadata for automatic switching.
    const searchView = spaceContextSections({
      rows: allRows,
      activeSpace: PERSONAL_SPACE_ID,
      query: 'Studio Release',
      kindLabel: (kind) => kind,
    })
    expect(searchView.searching).toBe(true)
    expect(searchView.search.rooms).toMatchObject([
      {
        row: { key: roomKey(keyOf(childChannel)) },
        spaceId,
        spaceTitle: 'Studio Space',
      },
    ])

    // Falling back gracefully when activeSpace points to a removed Space.
    const fallbackView = spaceContextSections({
      rows: allRows,
      activeSpace: roomKey('gone/missing-space'),
      query: '',
      kindLabel: (kind) => kind,
    })
    expect(fallbackView.activeSpace).toBe(PERSONAL_SPACE_ID)
  })

  it.each([
    [0, 'My space', 'Switch space', 'Space overview & governance', 'Pinned'],
    [1, '我的空间', '切换空间', '空间概览与治理', '置顶 (PINNED)'],
  ] as const)(
    'localizes space switcher and pinned section labels in locale %i',
    (language, mySpace, switchSpace, overview, pinned) => {
      const strings = conversationLocale(language)
      expect(strings['conversations.mySpace']).toBe(mySpace)
      expect(strings['conversations.switchSpace']).toBe(switchSpace)
      expect(strings['conversations.spaceOverview']).toBe(overview)
      expect(strings['conversations.sections.pinned']).toBe(pinned)
    },
  )
})

describe('unread reminders', () => {
  it('suppresses a muted room private chat reminder while keeping the unread state', () => {
    const key = roomDmKey(scopedRecipient)
    const otherScope = { ...scopedRecipient, actorId: 'Qian' }
    const otherPreview: RoomDmMessage = {
      ...roomDmPreview,
      actorId: otherScope.actorId,
      id: 'other-incoming',
    }
    let read = noteIncomingDm(new Map(), key, roomDmPreview)
    read = noteIncomingDm(read, roomDmKey(otherScope), otherPreview)
    expect(hasUnreadRoomDmReminder(read, undefined, roomDmPreview)).toBe(true)
    const muted = new Map([[key, { pinned: false, muted: true }]])
    expect(hasUnreadRoomDmReminder(read, muted, roomDmPreview)).toBe(false)
    expect(hasUnreadRoomDmReminder(read, muted, otherPreview)).toBe(true)
    expect(hasUnreadDm(read, key, roomDmPreview)).toBe(true)
    expect(
      hasUnreadRoomDmReminder(markLocalRead(read, key, roomDmPreview.id), undefined, roomDmPreview),
    ).toBe(false)
  })
})

describe('local private chat deletion', () => {
  it('hides a deleted direct chat until a different latest message arrives', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    }
    const direct = dmKey(peer.nodeId, 'Lin')
    const old: HumanImMessage = {
      id: 'deleted-latest',
      peerNodeId: peer.nodeId,
      actorId: 'Lin',
      direction: 'inbound',
      text: 'Old text',
      timestamp: '2026-01-01T00:00:00.000Z',
      status: 'received',
    }
    const store = createConversationPreferenceStore('local', storage)
    store.setHidden(direct, old.id)
    const project = (preferences: ConversationPreferences, previews: HumanImMessage[]) =>
      rows([], { preferences, previews })
    expect(
      project(createConversationPreferenceStore('local', storage).getSnapshot(), []).map(
        (row) => row.key,
      ),
    ).not.toContain(direct)
    expect(
      project(createConversationPreferenceStore('local', storage).getSnapshot(), [old]).map(
        (row) => row.key,
      ),
    ).not.toContain(direct)
    expect(project(store.getSnapshot(), []).map((row) => row.key)).toContain(
      dmKey(peer.nodeId, 'Qian'),
    )
    expect(
      project(store.getSnapshot(), [
        { ...old, id: 'new-latest', text: 'New text', timestamp: '2026-02-01T00:00:00.000Z' },
      ]).find((row) => row.key === direct),
    ).toMatchObject({ preview: 'New text', unread: true })
    store.setHidden(direct, undefined)
    expect(project(store.getSnapshot(), []).map((row) => row.key)).toContain(direct)
  })

  it('hides a deleted room-scoped private chat until it receives another message', () => {
    const group = dmRoom()
    const key = roomDmKey(scopedRecipient)
    const store = createConversationPreferenceStore('local')
    store.setHidden(key, roomDmPreview.id)
    const project = (
      messages: readonly RoomDmMessage[] | undefined,
      openedRoomDms: readonly RoomDmScope[] = [scopedRecipient],
    ) =>
      rows([group], {
        preferences: store.getSnapshot(),
        ...(messages ? { roomDmMessages: new Map([[keyOf(group), messages]]) } : {}),
        openedRoomDms,
      }).filter((row) => row.kind === 'room-dm')
    expect(project([roomDmPreview])).toEqual([])
    expect(project(undefined)).toEqual([])
    const fresh = {
      ...roomDmPreview,
      id: 'fresh-room-dm',
      text: 'New room private text',
      timestamp: '2026-02-01T00:00:00.000Z',
    }
    expect(project([roomDmPreview, fresh])).toMatchObject([
      { key, preview: fresh.text, title: 'Lin' },
    ])
    store.setHidden(key, undefined)
    expect(project(undefined)).toMatchObject([{ key, preview: 'No messages yet' }])
  })

  it('persists the hidden message cursor only for private chats and clears empty preferences', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    }
    const direct = dmKey(peer.nodeId, 'Lin')
    const room = roomKey('latest/shared-id')
    const store = createConversationPreferenceStore('local', storage)
    store.setHidden(direct, 'message-1')
    store.setHidden(room, 'must-be-ignored')
    expect(values.has('coworker-im:conversation-preferences:v1:local')).toBe(true)
    expect(createConversationPreferenceStore('local', storage).getSnapshot().get(direct)).toEqual({
      hiddenMessageId: 'message-1',
      pinned: false,
      muted: false,
    })
    expect(
      createConversationPreferenceStore('local', storage).getSnapshot().get(room),
    ).toBeUndefined()
    store.setHidden(direct, '')
    expect(store.getSnapshot().get(direct)?.hiddenMessageId).toBe('')
    store.setHidden(direct, undefined)
    expect(store.getSnapshot().has(direct)).toBe(false)
  })
})

describe('local conversation preferences', () => {
  it('reloads scoped DM preferences separately from direct and room preferences', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    }
    const key = roomDmKey(scopedRecipient)
    const store = createConversationPreferenceStore('local', storage)
    store.setAlias(key, 'Project contact')
    store.setPinned(key, true)
    store.setMuted(key, true)
    const reopened = createConversationPreferenceStore('local', storage)
    expect(reopened.getSnapshot().get(key)).toEqual({
      alias: 'Project contact',
      pinned: true,
      muted: true,
    })
    const list = rows([dmRoom(), dmRoom('other')], {
      openedRoomDms: [scopedRecipient, { ...scopedRecipient, hostNodeId: 'other' }],
      preferences: reopened.getSnapshot(),
    })
    expect(list[0]).toMatchObject({ key, title: 'Project contact', pinned: true, muted: true })
    expect(list.slice(1).every((row) => !row.pinned && !row.muted)).toBe(true)
    expect(reopened.getSnapshot().get(dmKey('paired', 'Lin'))).toBeUndefined()
  })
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

  it('uses the localized attachment preview for attachment-only direct messages', () => {
    const preview: HumanImMessage = {
      id: 'att-only-dm',
      peerNodeId: peer.nodeId,
      actorId: 'Lin',
      direction: 'inbound',
      text: '',
      timestamp: '2026-01-02T00:00:00.000Z',
      status: 'received',
      attachments: [
        { attachmentId: 'att_1', filename: 'notes.pdf', size: 1024, mime: 'application/pdf' },
      ],
    }
    const enRow = rows([], { previews: [preview], locale: 0 }).find(
      (entry) => entry.key === dmKey(peer.nodeId, 'Lin'),
    )
    const zhRow = rows([], { previews: [preview], locale: 1 }).find(
      (entry) => entry.key === dmKey(peer.nodeId, 'Lin'),
    )
    expect(enRow?.preview).toBe(conversationLocale(0)['conversations.attachment'])
    expect(zhRow?.preview).toBe(conversationLocale(1)['conversations.attachment'])
  })
})
