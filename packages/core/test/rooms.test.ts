import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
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
  const control = new AttentionControl({
    mailbox,
    router,
    scheduler,
    dumpDir: path.join(dataDir, 'outbox'),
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
  const rooms = new RoomManager({
    dataDir,
    mailbox,
    router,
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
  cleanups.push(() => {
    router.shutdown()
    scheduler.close()
    mailbox.close()
    mainShortTerm.close()
    spriteShortTerm.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return {
    dataDir,
    mailbox,
    router,
    scheduler,
    control,
    rooms,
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
})
