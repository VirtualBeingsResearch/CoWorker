import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  availableAiMembers,
  avatarColor,
  channelDisplayName,
  memberKind,
  messageDisplayName,
  roomMemberDisplayName,
  roomMemberMatches,
  secondaryRoleLabel,
} from '../src/client/components/chat/shared.js'
import { layoutRooms } from '../src/client/components/chat/spaces.js'
import { rowMenuEntries } from '../src/client/components/chat/rowMenu.js'
import { readersOfMessage } from '../src/client/components/chat/receipts.js'
import { isSafeMediaUrl, previewKind } from '../src/client/components/chat/media.js'
import { boardItemKind } from '../src/client/components/chat/board.js'
import { computeChecklistStatus } from '../src/client/components/chat/guide.js'
import { translate } from '../src/client/i18n.js'
import type {
  ChannelView,
  CoworkerDetail,
  CoworkerUiState,
  RoomView,
  UiMessage,
} from '../src/client/types.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')
const clientRoot = path.join(packageRoot, 'src', 'client')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

function sourceOf(relative: string): string {
  return readFileSync(path.join(clientRoot, relative), 'utf8')
}

function localeKeys(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix]
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => localeKeys(child, prefix ? `${prefix}.${key}` : key))
    .sort()
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]!).sort()
}

function message(overrides: Partial<UiMessage> = {}): UiMessage {
  return {
    id: 'm1',
    coworkerId: 'a',
    channelId: 'main',
    actor: 'main',
    text: 'hello',
    timestamp: '2026-01-02T00:00:00.000Z',
    fromUser: false,
    ...overrides,
  }
}

describe('localized channel labels', () => {
  it('localizes the main channel and never hardcodes Main line', () => {
    const t = (key: string, vars?: Record<string, string | number>): string =>
      translate('zh', key, vars)
    const main: ChannelView = { id: 'main', kind: 'main', label: '' }
    expect(channelDisplayName(t, main)).toBe('搭档')
    expect(channelDisplayName(t, { ...main, identityName: '阿特拉斯' })).toBe('阿特拉斯')
    expect(channelDisplayName(t, { ...main, alias: '长庚' })).toBe('长庚')
    expect(channelDisplayName(t, { ...main, defaultLabel: 'Atlas' })).toBe('Atlas')
    expect(channelDisplayName(t, main)).not.toBe('Main line')
  })

  it('renders the human author once with the profile name, never You/你 twice', () => {
    const t = (key: string, vars?: Record<string, string | number>): string =>
      translate('en', key, vars)
    const userMessage = message({ fromUser: true, actor: 'user' })
    expect(messageDisplayName(t, userMessage, null, null, null, 'Alice')).toBe('Alice')
    expect(messageDisplayName(t, userMessage, null, null, null, '')).toBe('You')
    expect(secondaryRoleLabel(t, userMessage, 'Alice')).toBeNull()

    const mainMessage = message({ actor: 'main' })
    expect(
      secondaryRoleLabel(t, mainMessage, messageDisplayName(t, mainMessage, null, null, null, '')),
    ).toBeNull()
  })
})

describe('room member author labels', () => {
  const t = (key: string, vars?: Record<string, string | number>): string =>
    translate('zh', key, vars)
  const detailWith = (identityName?: string): CoworkerDetail => ({
    coworkerId: 'c1',
    channels: [
      {
        id: 'main',
        kind: 'main',
        label: identityName ?? '',
        defaultLabel: identityName ?? '',
        ...(identityName ? { identityName } : {}),
      },
    ],
    rooms: [],
    attention: null,
  })

  it('names the main member from the live persona, never the stored snapshot', () => {
    // A room created from the web console stores the generic 「主线」 as the
    // member's display_name; the row must still show the persona name.
    const stored = { id: 'main', kind: 'main', display_name: '主线' }
    expect(roomMemberDisplayName(t, 'c1', stored, detailWith('阿特拉斯'), 'zoupers')).toBe(
      '阿特拉斯',
    )
    expect(roomMemberDisplayName(t, 'c1', stored, detailWith(), 'zoupers')).toBe('搭档')
    expect(roomMemberDisplayName(t, 'c1', stored, null, 'zoupers')).toBe('搭档')
  })

  it('keeps a sprite member name', () => {
    const sprite = { id: 'sprite:spr_1', kind: 'sprite', display_name: '长庚' }
    expect(roomMemberDisplayName(t, 'c1', sprite, detailWith(), 'zoupers')).toBe('长庚')
  })
})

describe('aggregated chat UI', () => {
  const sidebar = sourceOf('components/chat/Sidebar.tsx')
  const header = sourceOf('components/chat/ChatHeader.tsx')
  const composer = sourceOf('components/chat/Composer.tsx')
  const messageRow = sourceOf('components/chat/MessageRow.tsx')
  const onboarding = sourceOf('components/chat/OnboardingCard.tsx')
  const roomSettings = sourceOf('components/chat/RoomSettingsPanel.tsx')
  const workbench = sourceOf('components/workbench.tsx')

  it('aggregates every coworker into direct and room sections', () => {
    expect(sidebar).toContain('state.coworkers')
    expect(sidebar).toContain("channel.kind === 'room'")
    expect(sidebar).toContain('directEntries')
    expect(sidebar).toContain('roomEntries')
    expect(sidebar).toContain('state.coworkers.length > 1')
    expect(sidebar).toContain('room.hostNode')
    expect(sidebar).toContain("defaultUnmentionedPolicy: 'member_modes'")
    expect(sidebar).not.toContain('attention_mode')
    expect(sidebar).toContain('BellOffIcon')
    expect(sidebar).toContain('quietDot')
    expect(sidebar).toContain('settings.openCoworker')
  })

  it('shows onboarding only until the profile is prompted', () => {
    expect(workbench).toContain('!state.userProfile.prompted')
    expect(workbench).toContain("state.view !== 'settings'")
    expect(onboarding).toContain('onboarding.title')
    expect(onboarding).toContain('onboarding.subtitle')
    expect(onboarding).toContain('onboarding.save')
    expect(onboarding).toContain('onboarding.skip')
    expect(onboarding).toContain('setUserProfileName')
  })

  it('shows each author name once, without a repeating avatar chip', () => {
    expect(messageRow).toContain('display')
    expect(messageRow).not.toContain('display.slice(0, 2)')
  })

  it('keeps the in-panel settings page scrollable instead of clipped', () => {
    // The settings page is always taller than the panel, so its seat has to
    // scroll; a clipping seat leaves the lower cards unreachable.
    const settingsBranch = workbench.slice(workbench.indexOf("state.view === 'settings'"))
    expect(settingsBranch).toContain("overflow: 'auto'")
    expect(settingsBranch).not.toContain("overflow: 'hidden'")
  })

  it('edits remarks, room settings, and uses the mention-all token', () => {
    expect(header).toContain('chat.editRemark')
    expect(header).toContain('IconListPenOutlineRegular')
    expect(header).toContain('room.settings')
    expect(header).not.toContain("t('settings.open')")
    expect(composer).toContain('room.mentionAllToken')
    expect(composer).toContain('room.mentionAllHint')
    expect(composer).not.toContain('chat.editRemark')
    expect(messageRow).toContain('chat.sendFailed')
    expect(messageRow).toContain('secondaryRoleLabel')
  })

  it('searches and recalls direct chats from the local cache', () => {
    // Search is no longer a room-only header action, and a direct recall goes
    // through the local store instead of the room RPC.
    expect(header).toContain("t('room.search')")
    expect(workbench).toContain('channel: activeChannel')
    expect(workbench).toContain('recallMessage')
    expect(messageRow).toContain('props.room')
  })

  it('keeps the composer free of upload-pipeline instructions', () => {
    // The composer attaches files directly; it never advertises chunking or a
    // room attachment store the user does not act on.
    expect(composer).not.toContain('uploadHint')
    expect(composer).not.toContain('分片')
    expect(composer).toContain('chat.attach')
  })

  it('keeps room settings free of attention and policy controls', () => {
    expect(roomSettings).toContain('room.youInRoom')
    expect(roomSettings).toContain('SwitchControl')
    expect(roomSettings).not.toContain("t('room.muteHint')")
    expect(roomSettings).toContain("t('chat.notifications')")
    expect(roomSettings).toContain("t('chat.silenceMentionAll')")
    expect(roomSettings).not.toContain('room.attentionMode')
    expect(roomSettings).not.toContain('defaultUnmentionedPolicy')
    expect(roomSettings).toContain('attention_mode')
    expect(roomSettings).toContain('role:')
  })

  it('re-saves live member names instead of pinning the stored snapshot', () => {
    expect(roomSettings).toContain('display_name: available.display_name')
  })
})

describe('Phase 1B native UI surfaces', () => {
  const room = (overrides: Partial<RoomView> = {}): RoomView => ({
    id: 'lobby',
    name: 'Lobby',
    description: '',
    members: [
      { id: 'user', kind: 'user', role: 'owner', display_name: 'Alice' },
      { id: 'main', kind: 'main', role: 'member', display_name: 'Atlas' },
    ],
    ...overrides,
  })

  it('hides the space tree when no spaces exist and nests children when they do', () => {
    const flat = layoutRooms([room(), room({ id: 'frontend', name: 'Frontend' })])
    expect(flat.hasSpaces).toBe(false)
    expect(flat.spaces).toEqual([])
    expect(flat.standalone.map((item) => item.id)).toEqual(['lobby', 'frontend'])

    const nested = layoutRooms([
      room({ id: 'space-1', name: 'Product', kind: 'space', child_room_ids: ['child-b'] }),
      room({ id: 'child-a', name: 'Child A', kind: 'channel', space_id: 'space-1' }),
      room({ id: 'child-b', name: 'Child B', kind: 'group' }),
      room({ id: 'loose', name: 'Loose' }),
    ])
    expect(nested.hasSpaces).toBe(true)
    expect(nested.spaces.map((item) => item.id)).toEqual(['space-1'])
    expect(nested.childrenBySpace['space-1']?.map((item) => item.id)).toEqual([
      'child-a',
      'child-b',
    ])
    expect(nested.standalone.map((item) => item.id)).toEqual(['loose'])
  })

  it('distinguishes stateless board info from stateful tasks', () => {
    expect(boardItemKind({ status: null })).toBe('info')
    expect(boardItemKind({ status: 'todo' })).toBe('task')
    expect(boardItemKind({ status: 'in_progress' })).toBe('task')
    expect(boardItemKind({ status: 'done' })).toBe('task')
  })

  it('computes read receipts only for the human own sequenced messages', () => {
    const target = message({ id: 'm1', fromUser: true, seq: 5, actor: 'user' })
    const displayName = (member: Record<string, unknown>): string =>
      String(member['display_name'] ?? '')
    const enabledRoom = room({
      read_receipts_enabled: true,
      members: [
        { id: 'user', kind: 'user', role: 'owner', display_name: 'Alice' },
        { id: 'main', kind: 'main', role: 'member', display_name: 'Atlas' },
        { id: 'sprite:s1', kind: 'sprite', role: 'member', display_name: 'Sprite 1' },
      ],
    })
    expect(
      readersOfMessage({
        room: enabledRoom,
        receipts: {
          enabled: true,
          cursors: [
            { member_id: 'main', owner_id: 'main', last_read_seq: 5, updated_at: '' },
            { member_id: 'sprite:s1', owner_id: 's1', last_read_seq: 2, updated_at: '' },
          ],
        },
        message: target,
        displayName,
      }),
    ).toEqual({ read: ['Atlas'], unread: ['Sprite 1'], all: false })

    expect(
      readersOfMessage({
        room: enabledRoom,
        receipts: null,
        message: target,
        displayName,
      }),
    ).toBeNull()
    expect(
      readersOfMessage({
        room: room({ read_receipts_enabled: false }),
        receipts: { enabled: false, cursors: [] },
        message: target,
        displayName,
      }),
    ).toBeNull()
    expect(
      readersOfMessage({
        room: enabledRoom,
        receipts: { enabled: true, cursors: [] },
        message: message({ fromUser: false, seq: 5 }),
        displayName,
      }),
    ).toBeNull()
  })

  it('classifies previews and allows only safe media URLs', () => {
    expect(previewKind('image/png')).toBe('image')
    expect(previewKind('video/mp4')).toBe('video')
    expect(previewKind('audio/ogg')).toBe('audio')
    expect(previewKind('application/pdf')).toBe('pdf')
    expect(previewKind('application/zip')).toBe('file')
    expect(isSafeMediaUrl('/coworker/media/c/r/a')).toBe(true)
    expect(isSafeMediaUrl('https://example.com/a.png')).toBe(true)
    expect(isSafeMediaUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeMediaUrl('data:text/html,<script>alert(1)</script>')).toBe(false)
  })

  it('wires the new panels and hover actions into the native UI', () => {
    const sidebar = sourceOf('components/chat/Sidebar.tsx')
    const announcement = sourceOf('components/chat/AnnouncementBar.tsx')
    const board = sourceOf('components/chat/BoardPanel.tsx')
    const thread = sourceOf('components/chat/ThreadPanel.tsx')
    const search = sourceOf('components/chat/SearchPanel.tsx')
    const preview = sourceOf('components/chat/MediaPreviewPanel.tsx')
    const row = sourceOf('components/chat/MessageRow.tsx')
    const header = sourceOf('components/chat/ChatHeader.tsx')

    expect(sidebar).toContain('layoutRooms')
    expect(sidebar).toContain("t('nav.spaces')")
    expect(sidebar).toContain('SpaceIcon')
    expect(sidebar).toContain('ChannelIcon')
    expect(sidebar).toContain("t('room.type')")
    expect(sidebar).toContain("t('room.parentSpace')")
    expect(sidebar).toContain('room.archived.left')
    expect(announcement).toContain('cw-announcement-bar')
    expect(announcement).toContain('Markdown')
    expect(announcement).toContain('room.announcementHide')
    expect(board).toContain('boardItemKind')
    expect(board).toContain('room.board.info')
    expect(board).toContain('room.board.asTask')
    expect(board).toContain('Select')
    expect(thread).toContain('loadThreadMessages')
    expect(thread).toContain('sendThreadReply')
    expect(thread).toContain('threadMessages')
    expect(search).toContain('searchMessages')
    expect(search).toContain('chat.searchHint')
    expect(search).toContain('room.searchAttachments')
    expect(preview).toContain('previewKind')
    expect(preview).toContain("createElement('video'")
    expect(preview).toContain("createElement('audio'")
    expect(preview).toContain("createElement('iframe'")
    expect(row).toContain('cw-message-actions')
    expect(row).toContain('readersOfMessage')
    expect(row).toContain('cw-reaction-pill')
    expect(row).toContain('cw-thread-bar')
    expect(row).toContain('cw-file-card')
    expect(row).toContain('cw-sticker-img')
    expect(row).toContain('onRecall')
    expect(header).toContain('SearchIcon')
    expect(header).toContain('BoardIcon')
    expect(header).toContain('operations?.protocol_version ?? 0')
  })
})

describe('cross-node room member pickers', () => {
  const t = (key: string, vars?: Record<string, string | number>): string =>
    translate('en', key, vars)

  const peerCard = (actors: Array<{ id: string; name: string; kind: 'main' | 'sprite' }>) => ({
    name: 'Extension peer',
    capabilities: {
      extensions: [
        {
          uri: 'urn:coworker:a2a:peer:v1',
          params: { actors },
        },
      ],
    },
  })

  const state = {
    coworkers: [
      {
        id: 'a',
        displayName: 'Alpha',
        nodeId: 'cw_aaaaaaaaaaaaaaaa',
        online: true,
        status: 'online',
      },
      {
        id: 'b',
        displayName: 'Beta',
        nodeId: 'cw_bbbbbbbbbbbbbbbb',
        online: true,
        status: 'online',
      },
      {
        id: 'c',
        displayName: 'Gamma',
        nodeId: 'cw_cccccccccccccccc',
        online: true,
        status: 'online',
      },
    ],
    details: {
      a: {
        coworkerId: 'a',
        channels: [
          { id: 'main', kind: 'main', label: '', identityName: 'Atlas' },
          { id: 'sprite:spr_local', kind: 'sprite', label: 'Local Sprite' },
        ],
        rooms: [],
        attention: null,
      },
      b: {
        coworkerId: 'b',
        channels: [
          { id: 'main', kind: 'main', label: '', identityName: 'Beta Persona' },
          { id: 'sprite:s1', kind: 'sprite', label: 'Beta Writer' },
        ],
        rooms: [],
        attention: null,
      },
    },
    peersByCoworker: {
      a: {
        coworkerId: 'a',
        displayName: 'Alpha',
        online: true,
        nodeId: 'cw_aaaaaaaaaaaaaaaa',
        supported: true,
        adminAuthorized: true,
        settings: null,
        invites: [],
        sprites: [],
        peers: [
          {
            node_id: 'cw_cccccccccccccccc',
            kind: 'coworker',
            display_name: 'Gamma',
            enabled: true,
            allow_auto_join_rooms: true,
            exposed_sprites: 'all',
          },
          {
            node_id: 'cw_ext',
            kind: 'external_a2a',
            display_name: 'Ext Friend',
            enabled: true,
            allow_auto_join_rooms: false,
            exposed_sprites: 'none',
            card: peerCard([
              { id: 'main', name: 'Ext Main', kind: 'main' },
              { id: 'sprite:e1', name: 'Ext Sprite', kind: 'sprite' },
            ]),
          },
          {
            node_id: 'cw_disabled',
            kind: 'external_a2a',
            display_name: 'Disabled Friend',
            enabled: false,
            allow_auto_join_rooms: false,
            exposed_sprites: 'none',
          },
        ],
      },
      b: {
        coworkerId: 'b',
        displayName: 'Beta',
        online: true,
        nodeId: 'cw_bbbbbbbbbbbbbbbb',
        supported: true,
        adminAuthorized: false,
        settings: null,
        invites: [],
        sprites: [],
        peers: [],
      },
    },
  } as unknown as CoworkerUiState

  it('groups host, other CoWorkers, and external A2A peers with routing metadata', () => {
    const members = availableAiMembers(t, state, 'a')
    const byKey = (key: string) => members.find((member) => member.key === key)

    expect(byKey('main')).toMatchObject({
      kind: 'main',
      groupLabel: 'Alpha',
    })
    expect(byKey('main')?.federated).toBeUndefined()
    expect(byKey('sprite:spr_local')).toMatchObject({
      kind: 'sprite',
      groupLabel: 'Alpha',
    })
    expect(byKey('main@cw_bbbbbbbbbbbbbbbb')).toMatchObject({
      kind: 'peer',
      node_id: 'cw_bbbbbbbbbbbbbbbb',
      remote_actor: 'main',
      display_name: 'Beta Persona',
      groupLabel: 'Beta',
      federated: true,
      directPaired: false,
    })
    expect(byKey('sprite:s1@cw_bbbbbbbbbbbbbbbb')).toMatchObject({
      kind: 'peer',
      remote_actor: 'sprite:s1',
      display_name: 'Beta Writer',
      groupLabel: 'Beta',
      federated: true,
      directPaired: false,
    })
    expect(byKey('main@cw_cccccccccccccccc')).toMatchObject({
      node_id: 'cw_cccccccccccccccc',
      directPaired: true,
      groupLabel: 'Gamma',
    })
    expect(byKey('main@cw_ext')).toMatchObject({
      kind: 'peer',
      remote_actor: 'main',
      display_name: 'Ext Main',
      groupLabel: 'Ext Friend',
      directPaired: true,
    })
    expect(byKey('sprite:e1@cw_ext')).toMatchObject({
      remote_actor: 'sprite:e1',
      display_name: 'Ext Sprite',
      directPaired: true,
    })
    expect(members.some((member) => member.node_id === 'cw_disabled')).toBe(false)
    expect(members.map((member) => member.key)).toContain('main@cw_bbbbbbbbbbbbbbbb')
  })

  it('matches remote members by node and actor rather than by local id only', () => {
    const members = availableAiMembers(t, state, 'a')
    const mainPeer = members.find((member) => member.key === 'main@cw_bbbbbbbbbbbbbbbb')!
    const spritePeer = members.find((member) => member.key === 'sprite:s1@cw_bbbbbbbbbbbbbbbb')!
    expect(
      roomMemberMatches(mainPeer, {
        id: 'main@cw_bbbbbbbbbbbbbbbb',
        kind: 'peer',
        node_id: 'cw_bbbbbbbbbbbbbbbb',
        remote_actor: 'main',
      }),
    ).toBe(true)
    expect(
      roomMemberMatches(spritePeer, {
        id: 'sprite:s1@cw_bbbbbbbbbbbbbbbb',
        kind: 'peer',
        node_id: 'cw_bbbbbbbbbbbbbbbb',
        remote_actor: 'sprite:s1',
      }),
    ).toBe(true)
    expect(
      roomMemberMatches(mainPeer, {
        id: 'sprite:s1@cw_bbbbbbbbbbbbbbbb',
        kind: 'peer',
        node_id: 'cw_bbbbbbbbbbbbbbbb',
        remote_actor: 'sprite:s1',
      }),
    ).toBe(false)
    expect(sourceOf('components/chat/InviteMembersPanel.tsx')).toContain(
      'roomMemberMatches(member, candidate)',
    )
    expect(sourceOf('components/chat/RoomSettingsPanel.tsx')).toContain(
      'roomMemberMatches(member, candidate)',
    )
  })

  it('recognizes peer members and gives them a distinct avatar accent', () => {
    expect(memberKind({ kind: 'peer' })).toBe('peer')
    expect(avatarColor('main@cw_bbbbbbbbbbbbbbbb')).toBe('var(--dsw-static-cyan-450, #14b8a6)')
    expect(avatarColor('sprite:s1')).not.toBe(avatarColor('main@cw_bbbbbbbbbbbbbbbb'))
  })
})

describe('forbidden native controls and locale parity', () => {
  it('never uses raw select, details, or checkbox controls', () => {
    const source = sourceFiles(clientRoot)
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    expect(source).not.toMatch(/<select\b/)
    expect(source).not.toMatch(/createElement\(\s*['"]select['"]/)
    expect(source).not.toMatch(/<details\b/)
    expect(source).not.toMatch(/createElement\(\s*['"]details['"]/)
    expect(source).not.toMatch(/type:\s*['"]checkbox['"]/)
    expect(source).not.toMatch(/type="checkbox"/)
  })

  it('keeps locale keys and placeholders identical and non-empty', () => {
    const en = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'en.json'), 'utf8'))
    const zh = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'zh.json'), 'utf8'))
    expect(localeKeys(en)).toEqual(localeKeys(zh))
    const walk = (left: unknown, right: unknown, key = ''): void => {
      if (typeof left === 'string') {
        expect(placeholders(left), `placeholders for ${key}`).toEqual(
          placeholders(typeof right === 'string' ? right : ''),
        )
        return
      }
      if (left && typeof left === 'object') {
        for (const [childKey, child] of Object.entries(left as Record<string, unknown>)) {
          walk(
            child,
            (right as Record<string, unknown> | undefined)?.[childKey],
            key ? `${key}.${childKey}` : childKey,
          )
        }
      }
    }
    walk(en, zh)
    const enUi = (en as { ui: Record<string, string> }).ui
    const zhUi = (zh as { ui: Record<string, string> }).ui
    for (const [key, value] of Object.entries(enUi)) {
      expect(value.trim(), `en ${key}`).not.toBe('')
      expect(zhUi[key]?.trim(), `zh ${key}`).not.toBe('')
    }
    const newKeys = [
      'onboarding.title',
      'settings.openCoworker',
      'settings.userProfile',
      'room.settings',
      'room.hostNode',
      'room.owner',
      'room.mentionAll',
      'room.mentionAllToken',
      'room.youInRoom',
      'chat.mute',
      'chat.notifications',
      'chat.notificationLevel.all',
      'chat.notificationLevel.mentions',
      'chat.notificationLevel.off',
      'chat.silenceMentionAll',
      'chat.editRemark',
      'chat.sendFailed',
      'chat.onlineCount',
      'federation.connectDirectly',
      'federation.directBadge',
      'federation.bridgedBadge',
      'identity.title',
      'identity.exportAction',
      'peer.sectionTitle',
      'peer.connect',
      'peer.status.direct',
      'invite.pendingSection',
      'invite.accept',
      'room.memberDm',
      'room.connectDirect',
    ]
    for (const key of newKeys) {
      expect(enUi[key], key).toBeTruthy()
      expect(zhUi[key], key).toBeTruthy()
    }
    expect(enUi['roles.main']).toBe('CoWorker')
    expect(zhUi['roles.main']).toBe('搭档')
  })
})

describe('Phase 3-2 migration UI', () => {
  const tombstone = sourceOf('components/chat/TombstoneBanner.tsx')
  const wizard = sourceOf('components/migrationWizard.tsx')
  const sidebar = sourceOf('components/chat/Sidebar.tsx')
  const header = sourceOf('components/chat/ChatHeader.tsx')
  const roomSettings = sourceOf('components/chat/RoomSettingsPanel.tsx')
  const peerSettings = sourceOf('components/peerSettings.tsx')
  const workbench = sourceOf('components/workbench.tsx')

  it('renders the tombstone banner with DSH buttons and a copyable fallback', () => {
    expect(tombstone).toContain('TombstoneBanner')
    expect(tombstone).toContain('jumpToMigratedRoom')
    expect(tombstone).toContain('migration.tombstone.description')
    expect(tombstone).toContain('migration.tombstone.copyNodeId')
    expect(tombstone).toContain('migration.tombstone.copyEndpoint')
    expect(tombstone).toContain('copyText')
    expect(tombstone).toContain('Button')
  })

  it('builds the wizard around native Select, CheckboxControl, SwitchRow, and TextInput', () => {
    expect(wizard).toContain('RoomMigrationWizard')
    expect(wizard).toContain('Select')
    expect(wizard).toContain('CheckboxControl')
    expect(wizard).toContain('SwitchRow')
    expect(wizard).toContain('TextInput')
    expect(wizard).toContain('IconButton')
    expect(wizard).toContain('Badge')
    expect(wizard).toContain('migration.preflight')
    expect(wizard).toContain('migration.pairOwned')
    expect(wizard).toContain('migration.requestThirdParty')
    expect(wizard).toContain('migration.acknowledgeRisk')
    expect(wizard).toContain('migration.start')
    expect(wizard).toContain('migration.openNewHost')
    expect(wizard).toContain('state.migrationProgress')
    expect(wizard).toContain('lockedSourceCoworkerId')
    expect(wizard).toContain('lockedRoomIds')
    expect(wizard).toContain('preflightRequestId.current')
    expect(wizard).toContain('roomIds: preflight.rooms.map((room) => room.roomId)')
  })

  it('mounts the wizard in room settings and batch peer settings', () => {
    expect(roomSettings).toContain('RoomMigrationWizard')
    expect(roomSettings).toContain('lockedSourceCoworkerId')
    expect(roomSettings).toContain('lockedRoomIds')
    expect(roomSettings).toContain('room.migration.sectionTitle')
    expect(peerSettings).toContain('RoomMigrationWizard')
    expect(peerSettings).toContain('migration.batchSectionTitle')
  })

  it('treats a migrated room as read-only and badges it in the sidebar and header', () => {
    expect(workbench).toContain('TombstoneBanner')
    expect(workbench).toContain('room?.migrated_to')
    expect(workbench).toContain('room.migration.readOnlyHint')
    expect(roomSettings).toContain(
      'const readOnly = Boolean(room.archivedReason || room.migrated_to)',
    )
    expect(roomSettings).toContain('canManage && !readOnly')
    expect(roomSettings).toContain('if (readOnly) return')
    expect(header).toContain('room.migratedBadge')
    expect(sidebar).toContain('migratedBadge')
    expect(sidebar).toContain('migration.pendingSection')
    expect(sidebar).toContain('acceptMigrationRequest')
    expect(sidebar).toContain('declineMigrationRequest')
  })

  it('keeps every migration string in both catalogs with identical placeholders', () => {
    const en = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'en.json'), 'utf8'))
    const zh = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'zh.json'), 'utf8'))
    const enUi = (en as { ui: Record<string, string> }).ui
    const zhUi = (zh as { ui: Record<string, string> }).ui
    const keys = [
      'room.migratedBadge',
      'room.migration.sectionTitle',
      'room.migration.readOnlyHint',
      'migration.batchSectionTitle',
      'migration.pendingSection',
      'migration.accept',
      'migration.decline',
      'migration.sourceHost',
      'migration.targetHost',
      'migration.rooms',
      'migration.preflight',
      'migration.preflightTitle',
      'migration.pairOwned',
      'migration.requestThirdParty',
      'migration.redWarning',
      'migration.acknowledgeRisk',
      'migration.start',
      'migration.running',
      'migration.progress.stage.exporting',
      'migration.progress.stage.importing',
      'migration.progress.stage.attachments',
      'migration.progress.stage.marking',
      'migration.progress.stage.done',
      'migration.progress.stage.failed',
      'migration.receipt.title',
      'migration.openNewHost',
      'migration.targetNotConnected',
      'migration.status.green',
      'migration.status.yellow',
      'migration.status.red',
      'migration.member.reachable',
      'migration.member.missing_trust',
      'migration.member.unreachable',
      'migration.tombstone.title',
      'migration.tombstone.description',
      'migration.tombstone.copyNodeId',
      'migration.tombstone.copyEndpoint',
      'migration.tombstone.jumpFailed',
    ]
    for (const key of keys) {
      expect(enUi[key], `en ${key}`).toBeTruthy()
      expect(zhUi[key], `zh ${key}`).toBeTruthy()
      expect(placeholders(enUi[key] ?? '')).toEqual(placeholders(zhUi[key] ?? ''))
    }
  })
})

describe('room creation and invitation UI choices', () => {
  const sidebar = sourceOf('components/chat/Sidebar.tsx')
  const header = sourceOf('components/chat/ChatHeader.tsx')
  const settings = sourceOf('components/chat/RoomSettingsPanel.tsx')
  const invitePanel = sourceOf('components/chat/InviteMembersPanel.tsx')

  it('defaults channels to admin posting and allows groups to restore all-member posting', () => {
    expect(sidebar).toContain("if (nextKind === 'channel')")
    expect(sidebar).toContain('setAdminsOnly(true)')
    expect(sidebar).toContain('setAllowComments(true)')
    expect(sidebar).toContain("else if (nextKind === 'group')")
    expect(sidebar).toContain('setAdminsOnly(false)')
  })

  it('limits room-owner choices to local host members and resets on host change', () => {
    expect(sidebar).toContain('aiMembers.filter((member) => !member.federated)')
    expect(sidebar).toContain("setOwnerKey('self')")
    expect(sidebar).toContain('const changeHost = (nextId: string): void => {')
  })

  it('uses all-history by default, ordered choices, and mode-specific hints in both panels', () => {
    expect(settings).toContain("React.useState<HistoryMode>('all')")
    expect(invitePanel).toContain("React.useState<HistoryMode>('all')")
    for (const source of [settings, invitePanel]) {
      const all = source.indexOf("{ value: 'all', label: t('room.invite.all') }")
      const recent = source.indexOf("{ value: 'recent_20', label: t('room.invite.recent20') }")
      const since = source.indexOf("{ value: 'since_joined', label: t('room.invite.sinceJoined') }")
      expect(all).toBeGreaterThan(-1)
      expect(recent).toBeGreaterThan(all)
      expect(since).toBeGreaterThan(recent)
      expect(source).toContain('room.invite.historyHint.${historyMode}')
    }
  })

  it('offers room kind explanations and hides ownership transfer for peer members', () => {
    expect(sidebar).toContain('room.kind.${roomKind}Hint')
    expect(header).toContain('title: roomKindHint')
    expect(settings).toContain('room.kind.${roomKind}Hint')
    expect(settings).toContain("kind !== 'peer'")
  })
})

describe('sidebar right-click menu', () => {
  const t = (key: string, vars?: Record<string, string | number>): string =>
    translate('zh', key, vars)
  const base = {
    active: false,
    level: 'all' as const,
    unread: 2,
    role: 'member' as const,
    archived: false,
  }
  const ids = (entries: ReturnType<typeof rowMenuEntries>): string[] =>
    entries.filter((entry) => !('type' in entry)).map((entry) => (entry as { id: string }).id)

  it('offers open, remark, mute, and read for a direct message', () => {
    expect(ids(rowMenuEntries(t, { ...base, kind: 'direct' }))).toEqual([
      'open',
      'remark',
      'notify',
      'read',
    ])
    const muted = rowMenuEntries(t, { ...base, kind: 'direct', level: 'off' })
    const notify = muted.find((entry) => 'id' in entry && entry.id === 'notify')
    expect(notify && 'label' in notify ? notify.label : '').toBe(translate('zh', 'chat.unmute'))
  })

  it('lets regular members and admins invite in writable rooms, but not archived rooms', () => {
    const member = ids(rowMenuEntries(t, { ...base, kind: 'room', active: true }))
    expect(member).toContain('settings')
    expect(member).toContain('invite')
    expect(member).toContain('leave')
    expect(member).not.toContain('delete')
    const admin = ids(rowMenuEntries(t, { ...base, kind: 'room', role: 'admin' }))
    expect(admin).toContain('invite')
    const archived = ids(
      rowMenuEntries(t, { ...base, kind: 'room', archived: true, role: 'member' }),
    )
    expect(archived).toContain('settings')
    expect(archived).not.toContain('invite')
    expect(archived).not.toContain('leave')
    const migrated = ids(
      rowMenuEntries(t, { ...base, kind: 'room', migrated: true, role: 'member' }),
    )
    expect(migrated).toContain('settings')
    expect(migrated).not.toContain('invite')
    expect(migrated).not.toContain('leave')
  })

  it('lets an owner delete writable rooms', () => {
    const owner = ids(rowMenuEntries(t, { ...base, kind: 'room', role: 'owner' }))
    expect(owner).toContain('invite')
    expect(owner).toContain('delete')
    expect(owner).toContain('leave')
  })

  it('toggles a space and creates a room inside it', () => {
    const collapsed = rowMenuEntries(t, { ...base, kind: 'space', spaceOpen: false })
    expect(ids(collapsed)).toEqual([
      'space.toggle',
      'space.newRoom',
      'settings',
      'remark',
      'notify',
      'read',
    ])
    const toggle = collapsed[0] as { label: string }
    expect(toggle.label).toBe(translate('zh', 'nav.menu.expandSpace'))
    const expanded = rowMenuEntries(t, { ...base, kind: 'space', spaceOpen: true })
    expect((expanded[0] as { label: string }).label).toBe(translate('zh', 'nav.menu.collapseSpace'))
  })

  it('disables marking read when nothing is unread and opening the active row', () => {
    const entries = rowMenuEntries(t, { ...base, kind: 'direct', unread: 0, active: true })
    const open = entries.find((entry) => 'id' in entry && entry.id === 'open') as {
      disabled?: boolean
    }
    const read = entries.find((entry) => 'id' in entry && entry.id === 'read') as {
      disabled?: boolean
    }
    expect(open.disabled).toBe(true)
    expect(read.disabled).toBe(true)
  })
})

describe('onboarding walkthrough, getting-started checklist, and concept guide', () => {
  const onboarding = sourceOf('components/chat/OnboardingCard.tsx')
  const guideView = sourceOf('components/chat/GuideView.tsx')
  const sidebar = sourceOf('components/chat/Sidebar.tsx')
  const workbench = sourceOf('components/workbench.tsx')
  const settings = sourceOf('components/settings.tsx')

  it('derives live checklist progress from profile, online nodes, rooms, and peer trust', () => {
    const emptyState = {
      userProfile: { name: '', prompted: false },
      coworkers: [],
      details: {},
      peersByCoworker: {},
    } as unknown as CoworkerUiState
    expect(computeChecklistStatus(emptyState)).toEqual([
      { id: 'profile', done: false },
      { id: 'coworker', done: false },
      { id: 'room', done: false },
      { id: 'federation', done: false, optional: true },
    ])

    const activeState = {
      userProfile: { name: 'Alice', prompted: true },
      coworkers: [
        { id: 'a', online: true },
        { id: 'b', online: true },
      ],
      details: {
        a: {
          rooms: [{ id: 'r1', archivedReason: null }],
        },
      },
      peersByCoworker: {
        a: {
          peers: [{ node_id: 'cw_b', enabled: true }],
        },
      },
    } as unknown as CoworkerUiState
    expect(computeChecklistStatus(activeState)).toEqual([
      { id: 'profile', done: true },
      { id: 'coworker', done: true },
      { id: 'room', done: true },
      { id: 'federation', done: true, optional: true },
    ])
  })

  it('wires multi-step onboarding, skippable checklist, permanent guide entry, and settings re-trigger', () => {
    expect(onboarding).toContain('ConceptMapGrid')
    expect(onboarding).toContain('GettingStartedChecklist')
    expect(onboarding).toContain('onboarding.skipChecklistAndFinish')
    expect(guideView).toContain('setChecklistDismissed(true)')
    expect(guideView).toContain('setChecklistDismissed(false)')
    expect(guideView).toContain('restartGuide()')
    expect(sidebar).toContain("actions.setView('guide')")
    expect(sidebar).toContain('guide.open')
    expect(workbench).toContain("state.view === 'guide'")
    expect(workbench).toContain('emptyQuickActions')
    expect(settings).toContain('actions.restartGuide()')
    expect(settings).toContain("actions.setView('guide')")
    expect(settings).toContain('actions.setChecklistDismissed(')
  })
})
