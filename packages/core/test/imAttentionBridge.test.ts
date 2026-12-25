import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AttentionFeedbackScheduler,
  AttentionRouter,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  ShortTermMemory,
  type ImRuntime,
} from '../src/index.js'
import type { NodeEvent, RoomMessage, RoomView } from '@virtualbeings/im-proto/node'
import type { PeerEnvelope } from '@virtualbeings/im-proto/wire'
import { ImAttentionBridge } from '../src/im/attentionBridge.js'

const localNode = 'im_aaaaaaaaaaaa'
const hostNode = 'im_bbbbbbbbbbbb'
const remoteNode = 'im_cccccccccccc'
const otherRemote = 'im_dddddddddddd'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'im-attention-bridge-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function setup(mode?: 'immediate' | 'digest' | 'badge' | 'mention_or_badge') {
  const mailbox = new MailboxStore(':memory:')
  const shortTerm = new ShortTermMemory(':memory:')
  const inbox = new InboxWatcher()
  const scheduler = new AttentionFeedbackScheduler({ delayMs: 60_000 })
  const router = new AttentionRouter({ mailbox, feedbackScheduler: scheduler })
  const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir() })
  router.registerOwner({ ownerId: 'main', shortTerm, inbox, scorer, getIsSleeping: () => false })
  const room = {
    room_id: 'room-a',
    host_node_id: hostNode,
    actor: 'main',
    name: 'Project room',
    kind: 'group',
    history_visible_from_seq: 1,
    announcement: null,
    read_receipts_enabled: false,
    allow_member_dm: true,
    messages: [],
  } as unknown as RoomView
  const message: RoomMessage = {
    message_id: 'msg-1',
    client_msg_id: 'client-1',
    seq: 1,
    speaker_actor: 'peer-agent',
    speaker_node_id: 'remote-node',
    speaker_name: 'Peer',
    content: 'A quiet room update',
    created_at: '2025-01-01T12:00:00.000Z',
    mentions: [],
    mention_all: false,
    reply_to_id: null,
    thread_root_id: null,
    attachments: [],
    extra: {},
    edit_version: 0,
    reactions: [],
  }
  room.messages = [message]
  const onEvents: Array<(event: NodeEvent) => void | Promise<void>> = []
  const onEnvelopes: Array<(envelope: PeerEnvelope) => void | Promise<void>> = []
  const available = new Set([remoteNode, otherRemote])
  const runtime = {
    identity: { node_id: localNode },
    actors: () => ['main'],
    settings: () => ({ max_auto_hops: 0 }),
    onEvent: (listener: (event: NodeEvent) => void | Promise<void>) => {
      onEvents.push(listener)
      return () => {}
    },
    onEnvelope: (listener: (envelope: PeerEnvelope) => void | Promise<void>) => {
      onEnvelopes.push(listener)
      return () => {}
    },
    rooms: {
      peek: () => room,
      memberDmRoomView: (
        id: string,
        source: string,
        target: string,
        from: string,
        to: string,
        host?: string,
      ) =>
        id === room.room_id &&
        (host === undefined || host === hostNode) &&
        available.has(source) &&
        target === localNode &&
        from === 'main' &&
        to === 'main' &&
        room.allow_member_dm
          ? room
          : undefined,
      list: () => [room],
      peekInvites: () => [],
    },
  } as unknown as ImRuntime
  const channel = `room:room-a@${hostNode}`
  if (mode) mailbox.setChannelMode('main', channel, mode)
  const bridge = new ImAttentionBridge({ runtime, router, mailbox })
  cleanups.push(() => {
    bridge.close()
    router.shutdown()
    scheduler.close()
    mailbox.close()
    shortTerm.close()
  })
  const emit = async () => {
    for (const listener of onEvents) {
      await listener({
        type: 'room.message',
        node_id: 'local-node',
        at: Date.now(),
        room_id: room.room_id,
        details: { actor: 'main', message, room: room.name },
      })
    }
  }
  const receiveEnvelope = async (event: PeerEnvelope) => {
    for (const listener of onEnvelopes) await listener(event)
  }
  const receiveDm = async (origin: string, target?: string, roomScoped = true) => {
    const event: PeerEnvelope = {
      protocol_version: 1,
      event_id: 'shared-dm-event',
      type: 'peer.dm',
      from_node_id: origin,
      timestamp: '2025-01-01T12:00:00.000Z',
      signature: 'fixture',
      payload: {
        dm_id: 'shared-dm-id',
        from_actor: 'main',
        to_actor: 'main',
        from_name: 'Remote',
        content: 'Private text',
        ...(roomScoped ? { room_id: room.room_id, host_node_id: hostNode } : {}),
        ...(target !== undefined ? { to_node_id: target } : {}),
      },
    }
    await receiveEnvelope(event)
  }
  return { mailbox, inbox, emit, channel, receiveDm, receiveEnvelope, router, room, available }
}

describe('ImAttentionBridge room defaults', () => {
  it('routes an unmentioned room message to the unread badge by default', async () => {
    const { mailbox, inbox, emit, channel } = setup()
    await emit()
    expect(mailbox.getCursor('main', channel).attention_mode).toBe('mention_or_badge')
    expect(inbox.size).toBe(0)
  })

  it('preserves an explicitly selected immediate room mode and uses the room address for replies', async () => {
    const { mailbox, inbox, emit, channel } = setup('immediate')
    const observed: Array<{ participant_id: string; content: string }> = []
    inbox.addObserver((event) =>
      observed.push({ participant_id: event.participant_id, content: event.content }),
    )
    await emit()
    expect(mailbox.getCursor('main', channel).attention_mode).toBe('immediate')
    expect(inbox.size).toBe(1)
    expect(observed[0]!.participant_id).toBe(channel)
    expect(mailbox.listMessages(channel)).toMatchObject([{ speaker_id: 'remote-node:peer-agent' }])
  })
})

describe('ImAttentionBridge room private replies', () => {
  it('separates same-name remote actors and exposes an exact reply address', async () => {
    const { mailbox, inbox, receiveDm, room } = setup()
    room.history_visible_from_seq = 35
    const first = `room_dm:room-a@${hostNode}:${localNode}:main:${remoteNode}:main`
    const second = `room_dm:room-a@${hostNode}:${localNode}:main:${otherRemote}:main`
    mailbox.setChannelMode('main', first, 'immediate')
    mailbox.setChannelMode('main', second, 'immediate')
    const observed: string[] = []
    inbox.addObserver((event) => observed.push(`${event.participant_id}\n${event.content}`))
    await receiveDm(remoteNode, otherRemote)
    await receiveDm(remoteNode, localNode, false)
    expect(observed).toEqual([])
    await receiveDm(remoteNode, localNode)
    await receiveDm(remoteNode, localNode)
    await receiveDm(otherRemote, localNode)
    expect(observed).toEqual([
      expect.stringContaining(`${first}\n[participant_id=${JSON.stringify(first)}]`),
      expect.stringContaining(`${second}\n[participant_id=${JSON.stringify(second)}]`),
    ])
    for (const rendered of observed) {
      expect(rendered).not.toContain('成员私信 成员私信')
      expect(rendered).not.toContain('member DM member DM')
    }
    const firstRows = mailbox.listMessages(first)
    const secondRows = mailbox.listMessages(second)
    expect(firstRows).toMatchObject([{ seq: 1, extra: { sender_node_id: remoteNode } }])
    expect(secondRows).toMatchObject([{ seq: 1, extra: { sender_node_id: otherRemote } }])
    expect(firstRows[0]!.message_id).not.toBe(secondRows[0]!.message_id)
    expect(firstRows[0]!.event_id).not.toBe(secondRows[0]!.event_id)
  })

  it('removes unread access when an exact member disappears and preserves legacy inbox keys', async () => {
    const { mailbox, receiveDm, router, available } = setup()
    const exact = `room_dm:room-a@${hostNode}:${localNode}:main:${remoteNode}:main`
    mailbox.setChannelMode('main', exact, 'badge')
    await receiveDm(remoteNode, localNode)
    expect(router.listUnread('main').map(({ channel_key }) => channel_key)).toContain(exact)
    available.delete(remoteNode)
    expect(router.listUnread('main').map(({ channel_key }) => channel_key)).not.toContain(exact)
    available.add(remoteNode)
    await receiveDm(remoteNode)
    expect(mailbox.listMessages(`room_dm:room-a@${hostNode}:main:main`)).toMatchObject([
      { speaker_id: `${remoteNode}:main`, message_id: 'shared-dm-id', event_id: 'shared-dm-event' },
    ])
  })
})

describe('ImAttentionBridge direct peer DMs', () => {
  it('uses a canonical peer:<nodeId>:<actor> reply address and keeps legacy rows readable', async () => {
    const { mailbox, inbox, receiveEnvelope, router } = setup()
    const observed: Array<{ participant_id: string; content: string }> = []
    inbox.addObserver((event) =>
      observed.push({ participant_id: event.participant_id, content: event.content }),
    )
    const directChannel = `peer:${remoteNode}:main`
    mailbox.setChannelMode('main', directChannel, 'immediate')

    await receiveEnvelope({
      protocol_version: 1,
      event_id: 'direct-dsh-event',
      type: 'peer.dm',
      from_node_id: remoteNode,
      timestamp: '2025-01-01T12:00:00.000Z',
      signature: 'fixture',
      payload: {
        dm_id: 'direct-dsh-dm',
        from_actor: 'default',
        to_actor: 'main',
        from_name: 'Human',
        content: 'Hello from DSH',
      },
    })
    expect(mailbox.listMessages(directChannel)).toMatchObject([
      {
        speaker_id: `peer:${remoteNode}:default`,
        message_id: 'direct-dsh-dm',
        event_id: 'direct-dsh-event',
      },
    ])
    expect(observed).toHaveLength(1)
    expect(observed[0]!.participant_id).toBe(`peer:${remoteNode}:default`)
    expect(observed[0]!.content).toContain(remoteNode)
    expect(observed[0]!.content).toContain('Hello from DSH')

    // Legacy stored mailbox rows without the `peer:` prefix must still render the real node ID.
    const legacy = mailbox.appendMessage({
      channel_key: directChannel,
      channel_label: 'Human',
      speaker_kind: 'peer',
      speaker_id: `${remoteNode}:default`,
      speaker_name: 'Human',
      content: 'Legacy direct text',
      attachments: [],
      recipient_owner_ids: ['main'],
      message_id: 'legacy-dm-id',
      event_id: 'legacy-dm-event',
      created_at: '2025-01-01T12:01:00.000Z',
      extra: { im: true },
    })
    await router.routeInbound('main', legacy, {
      is_mention: true,
      is_direct: true,
      attention_mode: 'immediate',
      source: 'im',
    })
    expect(observed).toHaveLength(2)
    expect(observed[1]!.content).toContain(remoteNode)
    expect(observed[1]!.content).toContain('Legacy direct text')
  })

  it('omits duplicate node IDs in both locales when sender name equals node ID', async () => {
    const { mailbox, inbox, receiveEnvelope } = setup()
    const observed: string[] = []
    inbox.addObserver((event) => observed.push(event.content))
    const directChannel = `peer:${remoteNode}:main`
    mailbox.setChannelMode('main', directChannel, 'immediate')

    await withLocale('zh-CN', () =>
      receiveEnvelope({
        protocol_version: 1,
        event_id: 'same-name-zh',
        type: 'peer.dm',
        from_node_id: remoteNode,
        timestamp: '2025-01-01T12:00:00.000Z',
        signature: 'fixture',
        payload: {
          dm_id: 'same-name-zh-dm',
          from_actor: 'default',
          to_actor: 'main',
          from_name: remoteNode,
          content: '你好',
        },
      }),
    )
    await withLocale('en', () =>
      receiveEnvelope({
        protocol_version: 1,
        event_id: 'same-name-en',
        type: 'peer.dm',
        from_node_id: remoteNode,
        timestamp: '2025-01-01T12:01:00.000Z',
        signature: 'fixture',
        payload: {
          dm_id: 'same-name-en-dm',
          from_actor: 'default',
          to_actor: 'main',
          from_name: remoteNode,
          content: 'hello',
        },
      }),
    )
    expect(observed).toHaveLength(2)
    expect(observed[0]).toContain(`${remoteNode}：你好`)
    expect(observed[0]).not.toContain(`${remoteNode}(${remoteNode})`)
    expect(observed[1]).toContain(`${remoteNode}: hello`)
    expect(observed[1]).not.toContain(`${remoteNode}(${remoteNode})`)
  })

  it('falls back cleanly in both locales when a DM attachment manifest cannot be materialized', async () => {
    const { mailbox, inbox, receiveEnvelope } = setup()
    const observed: Array<{ content: string; attachments?: unknown[] }> = []
    inbox.addObserver((event) =>
      observed.push({ content: event.content, attachments: event.attachments }),
    )
    const directChannel = `peer:${remoteNode}:main`
    mailbox.setChannelMode('main', directChannel, 'immediate')
    const manifest = {
      attachment_id: 'att_abcdefghijklmnop',
      source_node_id: remoteNode,
      target_node_id: localNode,
      blob_token: 'A'.repeat(43),
      file_key: 'B'.repeat(43),
      chunks: [{ chunk_sha256: 'a'.repeat(64), size: 32 }],
      sha256: 'b'.repeat(64),
      size: 16,
      filename: 'spec.pdf',
      media_type: 'application/pdf',
      created_at: '2025-01-01T12:00:00.000Z',
    }
    await withLocale('zh-CN', () =>
      receiveEnvelope({
        protocol_version: 1,
        event_id: 'att-fallback-zh',
        type: 'peer.dm',
        from_node_id: remoteNode,
        timestamp: '2025-01-01T12:00:00.000Z',
        signature: 'fixture',
        payload: {
          dm_id: 'att-fallback-zh-dm',
          from_actor: 'default',
          to_actor: 'main',
          from_name: remoteNode,
          content: '',
          attachments: [manifest],
        },
      }),
    )
    await withLocale('en', () =>
      receiveEnvelope({
        protocol_version: 1,
        event_id: 'att-fallback-en',
        type: 'peer.dm',
        from_node_id: remoteNode,
        timestamp: '2025-01-01T12:01:00.000Z',
        signature: 'fixture',
        payload: {
          dm_id: 'att-fallback-en-dm',
          from_actor: 'default',
          to_actor: 'main',
          from_name: remoteNode,
          content: '',
          attachments: [manifest],
        },
      }),
    )
    expect(observed).toHaveLength(2)
    expect(observed[0]!.content).toContain('[附件暂不可用：spec.pdf]')
    expect(observed[1]!.content).toContain('[Attachment unavailable: spec.pdf]')
    expect(JSON.stringify(mailbox.listMessages(directChannel))).not.toContain(manifest.file_key)
    expect(JSON.stringify(mailbox.listMessages(directChannel))).not.toContain(manifest.blob_token)
  })
})
