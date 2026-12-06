import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
import { ImAttentionBridge } from '../src/im/attentionBridge.js'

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
    host_node_id: 'remote-node',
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
  const runtime = {
    identity: { node_id: 'local-node' },
    actors: () => ['main'],
    settings: () => ({ max_auto_hops: 0 }),
    onEvent: (listener: (event: NodeEvent) => void | Promise<void>) => {
      onEvents.push(listener)
      return () => {}
    },
    onEnvelope: () => () => {},
    rooms: {
      peek: () => room,
      list: () => [room],
      peekInvites: () => [],
    },
  } as unknown as ImRuntime
  const channel = 'room:room-a@remote-node'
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
  return { mailbox, inbox, emit, channel }
}

describe('ImAttentionBridge room defaults', () => {
  it('routes an unmentioned room message to the unread badge by default', async () => {
    const { mailbox, inbox, emit, channel } = setup()
    await emit()
    expect(mailbox.getCursor('main', channel).attention_mode).toBe('mention_or_badge')
    expect(inbox.size).toBe(0)
  })

  it('preserves an explicitly selected immediate room mode', async () => {
    const { mailbox, inbox, emit, channel } = setup('immediate')
    await emit()
    expect(mailbox.getCursor('main', channel).attention_mode).toBe('immediate')
    expect(inbox.size).toBe(1)
  })
})
