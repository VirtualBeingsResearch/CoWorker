import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AttentionFeedbackScheduler,
  AttentionRouter,
  Brain,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  MockLLMProvider,
  ShortTermMemory,
  type ImRuntime,
} from '../src/index.js'
import type { NodeEvent, RoomInvite, RoomMessage, RoomView } from '@virtualbeings/im-proto/node'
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
  const pendingInvites: RoomInvite[] = []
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
      peekInvites: () => [...pendingInvites],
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
  const emitEvent = async (event: NodeEvent) => {
    for (const listener of onEvents) {
      await listener(event)
    }
  }
  const emit = async () => {
    await emitEvent({
      type: 'room.message',
      node_id: 'local-node',
      at: Date.now(),
      room_id: room.room_id,
      details: { actor: 'main', message, room: room.name },
    })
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
  return {
    mailbox,
    shortTerm,
    inbox,
    emit,
    emitEvent,
    channel,
    receiveDm,
    receiveEnvelope,
    router,
    room,
    available,
    pendingInvites,
  }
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

describe('ImAttentionBridge tray invites and one-shot notices', () => {
  function makeInvite(inviteId: string, roomName: string): RoomInvite {
    return {
      status: 'pending',
      inviter_note: 'Join us',
      ticket: {
        invite_id: inviteId,
        room_id: `room-${inviteId}`,
        room_name: roomName,
        room_kind: 'group',
        host: { node_id: hostNode, endpoint: 'https://host.example/a2a', public_key: 'pk' },
        inviter_node_id: remoteNode,
        inviter_actor: 'alice',
        expires_at: '2026-12-31T12:00:00.000Z',
      },
    } as unknown as RoomInvite
  }

  it('delivers invites and one-shot notices at idle boundaries and consumes notices immediately', async () => {
    const { inbox, emitEvent, router, pendingInvites } = setup()
    const inv1 = makeInvite('inv-1', 'Alpha')
    pendingInvites.push(inv1)
    await emitEvent({
      type: 'room.invite',
      node_id: localNode,
      at: Date.now(),
      room_id: 'room-inv-1',
      details: { actor: 'main', status: 'pending', ticket: inv1.ticket },
    })
    await emitEvent({
      type: 'room.invite.result',
      node_id: localNode,
      at: Date.now(),
      room_id: 'room-auto',
      details: {
        actor: 'main',
        status: 'joined',
        autoJoined: true,
        ticket: {
          invite_id: 'inv-auto',
          room_id: 'room-auto',
          room_name: 'AutoRoom',
          room_kind: 'group',
          host: { node_id: hostNode },
          inviter_actor: 'bob',
        },
      },
    })
    // While active, neither invites nor one-shot notices interrupt.
    expect(inbox.size).toBe(0)

    // Entering idle delivers both in one diff and immediately consumes the one-shot notice.
    expect(withLocale('zh-CN', () => router.notifySleepEnter('main', 'idle'))).toBe(true)
    const first = inbox.getPending()
    expect(first).toHaveLength(1)
    expect(first[0]?.source).toBe('attention_tray')
    expect(first[0]?.content).toContain('inv-1')
    expect(first[0]?.content).toContain('AutoRoom')

    // Re-entering idle does not repeat the already-seen invite or consumed notice.
    router.notifySleepExit('main', 'idle', 'woken')
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.size).toBe(0)

    // While resident in idle, a new invite and a new one-shot notice wake immediately (0ms),
    // and the incremental diff omits the already-delivered inv-1.
    const inv2 = makeInvite('inv-2', 'Beta')
    pendingInvites.push(inv2)
    await withLocale('en', () =>
      emitEvent({
        type: 'room.invite',
        node_id: localNode,
        at: Date.now(),
        room_id: 'room-inv-2',
        details: { actor: 'main', status: 'pending', ticket: inv2.ticket },
      }),
    )
    const second = inbox.getPending()
    expect(second).toHaveLength(1)
    expect(second[0]?.content).toContain('inv-2')
    expect(second[0]?.content).not.toContain('inv-1')
    expect(second[0]?.content).not.toContain('AutoRoom')

    await withLocale('en', () =>
      emitEvent({
        type: 'room.invite.result',
        node_id: localNode,
        at: Date.now(),
        room_id: 'room-fail',
        details: {
          actor: 'main',
          status: 'expired',
          invite_id: 'inv-exp',
          ticket: { invite_id: 'inv-exp', room_name: 'OldRoom' },
        },
      }),
    )
    const third = inbox.getPending()
    expect(third).toHaveLength(1)
    expect(third[0]?.content).toContain('OldRoom')
    expect(third[0]?.content).not.toContain('inv-1')
    expect(third[0]?.content).not.toContain('inv-2')

    // Waiting state suppresses control item wakeups until idle.
    router.notifySleepExit('main', 'idle', 'woken')
    router.notifySleepEnter('main', 'waiting')
    await emitEvent({
      type: 'room.invite.result',
      node_id: localNode,
      at: Date.now(),
      room_id: 'room-rej',
      details: {
        actor: 'main',
        status: 'rejected',
        invite_id: 'inv-rej',
        ticket: { invite_id: 'inv-rej', room_name: 'RejectRoom' },
      },
    })
    expect(inbox.size).toBe(0)
    router.notifySleepExit('main', 'waiting', 'woken')
    expect(router.notifySleepEnter('main', 'idle')).toBe(true)
    expect(inbox.getPending()[0]?.content).toContain('RejectRoom')
  })

  it('consumes one-shot notices when delivered via post-compression full tray snapshot', async () => {
    const { shortTerm, inbox, emitEvent, router, pendingInvites } = setup()
    const inv = makeInvite('inv-comp', 'CompressRoom')
    pendingInvites.push(inv)
    await emitEvent({
      type: 'room.invite',
      node_id: localNode,
      at: Date.now(),
      room_id: 'room-comp',
      details: { actor: 'main', status: 'pending', ticket: inv.ticket },
    })
    await emitEvent({
      type: 'room.invite.result',
      node_id: localNode,
      at: Date.now(),
      room_id: 'room-once',
      details: {
        actor: 'main',
        status: 'joined',
        autoJoined: true,
        ticket: {
          invite_id: 'inv-once',
          room_id: 'room-once',
          room_name: 'OnceNoticeRoom',
          room_kind: 'group',
          host: { node_id: hostNode },
          inviter_actor: 'carol',
        },
      },
    })

    // Trigger compression while active (before any idle sleep).
    shortTerm.append({ role: 'user', content: 'work 1' })
    shortTerm.append({ role: 'assistant', content: 'work 2' })
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'summary'))
    await shortTerm.compressMessages(brain, { keepTailCount: 0 })

    expect(withLocale('zh-CN', () => router.syncTrayAfterCompression('main'))).toBe(true)
    const firstFull = shortTerm.all().filter((m) => m.source === 'attention_tray')
    expect(firstFull).toHaveLength(1)
    expect(firstFull[0]?.content).toContain('inv-comp')
    expect(firstFull[0]?.content).toContain('OnceNoticeRoom')

    // Entering idle right after does NOT re-deliver the invite or the consumed one-shot notice.
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.size).toBe(0)

    // A second full compression reinjects ONLY the still-pending invite — never the consumed notice.
    await shortTerm.compressMessages(brain, { keepTailCount: 0 })
    expect(withLocale('zh-CN', () => router.syncTrayAfterCompression('main'))).toBe(true)
    const secondFull = shortTerm.all().filter((m) => m.source === 'attention_tray')
    expect(secondFull).toHaveLength(1)
    expect(secondFull[0]?.content).toContain('inv-comp')
    expect(secondFull[0]?.content).not.toContain('OnceNoticeRoom')
  })

  it('does not wake a resting passive owner during startup bindIm housekeeping for pre-existing invites', () => {
    const mailbox = new MailboxStore(':memory:')
    const shortTerm = new ShortTermMemory(':memory:')
    const inbox = new InboxWatcher()
    const router = new AttentionRouter({ mailbox })
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir() })
    router.registerOwner({
      ownerId: 'main',
      shortTerm,
      inbox,
      scorer,
      getIsSleeping: () => true,
      getSleepState: () => 'idle',
    })
    router.notifySleepEnter('main', 'idle', 'rest')
    const preExistingInvite = makeInvite('inv-boot', 'BootRoom')
    const runtime = {
      identity: { node_id: localNode },
      actors: () => ['main'],
      settings: () => ({ max_auto_hops: 0 }),
      onEvent: () => () => {},
      onEnvelope: () => () => {},
      rooms: {
        peek: () => undefined,
        memberDmRoomView: () => undefined,
        list: () => [],
        peekInvites: () => [preExistingInvite],
      },
    } as unknown as ImRuntime
    const bridge = new ImAttentionBridge({ runtime, router, mailbox })
    cleanups.push(() => {
      bridge.close()
      router.shutdown()
      mailbox.close()
      shortTerm.close()
    })
    expect(inbox.size).toBe(0)
  })
})

describe('ImAttentionBridge hosted rooms and IM member_id mentions', () => {
  it('delivers remote posts in a locally hosted room even when actor hint is remote or omitted', async () => {
    const mailbox = new MailboxStore(':memory:')
    const shortTerm = new ShortTermMemory(':memory:')
    const inbox = new InboxWatcher()
    const router = new AttentionRouter({ mailbox, trayIdleWakeCooldownMs: 0 })
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir() })
    router.registerOwner({ ownerId: 'main', shortTerm, inbox, scorer, getIsSleeping: () => false })

    const hostedRoom = {
      room_id: 'hosted-1',
      host_node_id: localNode,
      actor: 'main',
      name: 'Hosted Test Group',
      kind: 'group',
      history_visible_from_seq: 1,
      announcement: null,
      read_receipts_enabled: false,
      allow_member_dm: false,
      messages: [] as RoomMessage[],
    } as unknown as RoomView

    const onEvents: Array<(event: NodeEvent) => void | Promise<void>> = []
    const runtime = {
      identity: { node_id: localNode },
      actors: () => ['main'],
      settings: () => ({ max_auto_hops: 0 }),
      onEvent: (listener: (event: NodeEvent) => void | Promise<void>) => {
        onEvents.push(listener)
        return () => {}
      },
      onEnvelope: () => () => {},
      rooms: {
        peek: (id: string, host: string, actor: string) =>
          id === hostedRoom.room_id && host === localNode && actor === 'main'
            ? hostedRoom
            : undefined,
        memberDmRoomView: () => undefined,
        list: (actor: string) => (actor === 'main' ? [hostedRoom] : []),
        peekInvites: () => [],
      },
    } as unknown as ImRuntime

    const bridge = new ImAttentionBridge({ runtime, router, mailbox })
    cleanups.push(() => {
      bridge.close()
      router.shutdown()
      mailbox.close()
      shortTerm.close()
    })

    const msg1: RoomMessage = {
      message_id: 'hosted-msg-1',
      client_msg_id: 'c-1',
      seq: 1,
      speaker_actor: 'default',
      speaker_node_id: remoteNode,
      speaker_name: 'Human',
      content: 'normal update in hosted group',
      created_at: '2026-12-26T09:00:00.000Z',
      mentions: [],
      mention_all: false,
      reply_to_id: null,
      thread_root_id: null,
      attachments: [],
      extra: {},
      edit_version: 0,
      reactions: [],
    }
    hostedRoom.messages.push(msg1)
    for (const listener of onEvents) {
      await listener({
        type: 'room.message',
        node_id: localNode,
        at: Date.now(),
        room_id: hostedRoom.room_id,
        details: {
          actor: 'default',
          host_node_id: localNode,
          message: msg1,
          room: hostedRoom.name,
        },
      })
    }

    const channel = `room:${hostedRoom.room_id}@${localNode}`
    expect(mailbox.listMessages(channel)).toHaveLength(1)
    expect(inbox.size).toBe(0)

    // Entering idle pushes the accumulated tray diff for the hosted room.
    expect(withLocale('zh-CN', () => router.notifySleepEnter('main', 'idle'))).toBe(true)
    const tray = inbox.getPending()
    expect(tray).toHaveLength(1)
    expect(tray[0]?.source).toBe('attention_tray')
    expect(tray[0]?.content).toContain('Hosted Test Group')
  })

  it('matches actor@localNodeId mentions for immediate wakeups and unread counts without matching other nodes', async () => {
    const mailbox = new MailboxStore(':memory:')
    const shortTerm = new ShortTermMemory(':memory:')
    const spriteShortTerm = new ShortTermMemory(':memory:')
    const inbox = new InboxWatcher()
    const spriteInbox = new InboxWatcher()
    const router = new AttentionRouter({ mailbox, trayIdleWakeCooldownMs: 0 })
    const mainScorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir() })
    const spriteScorer = new HeuristicAttentionScorer({
      ownerId: 'sprite:spr_1',
      dataDir: tempDir(),
    })
    router.registerOwner({
      ownerId: 'main',
      shortTerm,
      inbox,
      scorer: mainScorer,
      getIsSleeping: () => true,
      getSleepState: () => 'idle',
    })
    router.registerOwner({
      ownerId: 'sprite:spr_1',
      shortTerm: spriteShortTerm,
      inbox: spriteInbox,
      scorer: spriteScorer,
      getIsSleeping: () => true,
      getSleepState: () => 'idle',
    })

    const makeRoom = (actor: string) =>
      ({
        room_id: 'hosted-mentions',
        host_node_id: localNode,
        actor,
        name: 'Mention Room',
        kind: 'group',
        history_visible_from_seq: 1,
        announcement: null,
        read_receipts_enabled: false,
        allow_member_dm: false,
        messages: [] as RoomMessage[],
      }) as unknown as RoomView
    const mainRoom = makeRoom('main')
    const spriteRoom = makeRoom('sprite:spr_1')

    const onEvents: Array<(event: NodeEvent) => void | Promise<void>> = []
    const runtime = {
      identity: { node_id: localNode },
      actors: () => ['main', 'sprite:spr_1'],
      settings: () => ({ max_auto_hops: 0 }),
      onEvent: (listener: (event: NodeEvent) => void | Promise<void>) => {
        onEvents.push(listener)
        return () => {}
      },
      onEnvelope: () => () => {},
      rooms: {
        peek: (id: string, host: string, actor: string) => {
          if (id !== 'hosted-mentions' || host !== localNode) return undefined
          if (actor === 'main') return mainRoom
          if (actor === 'sprite:spr_1') return spriteRoom
          return undefined
        },
        memberDmRoomView: () => undefined,
        list: (actor: string) =>
          actor === 'main' ? [mainRoom] : actor === 'sprite:spr_1' ? [spriteRoom] : [],
        peekInvites: () => [],
      },
    } as unknown as ImRuntime

    const bridge = new ImAttentionBridge({ runtime, router, mailbox })
    cleanups.push(() => {
      bridge.close()
      router.shutdown()
      mailbox.close()
      shortTerm.close()
      spriteShortTerm.close()
    })

    const emitRoomMessage = async (msg: RoomMessage, actor: string) => {
      mainRoom.messages.push(msg)
      spriteRoom.messages.push(msg)
      for (const listener of onEvents) {
        await listener({
          type: 'room.message',
          node_id: localNode,
          at: Date.now(),
          room_id: 'hosted-mentions',
          details: { actor, host_node_id: localNode, message: msg, room: 'Mention Room' },
        })
      }
    }

    // 1. Mentioning main on ANOTHER node must NOT wake local main or count as a mention.
    await emitRoomMessage(
      {
        message_id: 'm-other-node',
        client_msg_id: 'c-other',
        seq: 1,
        speaker_actor: 'default',
        speaker_node_id: remoteNode,
        speaker_name: 'Human',
        content: '@main on other node',
        created_at: '2026-12-26T09:10:00.000Z',
        mentions: [`main@${otherRemote}`],
        mention_all: false,
        reply_to_id: null,
        thread_root_id: null,
        attachments: [],
        extra: {},
        edit_version: 0,
        reactions: [],
      },
      'main',
    )
    expect(inbox.size).toBe(0)
    expect(spriteInbox.size).toBe(0)
    const channel = `room:hosted-mentions@${localNode}`
    expect(router.listUnread('main').find((s) => s.channel_key === channel)?.mention_count).toBe(0)

    // 2. Mentioning local main@localNode wakes main immediately (mention_or_badge default), not sprite.
    await emitRoomMessage(
      {
        message_id: 'm-local-main',
        client_msg_id: 'c-main',
        seq: 2,
        speaker_actor: 'default',
        speaker_node_id: remoteNode,
        speaker_name: 'Human',
        content: '@main 在吗？',
        created_at: '2026-12-26T09:14:50.000Z',
        mentions: [`main@${localNode}`],
        mention_all: false,
        reply_to_id: null,
        thread_root_id: null,
        attachments: [],
        extra: {},
        edit_version: 0,
        reactions: [],
      },
      'main',
    )
    expect(inbox.size).toBe(1)
    expect(inbox.getPending()[0]?.content).toContain('@main 在吗？')
    expect(spriteInbox.size).toBe(0)

    // 3. In pure badge mode, actor@localNodeId increments mention_count and shows (@you included) in tray.
    mailbox.setChannelMode('sprite:spr_1', channel, 'badge')
    await emitRoomMessage(
      {
        message_id: 'm-local-sprite',
        client_msg_id: 'c-sprite',
        seq: 3,
        speaker_actor: 'default',
        speaker_node_id: remoteNode,
        speaker_name: 'Human',
        content: '@spr_1 check this',
        created_at: '2026-12-26T09:15:00.000Z',
        mentions: [`sprite:spr_1@${localNode}`],
        mention_all: false,
        reply_to_id: null,
        thread_root_id: null,
        attachments: [],
        extra: {},
        edit_version: 0,
        reactions: [],
      },
      'sprite:spr_1',
    )
    expect(spriteInbox.size).toBe(0)
    expect(
      router.listUnread('sprite:spr_1').find((s) => s.channel_key === channel)?.mention_count,
    ).toBe(1)
    expect(withLocale('zh-CN', () => router.notifySleepEnter('sprite:spr_1', 'idle'))).toBe(true)
    const spriteTray = spriteInbox.getPending()
    expect(spriteTray).toHaveLength(1)
    expect(spriteTray[0]?.content).toContain('包含 @你')
  })
})
