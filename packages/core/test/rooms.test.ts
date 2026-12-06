import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AnalyticsStore,
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  RoomAttachmentStore,
  RoomManager,
  ShortTermMemory,
  createCommunicateTools,
  createMainCommunicateAdapter,
  createSpriteCommunicateAdapter,
  isMentionAll,
  makeSpriteManifest,
  roomChannelKey,
  roomParticipantId,
  spriteParticipantId,
  tr,
  type ConnectionSummary,
  type RoomBroadcastEvent,
  type RoomMemberInput,
  type SpriteManifest,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

interface Fixture {
  dataDir: string
  mailbox: MailboxStore
  router: AttentionRouter
  scheduler: AttentionFeedbackScheduler
  control: AttentionControl
  rooms: RoomManager
  roomEvents: RoomBroadcastEvent[]
  attachments: RoomAttachmentStore
  analytics: AnalyticsStore
  mainScorer: HeuristicAttentionScorer
  spriteScorer: HeuristicAttentionScorer
  mainInbox: InboxWatcher
  spriteInbox: InboxWatcher
  mainShortTerm: ShortTermMemory
  spriteShortTerm: ShortTermMemory
  localForwards: Array<Record<string, unknown>>
}

async function fixture(options: { localForward?: boolean } = {}): Promise<Fixture> {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-rooms-'))
  const mailbox = new MailboxStore(':memory:')
  const scheduler = new AttentionFeedbackScheduler({ delayMs: 600_000, minObservationMs: 0 })
  const router = new AttentionRouter({
    mailbox,
    feedbackScheduler: scheduler,
    digestWindowMs: 600_000,
  })
  let roomsRef: RoomManager | null = null
  const control = new AttentionControl({
    mailbox,
    router,
    scheduler,
    dumpDir: path.join(dataDir, 'outbox'),
    getRooms: () => roomsRef,
  })
  const mainShortTerm = new ShortTermMemory(':memory:')
  const spriteShortTerm = new ShortTermMemory(':memory:')
  const mainInbox = new InboxWatcher()
  const spriteInbox = new InboxWatcher()
  const mainScorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir })
  const spriteScorer = new HeuristicAttentionScorer({
    ownerId: 'sprite:spr_a',
    dataDir,
  })
  router.registerOwner({
    ownerId: 'main',
    shortTerm: mainShortTerm,
    inbox: mainInbox,
    scorer: mainScorer,
    getIsSleeping: () => false,
  })
  router.registerOwner({
    ownerId: 'sprite:spr_a',
    shortTerm: spriteShortTerm,
    inbox: spriteInbox,
    scorer: spriteScorer,
    getIsSleeping: () => false,
  })
  const localForwards: Array<Record<string, unknown>> = []
  const roomEvents: RoomBroadcastEvent[] = []
  const attachments = new RoomAttachmentStore({ dataDir })
  const analytics = new AnalyticsStore({ dataDir })
  const rooms = new RoomManager({
    dataDir,
    mailbox,
    router,
    onRoomEvent: (event) => {
      roomEvents.push(event)
    },
    analytics,
    attachments,
    ...(options.localForward
      ? {
          forwardLocalAgent: async (request) => {
            localForwards.push({
              participant_id: request.participant_id,
              content: request.content,
              mentions: request.mentions,
            })
          },
        }
      : {}),
  })
  roomsRef = rooms
  cleanups.push(() => {
    router.shutdown()
    scheduler.close()
    mailbox.close()
    mainShortTerm.close()
    spriteShortTerm.close()
    attachments.close()
    analytics.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return {
    dataDir,
    mailbox,
    router,
    scheduler,
    control,
    rooms,
    roomEvents,
    attachments,
    analytics,
    mainScorer,
    spriteScorer,
    mainInbox,
    spriteInbox,
    mainShortTerm,
    spriteShortTerm,
    localForwards,
  }
}

const MEMBERS: RoomMemberInput[] = [
  { id: 'alice', kind: 'user', display_name: 'Alice' },
  { id: 'main', kind: 'main', display_name: 'Main' },
  {
    id: 'spr_a',
    kind: 'sprite',
    display_name: 'Reviewer',
    participant_id: 'sprite:spr_a',
  },
  {
    id: 'desk',
    kind: 'local_agent',
    display_name: 'Desk',
    participant_id: 'desktop:d:actor',
  },
]

function createRoom(ctx: Fixture, overrides: Record<string, unknown> = {}) {
  return ctx.rooms.createRoom({
    id: 'frontend',
    name: 'Frontend room',
    description: 'A room for the frontend team',
    members: MEMBERS,
    ...overrides,
  })
}

describe('RoomManager', () => {
  it('persists rooms and keeps mailbox channel keys namespaced', async () => {
    const ctx = await fixture({ localForward: true })
    const room = createRoom(ctx)
    expect(room.id).toBe('frontend')
    expect(room.auto_hops_count).toBe(0)
    expect(room.members.find((member) => member.id === 'spr_a')?.attention_mode).toBe(
      'mention_or_badge',
    )
    expect(ctx.rooms.listRooms()).toHaveLength(1)
    const result = await ctx.rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'hello room',
    })
    expect(result.message.channel_key).toBe('room:frontend')
    expect(result.message.seq).toBe(1)
    expect(ctx.mailbox.listMessages(roomChannelKey(room.id))).toHaveLength(1)
    expect(() => createRoom(ctx)).toThrow()
  })

  it('accepts chunk-uploaded attachments by reference and pins them to the message', async () => {
    const ctx = await fixture()
    createRoom(ctx)
    const init = ctx.attachments.initUpload({
      roomId: 'frontend',
      filename: 'sheet.png',
      mediaType: 'image/png',
      expectedSize: 3,
      uploaderId: 'alice',
      kind: 'image',
    })
    expect(ctx.attachments.appendChunk(init.upload_id, 0, Buffer.from('png')).uploaded_bytes).toBe(
      3,
    )
    const uploaded = await ctx.attachments.completeUpload(init.upload_id)

    const result = await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: '能收到这个文件吗？',
      attachments: [
        {
          filename: 'sheet.png',
          media_type: 'image/png',
          attachment_id: uploaded.attachment_id,
          size: 3,
          kind: 'image',
          url: `/coworker/media/lan/frontend/${uploaded.attachment_id}`,
        },
      ],
    })

    // The store, not the client, is the source of truth for the file's metadata.
    expect(result.message.attachments[0]).toMatchObject({
      attachment_id: uploaded.attachment_id,
      filename: 'sheet.png',
      media_type: 'image/png',
      size: 3,
      kind: 'image',
    })
    // Posting pins the file, so LRU pruning cannot evict it from the transcript.
    expect(ctx.attachments.getAttachment('frontend', uploaded.attachment_id)?.message_seq).toBe(
      result.message.seq,
    )
    expect(ctx.attachments.pruneRoomAttachments('frontend', { maxBytes: 0 }).evicted).toBe(0)

    // An id this room does not own is rejected instead of advertised.
    await expect(
      ctx.rooms.postMessage('frontend', {
        speaker_kind: 'user',
        speaker_id: 'alice',
        content: 'stale file',
        attachments: [
          { filename: 'gone.png', media_type: 'image/png', attachment_id: 'att_missing' },
        ],
      }),
    ).rejects.toThrow(tr('room.attachment.not_found', { id: 'att_missing', room: 'frontend' }))
    expect(ctx.mailbox.listMessages(roomChannelKey('frontend'))).toHaveLength(1)
  })

  it('keeps an unmentioned sprite quiet while waking the main line under main_only', async () => {
    const ctx = await fixture({ localForward: true })
    createRoom(ctx)
    const result = await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'just chatting',
    })
    expect(result.auto_hops_count).toBe(0)
    expect(result.deliveries.find((item) => item.member_id === 'main')?.route).toBe('immediate')
    expect(result.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('badge')
    expect(ctx.mainInbox.size).toBe(1)
    expect(ctx.spriteInbox.size).toBe(0)
    const pin = ctx.spriteShortTerm
      .listPinned()
      .find((item) => item.pin_id === 'unread_notifications')
    expect(pin?.content).toContain('Frontend room')
    expect(pin?.content).toContain('attention:control')
    expect(ctx.localForwards).toHaveLength(0)
  })

  it('keeps an unmentioned comment quiet instead of waking the main line', async () => {
    const ctx = await fixture({ localForward: true })
    createRoom(ctx)
    const root = await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'release notes',
    })
    // The post itself opens a turn on the main line.
    expect(root.deliveries.find((item) => item.member_id === 'main')?.route).toBe('immediate')
    const inboxAfterPost = ctx.mainInbox.size

    const comment = await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'a note under the post',
      thread_root_id: root.message.message_id,
    })
    // A comment is not addressed to the room, so it only refreshes the unread
    // tray; it must not wake the member or open another main-line turn.
    expect(comment.deliveries.find((item) => item.member_id === 'main')?.route).toBe('badge')
    expect(comment.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('badge')
    expect(ctx.mainInbox.size).toBe(inboxAfterPost)

    const mentioned = await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'hi @Main, this one is for you',
      thread_root_id: root.message.message_id,
    })
    // An explicit mention in a comment still interrupts that member.
    expect(mentioned.deliveries.find((item) => item.member_id === 'main')?.route).toBe('immediate')
    expect(ctx.mainInbox.size).toBe(inboxAfterPost + 1)
  })

  it('follows each member mode under member_modes for unmentioned human speech', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'quiet',
      name: 'Quiet room',
      members: [
        { id: 'alice', kind: 'user' },
        { id: 'main', kind: 'main', attention_mode: 'digest' },
        {
          id: 'spr_a',
          kind: 'sprite',
          display_name: 'Reviewer',
          participant_id: 'sprite:spr_a',
          attention_mode: 'mention_or_badge',
        },
      ],
      default_unmentioned_policy: 'member_modes',
    })
    const result = await ctx.rooms.postMessage('quiet', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'member mode check',
    })
    expect(result.deliveries.find((item) => item.member_id === 'main')?.route).toBe('digest')
    expect(result.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('badge')
    expect(ctx.mainInbox.size).toBe(0)
    expect(ctx.spriteInbox.size).toBe(0)
  })

  it('wakes an exactly mentioned sprite and forwards only mentioned local agents', async () => {
    const ctx = await fixture({ localForward: true })
    createRoom(ctx)
    ctx.router.readUnread('sprite:spr_a', 'room:frontend')
    await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'hey @Reviewer please look',
    })
    expect(ctx.spriteInbox.size).toBe(1)
    expect(ctx.localForwards).toHaveLength(0)

    await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'hello @Desk can you check this?',
    })
    expect(ctx.localForwards).toHaveLength(1)
    expect(ctx.localForwards[0]?.['participant_id']).toBe('desktop:d:actor')
    expect(String(ctx.localForwards[0]?.['content'])).toContain('Frontend room')
    expect(String(ctx.localForwards[0]?.['content'])).toContain('Alice')
    expect(ctx.spriteInbox.size).toBe(1)
  })

  it('breaks AI-to-AI loops at max_auto_hops and resets the counter on human speech', async () => {
    const ctx = await fixture({ localForward: true })
    ctx.rooms.createRoom({
      id: 'auto',
      name: 'Auto room',
      members: [
        { id: 'alice', kind: 'user' },
        { id: 'main', kind: 'main' },
        {
          id: 'spr_a',
          kind: 'sprite',
          display_name: 'Reviewer',
          participant_id: 'sprite:spr_a',
          attention_mode: 'immediate',
        },
        {
          id: 'desk',
          kind: 'local_agent',
          display_name: 'Desk',
          participant_id: 'desktop:d:actor',
        },
      ],
      default_unmentioned_policy: 'member_modes',
      max_auto_hops: 2,
    })
    await ctx.rooms.postMessage('auto', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'reset the loop',
    })
    expect(ctx.rooms.getRoom('auto')?.auto_hops_count).toBe(0)
    ctx.spriteInbox.getPending()

    const first = await ctx.rooms.postMessage('auto', {
      speaker_kind: 'main',
      speaker_id: 'main',
      content: 'AI hop one',
    })
    expect(first.auto_hops_count).toBe(1)
    expect(first.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('immediate')
    expect(ctx.spriteInbox.size).toBe(1)
    ctx.spriteInbox.getPending()

    const second = await ctx.rooms.postMessage('auto', {
      speaker_kind: 'main',
      speaker_id: 'main',
      content: 'AI hop two',
    })
    expect(second.auto_hops_count).toBe(2)
    expect(second.loop_breaker).toBe(false)
    ctx.spriteInbox.getPending()

    const third = await ctx.rooms.postMessage('auto', {
      speaker_kind: 'main',
      speaker_id: 'main',
      content: 'AI hop three @Desk',
    })
    expect(third.auto_hops_count).toBe(3)
    expect(third.loop_breaker).toBe(true)
    expect(third.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('badge')
    expect(ctx.spriteInbox.size).toBe(0)
    expect(ctx.localForwards).toHaveLength(0)

    await ctx.rooms.postMessage('auto', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'human takes over',
    })
    expect(ctx.rooms.getRoom('auto')?.auto_hops_count).toBe(0)
    expect(ctx.spriteInbox.size).toBe(1)
  })

  it('routes communicate(room:...) and communicate(attention:control) for main and sprites', async () => {
    const ctx = await fixture()
    createRoom(ctx)
    const fallbackConnections: ConnectionSummary[] = []
    const adapter = createMainCommunicateAdapter({
      fallback: {
        send: async () => 'external',
        listConnections: () => fallbackConnections,
      },
      getRegistry: () => null,
      getBubbles: () => null,
      getAttentionControl: () => ctx.control,
      getRooms: () => ctx.rooms,
      getMainDisplayName: () => 'Main',
    })
    const tools = createCommunicateTools(adapter)
    const communicate = tools.find((tool) => tool.definition.name === 'communicate')!
    const listConnections = tools.find((tool) => tool.definition.name === 'list_connections')!

    const sent = String(
      await communicate.execute(
        {
          participant_id: roomParticipantId('frontend'),
          message: 'hello from the tool',
        },
        {},
      ),
    )
    expect(sent).toContain('Frontend room')
    expect(ctx.rooms.listMessages('frontend').at(-1)?.content).toBe('hello from the tool')
    const connections = String(await listConnections.execute({}, {}))
    expect(connections).toContain(roomParticipantId('frontend'))

    const inspected = String(
      await communicate.execute(
        {
          participant_id: 'attention:control',
          extra: { action: 'inspect' },
        },
        {},
      ),
    )
    expect(inspected).toContain('main')
    expect(inspected).toContain('v')

    const manifest: SpriteManifest = makeSpriteManifest({
      id: 'spr_a',
      name: 'Reviewer',
      role: 'review',
    })
    const hostInbox = new InboxWatcher()
    const spriteAdapter = createSpriteCommunicateAdapter({
      spriteId: 'spr_a',
      registry: {
        list: () => [manifest],
        getManifest: () => manifest,
        getRuntime: () => null,
      },
      host: {
        mainInbox: hostInbox,
        external: {
          send: async () => 'external',
          supportsMessageExtra: () => false,
        },
      },
      dataDir: ctx.dataDir,
      getAttentionControl: () => ctx.control,
      getRooms: () => ctx.rooms,
    })
    const spriteInspection = await spriteAdapter.send({
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'inspect' },
    })
    expect(spriteInspection).toContain(spriteParticipantId('spr_a'))
    expect(spriteAdapter.listConnections().some((item) => item.channel === 'room')).toBe(true)
    await expect(
      spriteAdapter.send({ participant_id: 'openai:control', message: 'nope' }),
    ).rejects.toThrow()
    // A bubble address must fail loudly here, not fall through to the
    // external channel bus and silently vanish.
    await expect(
      spriteAdapter.send({ participant_id: 'bubble:bbl_missing', message: 'nope' }),
    ).rejects.toThrow('bubble:bbl_missing')
  })

  it('serves attention:control list, read, mode, feedback, inspect, and rollback actions', async () => {
    const ctx = await fixture()
    createRoom(ctx)
    await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: 'quiet badge notice',
    })
    const list = await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'list_unread' },
    })
    expect(list).toContain('room:frontend')
    expect(list).toContain('Frontend room')

    const read = await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'read_unread', channel_key: 'room:frontend', limit: 5 },
    })
    expect(read).toContain('quiet badge notice')
    // Each line carries the message time and the addressable speaker id.
    expect(read).toMatch(/- \[1\] \d\d-\d\d \d\d:\d\d Alice \(alice\)/)
    expect(
      ctx.spriteShortTerm.listPinned().some((item) => item.pin_id === 'unread_notifications'),
    ).toBe(false)
    expect(
      ctx.scheduler.listPending('sprite:spr_a').some((item) => item.kind === 'deferred_read'),
    ).toBe(true)

    await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'set_attention', channel_key: 'room:frontend', mode: 'digest' },
    })
    expect(ctx.control.inspectOwner('sprite:spr_a').channel_defaults['room:frontend']).toBe(
      'digest',
    )
    ctx.spriteScorer.setL0Lock('room:frontend', 'badge', 'human lock')
    await expect(
      ctx.control.handle('sprite:spr_a', {
        participant_id: 'attention:control',
        message: '',
        extra: { action: 'set_attention', channel_key: 'room:frontend', mode: 'immediate' },
      }),
    ).rejects.toThrow(/L0/)

    const eventId = ctx.rooms.listMessages('frontend').at(-1)!.message_id
    const feedback = await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'feedback', event_id: eventId, verdict: 'missed_urgent' },
    })
    expect(feedback).toContain('missed_urgent')
    const afterFeedback = ctx.control.inspectOwner('sprite:spr_a')
    expect(afterFeedback.feedback_stats.missed_urgent).toBe(1)
    expect(afterFeedback.sender_weights['alice'] ?? 0).toBeGreaterThan(0)

    const rollbackTarget = afterFeedback.version
    await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'set_attention', active_focus: ['temporary focus'] },
    })
    const rolledBack = await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'rollback', version: rollbackTarget },
    })
    expect(rolledBack).toContain(String(rollbackTarget))
    expect(ctx.control.inspectOwner('sprite:spr_a').active_focus).not.toContain('temporary focus')
    expect(ctx.control.inspectOwner('sprite:spr_a').l0_locks['room:frontend']?.mode).toBe('badge')
  })

  it('dumps an oversized unread read to a file and keeps a short preview inline', async () => {
    const ctx = await fixture()
    createRoom(ctx)
    const long = 'x'.repeat(5_000)
    await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: long,
    })
    const read = await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'read_unread', channel_key: 'room:frontend' },
    })
    const dumpDir = path.join(ctx.dataDir, 'outbox')
    const dumps = readdirSync(dumpDir)
    expect(dumps).toHaveLength(1)
    expect(read).toContain(dumps[0]!)
    expect(read.length).toBeLessThan(long.length)
    expect(readFileSync(path.join(dumpDir, dumps[0]!), 'utf8')).toContain(long)
  })

  it('keeps agent-to-agent collaboration unlimited when max_auto_hops is omitted', async () => {
    const ctx = await fixture({ localForward: true })
    ctx.rooms.createRoom({
      id: 'unbounded',
      name: 'Unbounded room',
      members: [
        { id: 'alice', kind: 'user' },
        { id: 'main', kind: 'main' },
        {
          id: 'spr_a',
          kind: 'sprite',
          display_name: 'Reviewer',
          participant_id: 'sprite:spr_a',
          attention_mode: 'immediate',
        },
      ],
      default_unmentioned_policy: 'member_modes',
    })
    expect(ctx.rooms.getRoom('unbounded')?.max_auto_hops).toBe(0)

    let result = await ctx.rooms.postMessage('unbounded', {
      speaker_kind: 'main',
      speaker_id: 'main',
      content: 'hop 0',
    })
    for (let hop = 1; hop <= 6; hop += 1) {
      result = await ctx.rooms.postMessage('unbounded', {
        speaker_kind: 'main',
        speaker_id: 'main',
        content: `hop ${hop}`,
      })
    }
    expect(result.auto_hops_count).toBe(7)
    expect(result.loop_breaker).toBe(false)
    expect(result.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('immediate')
  })

  it('records @all for every non-speaker member and keeps it in the unread tray', async () => {
    const ctx = await fixture({ localForward: true })
    createRoom(ctx)

    for (const token of ['@all', '@everyone', '@所有人']) {
      const result = await ctx.rooms.postMessage('frontend', {
        speaker_kind: 'user',
        speaker_id: 'alice',
        content: `hello ${token} please check`,
      })
      expect(result.mentions).toEqual(expect.arrayContaining(['main', 'spr_a', 'desk']))
      expect(result.mentions).not.toContain('alice')
      expect(result.message.mentions).toContain('all')
      expect(result.message.extra).toMatchObject({ mention_all: true })
      // `@all` is ambient: it refreshes the unread trays and never interrupts
      // a turn, so the main line and every sprite stay asleep.
      expect(result.deliveries.find((item) => item.member_id === 'main')?.route).toBe('badge')
      expect(result.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('badge')
    }
    expect(ctx.mainInbox.size).toBe(0)
    expect(ctx.spriteInbox.size).toBe(0)
    for (const shortTerm of [ctx.mainShortTerm, ctx.spriteShortTerm]) {
      const pin = shortTerm.listPinned().find((item) => item.pin_id === 'unread_notifications')
      expect(pin?.content).toContain('Frontend room')
      expect(pin?.content).toContain(tr('attention.tray.mention_suffix'))
    }

    // A named mention still wakes its target: only `@all` is tray-only.
    const direct = await ctx.rooms.postMessage('frontend', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: '@Reviewer ping',
    })
    expect(direct.deliveries.find((item) => item.member_id === 'spr_a')?.route).toBe('immediate')
    expect(ctx.spriteInbox.size).toBe(1)

    // Every mention-all post also forwards the explicitly mentioned local agent.
    expect(ctx.localForwards).toHaveLength(3)
    expect(isMentionAll('', ['@Everyone'])).toBe(true)
    expect(isMentionAll('', ['所有人'])).toBe(true)
    expect(isMentionAll('mention @all_list only')).toBe(false)
  })

  it('normalizes sprite member ids that already carry the sprite prefix', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'prefixed',
      name: 'Prefixed room',
      members: [
        { id: 'alice', kind: 'user' },
        {
          id: 'sprite:spr_a',
          kind: 'sprite',
          display_name: 'Reviewer',
          participant_id: 'sprite:spr_a',
          attention_mode: 'immediate',
        },
      ],
      default_unmentioned_policy: 'member_modes',
    })
    const result = await ctx.rooms.postMessage('prefixed', {
      speaker_kind: 'user',
      speaker_id: 'alice',
      content: '@Reviewer please review',
    })
    expect(result.deliveries.find((item) => item.member_id === 'sprite:spr_a')?.owner_id).toBe(
      'sprite:spr_a',
    )
    expect(ctx.rooms.listRoomsForOwner('sprite:spr_a')).toHaveLength(1)
  })

  it('accepts human posts after participant rotation and in legacy rooms without a user seat', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'rotated',
      name: 'Rotated room',
      members: [
        {
          id: 'alice',
          kind: 'user',
          display_name: 'Alice',
          participant_id: 'participant:old',
        },
        { id: 'main', kind: 'main' },
      ],
    })
    const rotated = await ctx.rooms.postMessage('rotated', {
      speaker_kind: 'user',
      speaker_id: 'participant:rotated',
      speaker_name: 'Alice',
      content: 'hello, guys',
    })
    expect(rotated.message.extra).toMatchObject({ member_id: 'alice' })
    expect(rotated.message.speaker_name).toBe('Alice')

    ctx.rooms.createRoom({
      id: 'legacy',
      name: 'Legacy room',
      members: [{ id: 'main', kind: 'main' }],
    })
    const legacy = await ctx.rooms.postMessage('legacy', {
      speaker_kind: 'user',
      speaker_id: 'participant:legacy',
      speaker_name: 'Legacy Alice',
      content: 'legacy hello',
    })
    expect(legacy.message.extra).toMatchObject({ member_id: 'participant:legacy' })
    expect(legacy.message.speaker_name).toBe('Legacy Alice')
  })

  it('normalizes member roles and sequence defaults and preserves them on update', async () => {
    const ctx = await fixture()
    const room = createRoom(ctx)
    expect(room.members.find((member) => member.id === 'alice')?.role).toBe('owner')
    expect(room.members.find((member) => member.id === 'main')?.role).toBe('member')
    for (const member of room.members) {
      expect(member.joined_at_seq).toBe(0)
      expect(member.history_visible_from_seq).toBe(0)
    }

    const explicit = ctx.rooms.createRoom({
      id: 'roles',
      name: 'Roles room',
      members: [
        {
          id: 'alice',
          kind: 'user',
          role: 'admin',
          joined_at_seq: 3,
          history_visible_from_seq: 2,
        },
        { id: 'main', kind: 'main', role: 'owner', joined_at_seq: 4 },
      ],
    })
    expect(explicit.members.find((member) => member.id === 'alice')).toMatchObject({
      role: 'admin',
      joined_at_seq: 3,
      history_visible_from_seq: 2,
    })
    expect(explicit.members.find((member) => member.id === 'main')).toMatchObject({
      role: 'owner',
      joined_at_seq: 4,
    })

    const updated = ctx.rooms.updateRoom('roles', {
      members: [
        { id: 'alice', kind: 'user' },
        { id: 'main', kind: 'main' },
      ],
    })
    expect(updated.members.find((member) => member.id === 'alice')).toMatchObject({
      role: 'admin',
      joined_at_seq: 3,
      history_visible_from_seq: 2,
    })
    expect(updated.members.find((member) => member.id === 'main')?.role).toBe('owner')
  })

  it('gives a legacy ownerless room back to its human seat on load', async () => {
    const ctx = await fixture()
    // Rooms persisted by an older host kept `member` for every seat, so the
    // human could never invite, kick, or delete again. Simulate that file.
    const legacy = {
      id: 'legacy',
      name: 'Legacy room',
      members: [
        { id: 'main', kind: 'main', role: 'member' },
        { id: 'alice', kind: 'user', role: 'member', display_name: 'Alice' },
      ],
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }
    const owned = {
      id: 'owned',
      name: 'Already owned',
      members: [
        { id: 'main', kind: 'main', role: 'owner' },
        { id: 'alice', kind: 'user', role: 'member', display_name: 'Alice' },
      ],
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }
    mkdirSync(path.join(ctx.dataDir, 'rooms'), { recursive: true })
    writeFileSync(
      path.join(ctx.dataDir, 'rooms', 'rooms.json'),
      JSON.stringify({ rooms: [legacy, owned] }),
      'utf8',
    )

    const reopened = new RoomManager({
      dataDir: ctx.dataDir,
      mailbox: ctx.mailbox,
      router: ctx.router,
    })
    expect(reopened.getRoom('legacy')?.members.find((member) => member.id === 'alice')?.role).toBe(
      'owner',
    )
    // A room that already has an owner is left exactly as persisted.
    expect(reopened.getRoom('owned')?.members.find((member) => member.id === 'alice')?.role).toBe(
      'member',
    )
    // The repaired role must reach disk so a restart does not regress.
    const persisted = JSON.parse(
      readFileSync(path.join(ctx.dataDir, 'rooms', 'rooms.json'), 'utf8'),
    ) as { rooms: Array<{ id: string; members: Array<{ id: string; role: string }> }> }
    expect(
      persisted.rooms
        .find((room) => room.id === 'legacy')
        ?.members.find((member) => member.id === 'alice')?.role,
    ).toBe('owner')
    // The human can invite again, which is the action the UI lost.
    const invited = reopened.inviteMember('legacy', 'alice', {
      member: { id: 'bob', kind: 'user', display_name: 'Bob' },
    })
    expect(invited.members.find((member) => member.id === 'bob')?.role).toBe('member')
  })
})

async function postAs(
  ctx: Fixture,
  roomId: string,
  content: string,
  extra: Partial<Parameters<Fixture['rooms']['postMessage']>[1]> = {},
) {
  return await ctx.rooms.postMessage(roomId, {
    speaker_kind: 'user',
    speaker_id: 'alice',
    content,
    ...extra,
  })
}

describe('RoomManager unified rooms, governance, threads, and actions', () => {
  it('supports group, channel, and space kinds with space linking and settings', () => {
    const ctxPromise = fixture()
    return ctxPromise.then(async (ctx) => {
      const space = ctx.rooms.createRoom({
        id: 'all-hands',
        name: 'All hands',
        kind: 'space',
        members: [{ id: 'alice', kind: 'user' }],
      })
      expect(space.kind).toBe('space')
      expect(space.space_id).toBeNull()
      const channel = ctx.rooms.createRoom({
        id: 'news',
        name: 'News',
        kind: 'channel',
        space_id: 'all-hands',
        members: MEMBERS,
        channel_post_policy: 'admins_only',
        allow_comments: false,
        allow_member_dm: true,
        read_receipts_enabled: true,
        analytics_visibility: 'admins',
        max_attachment_bytes: 1024,
        max_room_storage_bytes: 4096,
      })
      expect(channel.kind).toBe('channel')
      expect(channel.space_id).toBe('all-hands')
      expect(channel.channel_post_policy).toBe('admins_only')
      expect(channel.allow_comments).toBe(false)
      expect(channel.allow_member_dm).toBe(true)
      expect(channel.read_receipts_enabled).toBe(true)
      expect(channel.analytics_visibility).toBe('admins')
      expect(channel.max_attachment_bytes).toBe(1024)
      expect(channel.max_room_storage_bytes).toBe(4096)
      expect(ctx.rooms.getRoom('all-hands')?.child_room_ids).toContain('news')

      const patched = ctx.rooms.updateRoom('news', {
        space_id: null,
        kind: 'group',
        allow_comments: true,
      })
      expect(patched.kind).toBe('group')
      expect(patched.space_id).toBeNull()
      expect(patched.allow_comments).toBe(true)
      expect(ctx.rooms.getRoom('all-hands')?.child_room_ids).not.toContain('news')
      expect(() =>
        ctx.rooms.createRoom({ id: 'orphan', name: 'Orphan', space_id: 'missing' }),
      ).toThrow(tr('room.space_missing', { id: 'missing' }))
      expect(ctx.roomEvents.some((event) => event.type === 'room.updated')).toBe(true)
    })
  })

  it('enforces admins_only channel posting, comment policy, and one-level threads', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'broadcast',
      name: 'Broadcast',
      kind: 'channel',
      members: MEMBERS,
      channel_post_policy: 'admins_only',
      allow_comments: false,
    })
    const root = await postAs(ctx, 'broadcast', 'release notes')
    expect(root.message.seq).toBe(1)
    await expect(
      ctx.rooms.postMessage('broadcast', {
        speaker_kind: 'main',
        speaker_id: 'main',
        content: 'not allowed in the main timeline',
      }),
    ).rejects.toThrow(tr('room.channel_post_forbidden', { room: 'Broadcast' }))
    await expect(
      ctx.rooms.postMessage('broadcast', {
        speaker_kind: 'main',
        speaker_id: 'main',
        content: 'comment attempt',
        thread_root_id: root.message.message_id,
      }),
    ).rejects.toThrow(tr('room.comments_disabled', { room: 'Broadcast' }))

    ctx.rooms.updateRoom('broadcast', { allow_comments: true })
    const comment = await ctx.rooms.postMessage('broadcast', {
      speaker_kind: 'main',
      speaker_id: 'main',
      content: 'first comment',
      thread_root_id: root.message.message_id,
    })
    expect(comment.message.thread_root_id).toBe(root.message.message_id)
    const nested = await ctx.rooms.postMessage('broadcast', {
      speaker_kind: 'main',
      speaker_id: 'main',
      content: 'reply to a comment',
      thread_root_id: comment.message.message_id,
      reply_to_id: comment.message.message_id,
    })
    // Threads stay one level deep: a reply to a comment joins the root thread.
    expect(nested.message.thread_root_id).toBe(root.message.message_id)
    expect(nested.message.reply_to_id).toBe(comment.message.message_id)

    const all = ctx.rooms.listMessages('broadcast')
    expect(all).toHaveLength(3)
    const topLevel = ctx.rooms.listMessages('broadcast', { includeThreads: false })
    expect(topLevel.map((message) => message.seq)).toEqual([1])
    const threaded = ctx.rooms.listMessages('broadcast', {
      threadRootId: root.message.message_id,
    })
    expect(threaded.map((message) => message.seq)).toEqual([2, 3])
    const parent = ctx.rooms.listMessages('broadcast', { includeThreads: false })[0]!
    expect(parent.thread_reply_count).toBe(2)
    expect(parent.thread_latest_speaker).toBe('Main')
  })

  it('invites with history boundaries, then kicks, leaves, changes roles, and transfers ownership', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'gov',
      name: 'Governance',
      members: [
        { id: 'alice', kind: 'user', role: 'owner' },
        { id: 'bob', kind: 'user', role: 'admin', display_name: 'Bob' },
        { id: 'main', kind: 'main' },
        { id: 'spr_a', kind: 'sprite', participant_id: 'sprite:spr_a' },
      ],
    })
    for (let index = 1; index <= 25; index += 1) {
      await postAs(ctx, 'gov', `history ${index}`)
    }
    const carol = ctx.rooms.inviteMember('gov', 'alice', {
      member: { id: 'carol', kind: 'user', display_name: 'Carol' },
      history_mode: 'since_joined',
    })
    const dave = ctx.rooms.inviteMember('gov', 'alice', {
      member: { id: 'dave', kind: 'user', display_name: 'Dave' },
      history_mode: 'recent_20',
    })
    const erin = ctx.rooms.inviteMember('gov', 'alice', {
      member: { id: 'erin', kind: 'user', display_name: 'Erin' },
      history_mode: 'all',
    })
    expect(carol.members.find((member) => member.id === 'carol')).toMatchObject({
      joined_at_seq: 25,
      history_visible_from_seq: 26,
    })
    expect(dave.members.find((member) => member.id === 'dave')?.history_visible_from_seq).toBe(6)
    expect(erin.members.find((member) => member.id === 'erin')?.history_visible_from_seq).toBe(0)

    expect(ctx.rooms.listMessages('gov', { viewerOwnerId: 'user:carol' })).toHaveLength(0)
    expect(ctx.rooms.listMessages('gov', { viewerOwnerId: 'user:dave' })[0]?.seq).toBe(6)
    await postAs(ctx, 'gov', 'history 26')
    expect(ctx.rooms.listMessages('gov', { viewerOwnerId: 'user:carol' })).toHaveLength(1)

    const afterKick = ctx.rooms.kickMember('gov', 'bob', 'carol')
    expect(afterKick.members.some((member) => member.id === 'carol')).toBe(false)
    expect(afterKick.revoked_member_ids).toContain('carol')
    await expect(
      ctx.rooms.postMessage('gov', {
        speaker_kind: 'user',
        speaker_id: 'carol',
        content: 'still here?',
      }),
    ).rejects.toThrow()
    expect(() => ctx.rooms.kickMember('gov', 'bob', 'alice')).toThrow(tr('room.cannot_kick_owner'))
    expect(() => ctx.rooms.kickMember('gov', 'bob', 'bob')).toThrow(tr('room.cannot_kick_self'))

    const demoted = ctx.rooms.setMemberRole('gov', 'alice', 'bob', 'member')
    expect(demoted.members.find((member) => member.id === 'bob')?.role).toBe('member')
    const transferred = ctx.rooms.transferOwner('gov', 'alice', 'bob')
    expect(transferred.members.find((member) => member.id === 'bob')?.role).toBe('owner')
    expect(transferred.members.find((member) => member.id === 'alice')?.role).toBe('admin')
    expect(() => ctx.rooms.leaveRoom('gov', 'bob')).toThrow(
      tr('room.owner_must_transfer_before_leave', { room: 'Governance' }),
    )
    const left = ctx.rooms.leaveRoom('gov', 'alice')
    expect(left.members.some((member) => member.id === 'alice')).toBe(false)
    expect(left.revoked_member_ids).toContain('alice')
    expect(ctx.roomEvents.some((event) => event.type === 'room.member.changed')).toBe(true)
  })

  it('advertises HATEOAS operations per role and only with the allowed dm capability', () => {
    const ctxPromise = fixture()
    return ctxPromise.then((ctx) => {
      ctx.rooms.createRoom({
        id: 'ops',
        name: 'Ops',
        members: [
          { id: 'alice', kind: 'user', role: 'owner' },
          { id: 'bob', kind: 'user', role: 'admin' },
          { id: 'main', kind: 'main' },
        ],
      })
      const member = ctx.rooms.describeOperations('ops', 'main')
      const memberIds = member.operations.map((operation) => operation.id)
      expect(member).toMatchObject({
        protocol_version: 1,
        room_kind: 'group',
        caller_role: 'member',
      })
      expect(memberIds).toEqual(
        expect.arrayContaining([
          'members.list',
          'messages.search',
          'board.list',
          'board.upsert',
          'react',
          'edit_message',
          'recall_message',
          'forward_messages',
          'room.leave',
        ]),
      )
      expect(memberIds).toContain('members.invite')
      expect(memberIds).not.toContain('members.kick')
      expect(memberIds).not.toContain('room.delete')
      expect(memberIds).not.toContain('dm')

      const admin = ctx.rooms.describeOperations('ops', 'bob')
      const adminIds = admin.operations.map((operation) => operation.id)
      expect(adminIds).toEqual(
        expect.arrayContaining([
          'announcement.set',
          'announcement.clear',
          'members.invite',
          'members.kick',
          'board.delete',
          'room.update_meta',
        ]),
      )
      expect(adminIds).not.toContain('members.set_role')
      expect(adminIds).not.toContain('room.delete')

      const owner = ctx.rooms.describeOperations('ops', 'alice')
      const ownerIds = owner.operations.map((operation) => operation.id)
      expect(ownerIds).toEqual(
        expect.arrayContaining([
          'members.set_role',
          'room.transfer_owner',
          'room.settings',
          'room.analytics',
          'room.delete',
        ]),
      )
      expect(
        owner.operations.find((operation) => operation.id === 'react')?.params_schema,
      ).toBeTruthy()

      ctx.rooms.updateRoom('ops', { allow_member_dm: true })
      expect(
        ctx.rooms
          .describeOperations('ops', 'main')
          .operations.some((operation) => operation.id === 'dm'),
      ).toBe(true)
    })
  })

  it('renders the announcement and reply/thread context only in room-scoped inbound text', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'ann',
      name: 'Announcements',
      members: MEMBERS,
    })
    const root = await postAs(ctx, 'ann', 'root message')
    const updated = await ctx.rooms.setAnnouncement('ann', 'alice', {
      content: 'Freeze deploys until Friday',
      mention_all: true,
    })
    expect(updated.announcement).toMatchObject({
      content: 'Freeze deploys until Friday',
      version: 1,
      updated_by: 'alice',
    })
    // The mention_all announcement notice is ambient: AI members stay awake-safe.
    expect(ctx.spriteInbox.size).toBe(0)
    expect(
      ctx.mailbox
        .getUnreadSummaries('sprite:spr_a')
        .find((summary) => summary.channel_key === 'room:ann')?.mention_count,
    ).toBeGreaterThan(0)

    ctx.mainInbox.getPending()
    ctx.spriteInbox.getPending()
    await postAs(ctx, 'ann', 'now can we deploy?', {
      reply_to_id: root.message.message_id,
    })
    const expectedHeader = tr('room.inbound_announcement', {
      version: 1,
      content: 'Freeze deploys until Friday',
    })
    const mainPending = ctx.mainInbox
      .getPending()
      .map((event) => event.content)
      .join('\n')
    expect(mainPending).toContain(expectedHeader)
    expect(mainPending).toContain(
      tr('room.inbound_reply_context', {
        seq: root.message.seq,
        speaker: 'Alice',
        excerpt: 'root message',
      }),
    )
    expect(mainPending).toContain(
      tr('room.inbound_role_hint', { channel_id: 'room:ann', role: 'member' }),
    )
    // Never a global system pin.
    expect(
      ctx.mainShortTerm
        .listPinned()
        .some((pin) => pin.content.includes('Freeze deploys until Friday')),
    ).toBe(false)

    const read = await ctx.control.handle('sprite:spr_a', {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'read_unread', channel_key: 'room:ann' },
    })
    expect(read).toContain(expectedHeader)

    await expect(
      ctx.rooms.setAnnouncement('ann', 'main', { content: 'not allowed' }),
    ).rejects.toThrow()
    const cleared = await ctx.rooms.setAnnouncement('ann', 'alice', { content: '   ' })
    expect(cleared.announcement).toBeNull()
    expect(ctx.roomEvents.some((event) => event.type === 'room.announcement.updated')).toBe(true)
  })

  it('allows regular members to invite with clamped history, blocks remote peer owners, and disambiguates duplicate-name mentions by exact ID', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'collab',
      name: 'Collab',
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
        { id: 'main', kind: 'main', display_name: '搭档', role: 'member' },
        {
          id: 'main@cw_bbbbbbbbbbbbbbbb',
          kind: 'peer',
          node_id: 'cw_bbbbbbbbbbbbbbbb',
          remote_actor: 'main',
          display_name: '搭档',
          role: 'member',
        },
      ],
    })
    await postAs(ctx, 'collab', 'history before late member')

    // Owner invites a late member starting from the next seq, then that regular
    // member invites another member with `all` — history must stay clamped to
    // the inviter's visibility floor rather than leaking pre-join messages.
    ctx.rooms.inviteMember('collab', 'alice', {
      member: { id: 'bob', kind: 'user', display_name: 'Bob', role: 'member' },
      history_mode: 'since_joined',
    })
    const afterMemberInvite = ctx.rooms.inviteMember('collab', 'bob', {
      member: { id: 'carol', kind: 'user', display_name: 'Carol', role: 'member' },
      history_mode: 'all',
    })
    const bob = afterMemberInvite.members.find((m) => m.id === 'bob')!
    const carol = afterMemberInvite.members.find((m) => m.id === 'carol')!
    expect(carol.history_visible_from_seq).toBe(bob.history_visible_from_seq)

    // Regular member still cannot invite someone as admin or reinstate kicked users.
    expect(() =>
      ctx.rooms.inviteMember('collab', 'bob', {
        member: { id: 'dave', kind: 'user', display_name: 'Dave', role: 'admin' },
      }),
    ).toThrow()
    ctx.rooms.kickMember('collab', 'alice', 'carol')
    expect(() =>
      ctx.rooms.inviteMember('collab', 'bob', {
        member: { id: 'carol', kind: 'user', display_name: 'Carol', role: 'member' },
      }),
    ).toThrow()

    // Owner must belong to the host node (cannot be a remote peer on create or transfer).
    expect(() =>
      ctx.rooms.createRoom({
        id: 'bad-owner',
        name: 'Bad Owner',
        members: [
          {
            id: 'main@cw_bbbbbbbbbbbbbbbb',
            kind: 'peer',
            node_id: 'cw_bbbbbbbbbbbbbbbb',
            remote_actor: 'main',
            display_name: 'Remote',
            role: 'owner',
          },
        ],
      }),
    ).toThrow(tr('room.owner_must_be_local'))
    expect(() => ctx.rooms.transferOwner('collab', 'alice', 'main@cw_bbbbbbbbbbbbbbbb')).toThrow(
      tr('room.owner_must_be_local'),
    )

    // Explicit member-ID mention resolves ONLY the targeted duplicate-named member.
    const room = ctx.rooms.getRoom('collab')!
    const onlyRemote = ctx.rooms.resolveMentions(room, '@搭档 请看下', ['main@cw_bbbbbbbbbbbbbbbb'])
    expect(onlyRemote.map((m) => m.id)).toEqual(['main@cw_bbbbbbbbbbbbbbbb'])
    const onlyLocal = ctx.rooms.resolveMentions(room, '@搭档 请看下', ['main'])
    expect(onlyLocal.map((m) => m.id)).toEqual(['main'])
  })

  it('supports stateless and stateful board items with creator-scoped deletion', () => {
    const ctxPromise = fixture()
    return ctxPromise.then((ctx) => {
      ctx.rooms.createRoom({
        id: 'board',
        name: 'Board room',
        members: [
          { id: 'alice', kind: 'user', role: 'owner' },
          { id: 'main', kind: 'main' },
        ],
      })
      const stateless = ctx.rooms.upsertBoardItem('board', 'main', {
        title: 'Pinned context',
        content: 'Everything you need',
        status: null,
        pinned_message_id: 'msg-1',
      })
      expect(stateless.board[0]).toMatchObject({
        title: 'Pinned context',
        status: null,
        pinned_message_id: 'msg-1',
        created_by: 'main',
      })
      const stateful = ctx.rooms.upsertBoardItem('board', 'main', {
        title: 'Ship phase 1B-1',
        status: 'todo',
        assignee_id: 'main',
      })
      const item = stateful.board.find((entry) => entry.title === 'Ship phase 1B-1')!
      expect(item.status).toBe('todo')
      expect(item.assignee_id).toBe('main')
      const done = ctx.rooms.upsertBoardItem('board', 'main', {
        id: item.id,
        title: item.title,
        status: 'done',
      })
      expect(done.board.find((entry) => entry.id === item.id)?.status).toBe('done')
      const aliceItem = ctx.rooms.upsertBoardItem('board', 'alice', { title: 'Alice owned' })
      expect(() =>
        ctx.rooms.deleteBoardItem(
          'board',
          'main',
          aliceItem.board.find((entry) => entry.title === 'Alice owned')!.id,
        ),
      ).toThrow()
      const afterDelete = ctx.rooms.deleteBoardItem('board', 'main', item.id)
      expect(afterDelete.board.some((entry) => entry.id === item.id)).toBe(false)
      expect(ctx.roomEvents.some((event) => event.type === 'room.board.updated')).toBe(true)
    })
  })

  it('edits with version history and a light AI notice, recalls out of search, and toggles reactions', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'editor',
      name: 'Editor',
      members: MEMBERS,
    })
    const original = await postAs(ctx, 'editor', 'draft 项目周报总结')
    ctx.mainInbox.getPending()
    ctx.spriteInbox.getPending()
    const edited = await ctx.rooms.editMessage(
      'editor',
      'alice',
      original.message.message_id,
      'final 项目周报总结',
    )
    expect(edited.message.edit_version).toBe(1)
    expect(edited.message.edited_at).toBeTruthy()
    expect(edited.message.edit_history?.map((record) => record.version)).toEqual([0, 1])
    expect(edited.message.edit_history?.[0]?.content).toBe('draft 项目周报总结')
    expect(edited.message.edit_history?.[1]?.content).toBe('final 项目周报总结')
    expect(ctx.roomEvents.some((event) => event.type === 'room.message.edited')).toBe(true)
    const notice = tr('room.edit_notice', { seq: original.message.seq, version: 1 })
    expect(ctx.mainInbox.getPending().map((event) => event.content)).toContain(notice)
    expect(ctx.spriteInbox.getPending().map((event) => event.content)).toContain(notice)
    expect(
      ctx.rooms.listMessages('editor', { includeHistory: false })[0]?.edit_history,
    ).toBeUndefined()
    await expect(
      ctx.rooms.editMessage('editor', 'alice', 'missing-message', 'nope'),
    ).rejects.toThrow()
    await expect(
      ctx.rooms.editMessage('editor', 'main', original.message.message_id, 'nope'),
    ).rejects.toThrow(tr('room.edit_forbidden', { id: original.message.message_id }))

    ctx.rooms.updateRoom('editor', {})
    const searchable = ctx.rooms.searchMessages('editor', { q: '周报' })
    expect(searchable).toHaveLength(1)
    const reacted = ctx.rooms.toggleReaction('editor', 'main', original.message.message_id, '👍')
    expect(reacted.added).toBe(true)
    expect(reacted.message.reactions?.['👍']).toEqual(['main'])
    const removed = ctx.rooms.toggleReaction('editor', 'main', original.message.message_id, '👍')
    expect(removed.added).toBe(false)
    expect(removed.message.reactions?.['👍']).toBeUndefined()

    const recalled = ctx.rooms.recallMessage('editor', 'alice', original.message.message_id)
    expect(recalled.message.content).toBe('')
    expect(recalled.message.recalled_at).toBeTruthy()
    expect(recalled.message.attachments).toEqual([])
    expect(ctx.rooms.searchMessages('editor', { q: '周报' })).toHaveLength(0)
    expect(ctx.rooms.searchMessages('editor', { q: 'final' })).toHaveLength(0)
    expect(ctx.roomEvents.some((event) => event.type === 'room.message.recalled')).toBe(true)
  })

  it('searches English and CJK substrings while enforcing the viewer history boundary', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'searchroom',
      name: 'Search room',
      members: [{ id: 'alice', kind: 'user', role: 'owner' }],
    })
    await postAs(ctx, 'searchroom', '项目周报总结 alpha launch')
    await postAs(ctx, 'searchroom', 'unrelated beta note')
    ctx.rooms.inviteMember('searchroom', 'alice', {
      member: { id: 'main', kind: 'main' },
      history_mode: 'since_joined',
    })
    expect(ctx.rooms.searchMessages('searchroom', { q: '周报' })).toHaveLength(1)
    expect(ctx.rooms.searchMessages('searchroom', { q: 'alpha' })).toHaveLength(1)
    expect(() =>
      ctx.rooms.searchMessages('searchroom', { q: 'alpha * (beta) "quote' }),
    ).not.toThrow()
    expect(
      ctx.rooms.searchMessages('searchroom', { q: '周报' }, { id: 'main', kind: 'main' }),
    ).toHaveLength(0)
    expect(ctx.rooms.searchMessages('searchroom', { q: '周报' }, 'alice')).toHaveLength(1)
    // An invalid viewer is rejected instead of silently broadening the scope.
    expect(() => ctx.rooms.searchMessages('searchroom', { viewerOwnerId: 'user:ghost' })).toThrow()
  })

  it('forwards only messages visible to the source-room caller', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'source',
      name: 'Source',
      members: [{ id: 'alice', kind: 'user', role: 'owner', display_name: 'Alice' }],
    })
    const first = await postAs(ctx, 'source', 'forward me one')
    await postAs(ctx, 'source', 'forward me two')
    ctx.rooms.inviteMember('source', 'alice', {
      member: { id: 'main', kind: 'main' },
      history_mode: 'since_joined',
    })
    ctx.rooms.createRoom({
      id: 'target',
      name: 'Target',
      members: [
        { id: 'alice', kind: 'user', role: 'owner' },
        { id: 'main', kind: 'main' },
      ],
    })
    await expect(
      ctx.rooms.forwardMessages(
        'target',
        { id: 'main', kind: 'main' },
        {
          sourceRoomId: 'source',
          messageIds: [first.message.message_id],
        },
      ),
    ).rejects.toThrow(tr('room.forward_empty'))

    const forwarded = await ctx.rooms.forwardMessages('target', 'alice', {
      sourceRoomId: 'source',
      messageIds: [first.message.message_id],
      note: 'see this',
    })
    expect(forwarded.forwarded_count).toBe(1)
    expect(forwarded.message.content).toBe('see this')
    expect(forwarded.message.forwarded_items).toEqual([
      expect.objectContaining({
        source_channel: 'Source',
        source_message_id: first.message.message_id,
        speaker_name: 'Alice',
        content: 'forward me one',
      }),
    ])
    // A recalled source message is never forwarded.
    ctx.rooms.recallMessage('source', 'alice', first.message.message_id)
    await expect(
      ctx.rooms.forwardMessages('target', 'alice', {
        sourceRoomId: 'source',
        messageIds: [first.message.message_id],
      }),
    ).rejects.toThrow(tr('room.forward_empty'))
  })

  it('uses inclusive history floors for tail pages and rejects revoked aliases', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({ id: 'boundary', name: 'Boundary', members: MEMBERS })
    for (let index = 1; index <= 4; index += 1) await postAs(ctx, 'boundary', `visible ${index}`)
    ctx.rooms.inviteMember('boundary', 'alice', {
      member: { id: 'late', kind: 'user' },
      history_mode: 'since_joined',
    })
    for (let index = 5; index <= 7; index += 1) await postAs(ctx, 'boundary', `visible ${index}`)
    const page = ctx.rooms.listMessages('boundary', { viewerMemberId: 'late', tail: 2 })
    expect(page.map((message) => message.seq)).toEqual([6, 7])
    ctx.rooms.kickMember('boundary', 'alice', 'late')
    await expect(
      ctx.rooms.postMessage('boundary', {
        speaker_kind: 'user',
        speaker_id: 'late',
        content: 'revoked',
      }),
    ).rejects.toThrow()
  })

  it('tracks read receipts only while enabled and marks AI/human cursors separately', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'receipts',
      name: 'Receipts',
      members: MEMBERS,
      read_receipts_enabled: true,
    })
    expect(ctx.rooms.getReadReceipts('receipts').enabled).toBe(true)
    const posted = await postAs(ctx, 'receipts', 'read me')
    const marked = ctx.rooms.markMemberRead(
      'receipts',
      { id: 'main', kind: 'main' },
      posted.message.seq,
    )
    expect(marked.enabled).toBe(true)
    expect(marked.cursor.last_read_seq).toBe(posted.message.seq)
    const receipts = ctx.rooms.getReadReceipts('receipts', 'alice')
    expect(receipts.cursors.find((cursor) => cursor.member_id === 'main')).toMatchObject({
      owner_id: 'main',
      last_read_seq: posted.message.seq,
    })
    expect(receipts.cursors.find((cursor) => cursor.member_id === 'alice')?.owner_id).toBe(
      'user:alice',
    )
    expect(ctx.roomEvents.some((event) => event.type === 'room.read_receipts')).toBe(true)
    ctx.rooms.updateRoom('receipts', { read_receipts_enabled: false })
    expect(ctx.rooms.getReadReceipts('receipts')).toEqual({ enabled: false, cursors: [] })
  })

  it('dispatches communicate extra.action room helpers and keeps connections compact', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'actions',
      name: 'Actions',
      members: [
        { id: 'alice', kind: 'user', role: 'owner' },
        { id: 'main', kind: 'main', role: 'admin', display_name: 'Main' },
        { id: 'spr_a', kind: 'sprite', participant_id: 'sprite:spr_a' },
      ],
      allow_member_dm: true,
    })
    const adapter = createMainCommunicateAdapter({
      fallback: { send: async () => 'external', listConnections: () => [] },
      getRegistry: () => null,
      getBubbles: () => null,
      getAttentionControl: () => ctx.control,
      getRooms: () => ctx.rooms,
      getMainDisplayName: () => 'Main',
    })
    const tools = createCommunicateTools(adapter)
    const communicate = tools.find((tool) => tool.definition.name === 'communicate')!
    const run = async (extra: Record<string, unknown>, message = '') =>
      String(
        await communicate.execute(
          { participant_id: roomParticipantId('actions'), message, extra },
          {},
        ),
      )

    const help = await run({ action: 'help' })
    expect(help).toContain('members.list')
    expect(help).toContain('board.upsert')
    expect(help).toContain('announcement.set')

    const upserted = await run({ action: 'board.upsert', title: 'Action item', status: 'todo' })
    expect(upserted).toContain('Action item')
    const listed = await run({ action: 'board.list' })
    expect(listed).toContain('Action item')
    expect(listed).toContain('todo')

    const posted = await ctx.rooms.postMessage('actions', {
      speaker_kind: 'main',
      speaker_id: 'main',
      content: 'hello searchable world',
    })
    const search = await run({ action: 'messages.search', q: 'searchable' })
    expect(search).toContain('hello searchable world')
    const reacted = await run({
      action: 'react',
      message_id: posted.message.message_id,
      emoji: '🎉',
    })
    expect(reacted).toContain('🎉')

    const announcement = await run({ action: 'announcement.set', content: 'All hands Friday' })
    expect(announcement).toContain('1')
    expect(ctx.rooms.getRoom('actions')?.announcement?.content).toBe('All hands Friday')
    const members = await run({ action: 'members.list' })
    expect(members).toContain('alice')
    expect(members).toContain('Main')

    const connection = ctx.rooms.listConnectionsForOwner('main')[0]!
    expect(connection.display_name).toBe(
      tr('room.connection_label', {
        room: 'Actions',
        kind: 'group',
        role: 'admin',
        dm: tr('room.connection_member_dm_suffix'),
      }),
    )
    expect(
      ctx.rooms
        .listConnectionsForOwner('main')
        .some((item) => item.participant_id.includes('room_dm')),
    ).toBe(false)

    const left = await run({ action: 'room.leave' })
    expect(left).toContain('Actions')
    expect(ctx.rooms.getRoom('actions')?.members.some((member) => member.id === 'main')).toBe(false)
  })

  it('delivers temporary DMs only when the room allows member DMs', async () => {
    const ctx = await fixture()
    ctx.rooms.createRoom({
      id: 'dmroom',
      name: 'DM room',
      members: [
        { id: 'alice', kind: 'user', role: 'owner' },
        { id: 'main', kind: 'main', role: 'admin' },
        { id: 'spr_a', kind: 'sprite', participant_id: 'sprite:spr_a' },
      ],
      allow_member_dm: false,
    })
    const adapter = createMainCommunicateAdapter({
      fallback: { send: async () => 'external', listConnections: () => [] },
      getRegistry: () => null,
      getBubbles: () => null,
      getAttentionControl: () => ctx.control,
      getRooms: () => ctx.rooms,
      getMainDisplayName: () => 'Main',
    })
    const communicate = createCommunicateTools(adapter).find(
      (tool) => tool.definition.name === 'communicate',
    )!
    await expect(
      communicate.execute(
        {
          participant_id: roomParticipantId('dmroom'),
          message: 'secret',
          extra: { action: 'dm', member_id: 'spr_a' },
        },
        {},
      ),
    ).rejects.toThrow(tr('room.dm_disabled', { room: 'DM room' }))

    ctx.rooms.updateRoom('dmroom', { allow_member_dm: true })
    ctx.spriteInbox.getPending()
    const sent = String(
      await communicate.execute(
        {
          participant_id: roomParticipantId('dmroom'),
          message: 'secret ping',
          extra: { action: 'dm', member_id: 'spr_a' },
        },
        {},
      ),
    )
    expect(sent).toContain('spr_a')
    expect(
      ctx.spriteInbox.getPending().some((event) => event.content.includes('secret ping')),
    ).toBe(true)
  })
})
