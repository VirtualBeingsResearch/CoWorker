import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { roomAddress, type HumanRoomView } from '../src/client/imViews.js'
import { projectInbox, roomLabel, roomUnread } from '../src/client/navigation.js'
import { canPost, scope } from '../src/client/components/chat/receipts.js'
import { isSafeMediaUrl, previewKind } from '../src/client/components/chat/media.js'
import { boardItemKind } from '../src/client/components/chat/board.js'
import { computeChecklistStatus } from '../src/client/components/chat/guide.js'
import { rowMenuEntries } from '../src/client/components/chat/rowMenu.js'
import type { CoworkerUiState } from '../src/client/types.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')
const clientRoot = path.join(packageRoot, 'src', 'client')
function sourceOf(relative: string): string {
  return readFileSync(path.join(clientRoot, relative), 'utf8')
}
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name)
    return e.isDirectory() ? sourceFiles(full) : /\.(ts|tsx)$/.test(e.name) ? [full] : []
  })
}
function localeKeys(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix]
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => localeKeys(child, prefix ? `${prefix}.${key}` : key))
    .sort()
}
function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!).sort()
}

function room(overrides: Partial<HumanRoomView> = {}): HumanRoomView {
  return {
    room_id: 'shared',
    host_node_id: 'node-host',
    name: 'Shared',
    kind: 'group',
    owner_member_id: 'm1',
    announcement_version: 0,
    extensions: {},
    tags: [],
    members: [
      {
        member_id: 'human',
        actor: 'default',
        node_id: 'node-local',
        role: 'owner',
        tag_ids: [],
        history_visible_from_seq: 1,
        last_read_seq: 3,
      },
    ],
    latest_seq: 7,
    latest_event_seq: 0,
    room_state_version: 1,
    updated_at: 0,
    members_visible: true,
    allow_member_dm: true,
    read_receipts_enabled: true,
    post_policy: 'all',
    invite_policy: 'all_members',
    allow_comments: true,
    allow_multi_hop: false,
    slow_mode_seconds: 0,
    voice_speak_policy: 'all',
    max_attachment_bytes: 10485760,
    actor: 'default',
    role: 'owner',
    member_count: 1,
    history_visible_from_seq: 1,
    self_tag_ids: [],
    visible_rooms: [],
    messages: [],
    reachable: true,
    sync_after_seq: 0,
    sync_after_event_seq: 0,
    ...overrides,
  } as HumanRoomView
}

// Acceptance contracts intentionally exercise the Human IM plane, never proxy coworker chat.
describe('native Human IM navigation and inbox', () => {
  it('uses a host-qualified address so colliding room IDs remain distinct', () => {
    expect(roomAddress({ room_id: 'same', host_node_id: 'node-a' })).toBe('room:same@node-a')
    expect(roomAddress({ room_id: 'same', host_node_id: 'node-b' })).not.toBe(
      roomAddress({ room_id: 'same', host_node_id: 'node-a' }),
    )
  })
  it('honors a local alias and computes unread from the human member cursor', () => {
    const view = room({
      local_prefs: { local_alias: 'Project', muted: false },
      members: [
        {
          member_id: 'me',
          actor: 'default',
          node_id: 'node-local',
          role: 'member',
          tag_ids: [],
          history_visible_from_seq: 4,
          last_read_seq: 5,
        },
      ],
    })
    expect(roomLabel(view)).toBe('Project')
    expect(roomUnread(view, 'node-local')).toBe(2)
    expect(roomUnread({ ...view, local_prefs: { muted: true } }, 'node-local')).toBe(2) // muting changes badge presentation, not cursor math
  })
  it('projects pending invites and important durable system items, suppressing resolved/expired items', () => {
    const items = projectInbox(
      [
        {
          ticket: {
            invite_id: 'invite-1',
            room_id: 'shared',
            room_name: 'Shared',
            host: { node_id: 'node-host' },
            expires_at: '2030-01-01T00:00:00Z',
          },
          actor: 'default',
          status: 'pending',
        },
        { id: 'lost-1', kind: 'owner_lost', status: 'pending', room_id: 'shared' },
        { id: 'evicted-1', kind: 'eviction', status: 'expired', room_id: 'shared' },
        { id: 'done-1', kind: 'async_failure', status: 'resolved', important: true },
        {
          ticket: { invite_id: 'invite-2', room_id: 'old', expires_at: '2020-01-01T00:00:00Z' },
          status: 'pending',
        },
      ],
      Date.parse('2026-01-01T00:00:00Z'),
    )
    expect(items.map((x) => [x.id, x.actionable, x.important, x.resolved])).toEqual([
      ['invite-1', true, false, false],
      ['lost-1', false, true, false],
      ['evicted-1', false, true, false],
      ['done-1', false, false, true],
      ['invite-2', false, false, true],
    ])
    expect(items[0]).toMatchObject({
      room_id: 'shared',
      host_node_id: 'node-host',
      title: 'Shared',
    })
  })
  it('uses native Workbench separately from node DM, room stage, inbox and identity settings', () => {
    const shell = sourceOf('components/workbench.tsx'),
      store = sourceOf('store.ts'),
      settings = sourceOf('components/peerSettings.tsx')
    expect(shell).toMatch(/state\.shellRail\s*===\s*'dm'/)
    expect(shell).toContain('actions.sendDm')
    expect(shell).toContain('<RoomStage')
    expect(shell).toContain('<SystemInboxDrawer')
    expect(shell).toContain('<PeerNetworkSettings')
    expect(shell).toContain('<CoworkerSettings')
    expect(store).toContain("this.call('workbench.baseline')")
    expect(store).toContain("this.imCall('im.listDm'")
    expect(store).not.toContain("this.call('baseline')")
    expect(settings).toContain('allow_auto_join_rooms')
    expect(settings).not.toContain('allowAutoJoinRooms')
  })
  it('groups joined spaces by their visible child projections and exposes primary navigation', () => {
    const rail = sourceOf('components/SpaceRail.tsx'),
      sidebar = sourceOf('components/chat/Sidebar.tsx')
    expect(rail).toContain("r.kind === 'space'")
    expect(rail).toMatch(/state\.shellRail\s*===\s*'inbox'/)
    expect(sidebar).toContain('space.visible_rooms.map')
    expect(sidebar).toContain('im.setLocalPrefs')
    expect(sidebar).toContain('im.markRead')
    expect(sidebar).toContain('im.leaveRoom')
    expect(sidebar).not.toContain('state.coworkers')
  })
  it('uses DSH controls for new shell actions and avoids raw native select/details', () => {
    const shell = sourceOf('components/workbench.tsx'),
      all = [
        'components/workbench.tsx',
        'components/SpaceRail.tsx',
        'components/chat/Sidebar.tsx',
        'components/SystemInboxDrawer.tsx',
      ]
        .map(sourceOf)
        .join('\n')
    expect(shell).toContain('Select')
    expect(all).not.toMatch(/<select\b/)
    expect(all).not.toMatch(/<details\b/)
  })
})

describe('native Human IM view helpers', () => {
  it('scopes room RPCs to the explicit host-qualified room and actor', () => {
    expect(scope(room())).toEqual({
      room_id: 'shared',
      host_node_id: 'node-host',
      actor: 'default',
    })
  })
  it('blocks writes to spaces, migrated rooms, expired memberships, and read-only member posts', () => {
    expect(canPost(room(), false)).toBe(true)
    expect(canPost(room({ kind: 'space' }), false)).toBe(false)
    expect(canPost(room({ post_policy: 'admins_only', role: 'member' }), false)).toBe(false)
    expect(canPost(room({ eviction_at: 1 }), false)).toBe(false)
    expect(canPost(room({ migration: { read_only: true } }), false)).toBe(false)
    expect(canPost(room({ allow_comments: false }), true)).toBe(false)
  })
  it('classifies previews and rejects executable media URLs', () => {
    expect(previewKind('image/png')).toBe('image')
    expect(previewKind('video/mp4')).toBe('video')
    expect(previewKind('audio/ogg')).toBe('audio')
    expect(previewKind('application/pdf')).toBe('pdf')
    expect(isSafeMediaUrl('/coworker/media/a/b/c')).toBe(true)
    expect(isSafeMediaUrl('https://example.com/a.png')).toBe(true)
    expect(isSafeMediaUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeMediaUrl('data:text/html,<script/>')).toBe(false)
  })
  it('distinguishes informational board entries from stateful tasks', () => {
    expect(boardItemKind({ status: null })).toBe('info')
    expect(boardItemKind({ status: 'todo' })).toBe('task')
  })
  it('derives the guide checklist from Workbench profile plus native node and rooms', () => {
    const state = {
      userProfile: { name: 'Alice' },
      coworkers: [],
      imRooms: [room()],
      imPeers: [{ node_id: 'node-peer', enabled: true }],
    } as unknown as CoworkerUiState
    expect(computeChecklistStatus(state)).toEqual([
      { id: 'profile', done: true },
      { id: 'coworker', done: false },
      { id: 'room', done: true },
      { id: 'federation', done: true, optional: true },
    ])
  })
  it('keeps context action model ids and disabling semantics stable', () => {
    const t = (key: string) => key
    const entries = rowMenuEntries(t, {
      kind: 'direct',
      active: true,
      level: 'all',
      unread: 0,
      role: 'member',
      archived: false,
    })
    expect(entries.map((x) => x.id)).toEqual(['open', 'remark', 'notify', 'read'])
    const openEntry = entries.find(
      (x): x is Extract<(typeof entries)[number], { label: string }> => x.id === 'open',
    )
    const readEntry = entries.find(
      (x): x is Extract<(typeof entries)[number], { label: string }> => x.id === 'read',
    )
    expect(openEntry?.disabled).toBe(true)
    expect(readEntry?.disabled).toBe(true)
  })
})

describe('Workbench, localization, and extension constraints', () => {
  it('keeps the Workbench/admin settings and guide reachable from the new shell', () => {
    const shell = sourceOf('components/workbench.tsx'),
      settings = sourceOf('components/settings.tsx'),
      guide = sourceOf('components/chat/GuideView.tsx')
    expect(shell).toContain('<CoworkerSettings')
    expect(shell).toMatch(/state\.view\s*===\s*'guide'/)
    expect(shell).toMatch(/state\.view\s*===\s*'settings'/)
    expect(shell).toContain('GettingStartedChecklist')
    expect(settings).toContain('actions.loadBaseline')
    expect(sourceOf('store.ts')).toContain("this.call('workbench.baseline')")
    expect(guide).toContain('restartGuide')
  })
  it('keeps English and Chinese locale keys and placeholders in parity', () => {
    const en = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'en.json'), 'utf8'))
    const zh = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'zh.json'), 'utf8'))
    expect(localeKeys(en)).toEqual(localeKeys(zh))
    const walk = (a: unknown, b: unknown, key = ''): void => {
      if (typeof a === 'string') {
        expect(placeholders(a), key).toEqual(placeholders(typeof b === 'string' ? b : ''))
        return
      }
      if (a && typeof a === 'object')
        for (const [k, v] of Object.entries(a as Record<string, unknown>))
          walk(v, (b as Record<string, unknown> | undefined)?.[k], key ? `${key}.${k}` : k)
    }
    walk(en, zh)
    const enUi = (en as { ui: Record<string, string> }).ui,
      zhUi = (zh as { ui: Record<string, string> }).ui
    for (const [key, value] of Object.entries(enUi)) {
      expect(value.trim(), `en ${key}`).not.toBe('')
      expect(zhUi[key]?.trim(), `zh ${key}`).not.toBe('')
    }
    for (const key of [
      'nav.home',
      'nav.rooms',
      'nav.newRoom',
      'inbox.title',
      'peer.globalSettings',
      'room.kind.space',
    ]) {
      expect(enUi[key], key).toBeTruthy()
      expect(zhUi[key], key).toBeTruthy()
    }
  })
  it('keeps the historical Relay URL format isolated to address helpers, not native UI identities', () => {
    const clientSources = sourceFiles(clientRoot)
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n')
    expect(clientSources).not.toMatch(/cw_[A-Za-z0-9_-]+/)
  })
})
