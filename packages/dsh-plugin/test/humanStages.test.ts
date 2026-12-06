import { describe, expect, it } from 'vitest'
import { quotePreview } from '../src/client/components/chat/roomPanels.js'
import { canPost } from '../src/client/components/chat/receipts.js'
import type { HumanRoomView } from '../src/client/imViews.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const room = (patch: Partial<HumanRoomView> = {}): HumanRoomView => ({
  room_id: 'room1',
  host_node_id: 'im_host123456',
  name: 'Room',
  kind: 'group',
  owner_member_id: 'main@im_host123456',
  extensions: {},
  announcement_version: 0,
  tags: [],
  members: [],
  latest_seq: 1,
  latest_event_seq: 1,
  room_state_version: 1,
  updated_at: 0,
  members_visible: true,
  allow_member_dm: false,
  read_receipts_enabled: true,
  post_policy: 'all',
  invite_policy: 'all_members',
  allow_comments: true,
  allow_multi_hop: true,
  slow_mode_seconds: 0,
  voice_speak_policy: 'all',
  max_attachment_bytes: 10 * 1024 * 1024,
  actor: 'main',
  role: 'owner',
  member_count: 1,
  history_visible_from_seq: 1,
  self_tag_ids: [],
  visible_rooms: [],
  messages: [],
  reachable: true,
  sync_after_seq: 0,
  sync_after_event_seq: 0,
  ...patch,
})
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/client/components/chat',
)
const source = (file: string) => readFileSync(path.join(root, file), 'utf8')

describe('human room stage behavior', () => {
  it('enforces channel posting/comments and migration read-only state', () => {
    expect(
      canPost(room({ kind: 'channel', post_policy: 'admins_only', role: 'member' }), false),
    ).toBe(false)
    expect(
      canPost(room({ kind: 'channel', post_policy: 'admins_only', role: 'admin' }), false),
    ).toBe(true)
    expect(canPost(room({ allow_comments: false }), true)).toBe(false)
    expect(canPost(room({ migration: { new_room_id: 'next' } }), false)).toBe(false)
  })
  it('uses the exact localized recalled marker in quoted previews', () => {
    expect(
      quotePreview(
        {
          message_id: 'x',
          client_msg_id: 'x',
          seq: 1,
          speaker_actor: 'main',
          speaker_node_id: 'im_host123456',
          speaker_name: '',
          content: 'secret',
          created_at: '',
          mentions: [],
          mention_all: false,
          attachments: [],
          recalled_at: 'now',
          edit_version: 0,
          reactions: [],
        },
        (key) => (key === 'chat.recalledQuote' ? '[Recalled message]' : key),
      ),
    ).toBe('[Recalled message]')
  })
  it('uses scoped flat IM RPC and no proxy legacy contract for core actions', () => {
    const stage =
      source('Composer.tsx') +
      source('MessageList.tsx') +
      source('VoiceStage.tsx') +
      source('receipts.ts')
    for (const endpoint of [
      'im.sendMessage',
      'im.markRead',
      'im.getReadReceipts',
      'im.prepareAttachment',
      'im.uploadAttachment',
      'im.voicePresence',
      'im.voiceSignal',
    ])
      expect(stage).toContain(endpoint)
    expect(stage).not.toContain('coworkerId')
  })
  it('observes in-viewport messages for dwell receipts instead of polling', () => {
    expect(source('receipts.ts')).toContain('setTimeout')
    expect(source('receipts.ts')).toContain('IntersectionObserver')
    expect(source('MessageList.tsx')).toContain('im.markRead')
    expect(source('MessageList.tsx')).toContain('im.getReadReceipts')
  })
  it('implements encrypted file staging and ephemeral WebRTC signaling', () => {
    expect(source('receipts.ts')).toContain('data_base64')
    expect(source('VoiceStage.tsx')).toContain('new RTCPeerConnection')
    expect(source('VoiceStage.tsx')).toContain('6_000')
    expect(source('VoiceStage.tsx')).toContain('getDisplayMedia')
  })
})
