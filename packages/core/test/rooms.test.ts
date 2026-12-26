import { describe, expect, it } from 'vitest'
import { RoomService } from '../../im-proto/src/node/rooms.js'
import { addMember, type RoomRecord } from '../../im-proto/src/node/roomState.js'
import { MemoryStorage } from '../../im-proto/src/storage/memory.js'
import {
  createImNodeIdentity,
  validateImNodeIdentityPublic,
} from '../../im-proto/src/wire/index.js'

async function fixture() {
  const identity = await createImNodeIdentity({
    capabilities: { participant: true, relay: true, host: true },
    actors: ['alice', 'bob'],
  })
  const storage = new MemoryStorage()
  const sent: Array<{ targets: string[]; type: string; payload: unknown }> = []
  const service = new RoomService({
    identity,
    storage,
    actors: () => ['alice', 'bob'],
    now: () => Date.parse('2026-01-02T10:00:00.000Z'),
    sendEvent: async (targets, type, payload) => {
      sent.push({ targets, type, payload })
      return { event_id: 'event', status: 'accepted' }
    },
  })
  await service.hydrate()
  return { identity, storage, service, sent }
}

describe('RoomService actor scoped room governance', () => {
  it('limits views to local actor membership and enforces history floors', async () => {
    const { identity, storage, service } = await fixture()
    const room = await service.create({
      room_id: 'history-room',
      kind: 'group',
      name: 'History',
      actor: 'alice',
    })
    const posted = await service.post({
      room_id: room.room_id,
      host_node_id: identity.node_id,
      speaker_actor: 'alice',
      speaker_name: 'Alice',
      content: 'before join',
      mentions: [],
      attachments: [],
    })
    expect(posted.status).toBe('accepted')
    expect(service.peek(room.room_id, identity.node_id, 'bob')).toBeUndefined()

    const persisted = await storage.get<RoomRecord>('rooms:v1:host:history-room')
    expect(persisted).toBeDefined()
    addMember(persisted!, identity.node_id, 'bob', 2)
    await storage.set('rooms:v1:host:history-room', persisted)
    const hydrated = new RoomService({
      identity,
      storage,
      actors: () => ['alice', 'bob'],
      sendEvent: async () => ({ event_id: 'event', status: 'accepted' }),
    })
    await hydrated.hydrate()
    const bob = hydrated.peek(room.room_id, identity.node_id, 'bob')
    expect(bob?.history_visible_from_seq).toBe(2)
    expect(bob?.messages).toEqual([])
  })

  it('applies host governance, announcements, edits, and action discovery', async () => {
    const { identity, service } = await fixture()
    const room = await service.create({
      room_id: 'governance-room',
      kind: 'group',
      name: 'Governance',
      actor: 'alice',
    })
    const announced = await service.action({
      room_id: room.room_id,
      host_node_id: identity.node_id,
      actor: 'alice',
      action: 'announcement.set',
      params: { content: 'Welcome' },
    })
    expect(announced.status).toBe('accepted')
    const posted = await service.post({
      room_id: room.room_id,
      host_node_id: identity.node_id,
      speaker_actor: 'alice',
      speaker_name: 'Alice',
      content: 'original',
      mentions: [],
      attachments: [],
      extra: { auto_generated: false },
    })
    expect(posted.status).toBe('accepted')
    const view = service.peek(room.room_id, identity.node_id, 'alice')!
    const message = view.messages[0]!
    const edited = await service.action({
      room_id: room.room_id,
      host_node_id: identity.node_id,
      actor: 'alice',
      action: 'edit_message',
      params: { message_id: message.message_id, content: 'updated' },
    })
    expect(edited.status).toBe('accepted')
    const updated = service.peek(room.room_id, identity.node_id, 'alice')!
    expect(updated.announcement?.content).toBe('Welcome')
    expect(updated.messages[0]?.content).toBe('updated')
    expect(updated.messages[0]?.speaker_actor).toBe('alice')
    expect(updated.messages[0]?.extra?.['auto_generated']).toBe(true)
    expect(updated.messages[0]?.mentions).toEqual([])
    expect(updated.messages[0]?.thread_root_id).toBeUndefined()
    expect(updated.host_node_id).toBe(identity.node_id)
    expect(updated.room_id).toBe('governance-room')
  })

  it('issues signed invitations through the authoritative host for local and remote inviters', async () => {
    const hostIdentity = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['alice'],
    })
    const inviterIdentity = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['bob'],
    })
    const inviteeIdentity = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['carol'],
    })
    const identities = new Map(
      [hostIdentity, inviterIdentity, inviteeIdentity].map((identity) => [
        identity.node_id,
        identity,
      ]),
    )
    const nodes = new Map<string, RoomService>()
    const published: Array<{
      node_id: string
      type: string
      details?: Readonly<Record<string, unknown>>
    }> = []
    const makeNode = async (identity: typeof hostIdentity, actors: string[]) => {
      const service = new RoomService({
        identity,
        storage: new MemoryStorage(),
        actors: () => actors,
        events: {
          publish: (event) => {
            published.push(event)
          },
        },
        canAutoJoin: async (inviter, actor) =>
          identity.node_id === inviteeIdentity.node_id &&
          inviter === inviterIdentity.node_id &&
          actor === 'carol',
        resolvePeer: async (id) => {
          const peer = identities.get(id)
          return peer ? validateImNodeIdentityPublic(peer) : undefined
        },
        sendEvent: async (targets, type, payload) => {
          for (const target of targets)
            await nodes
              .get(target)
              ?.receive({ type, from_node_id: identity.node_id, payload } as never)
          return { event_id: 'event', status: 'accepted' }
        },
      })
      await service.hydrate()
      nodes.set(identity.node_id, service)
      return service
    }
    const host = await makeNode(hostIdentity, ['alice'])
    const inviter = await makeNode(inviterIdentity, ['bob'])
    const invitee = await makeNode(inviteeIdentity, ['carol'])
    const room = await host.create({
      room_id: 'invite-room',
      kind: 'group',
      name: 'Invites',
      actor: 'alice',
    })
    const first = await host.issueInvite({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      actor: 'alice',
      target_node_id: inviterIdentity.node_id,
      target_actor: 'bob',
    })
    expect(first.status).toBe('accepted')
    expect((first.ticket as { host: { node_id: string } }).host.node_id).toBe(hostIdentity.node_id)
    expect(inviter.peekInvites('bob')).toHaveLength(1)
    await inviter.respondInvite(String(first.invite_id), 'bob', 'accept')
    const remote = await inviter.issueInvite({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      actor: 'bob',
      target_node_id: inviteeIdentity.node_id,
      target_actor: 'carol',
      mode: 'direct',
      history_mode: 'recent_20',
    })
    expect(remote.status).toBe('accepted')
    expect(remote.autoJoined).toBe(true)
    expect((remote.ticket as { host: { node_id: string } }).host.node_id).toBe(hostIdentity.node_id)
    expect(invitee.peekInvites('carol')).toHaveLength(0)
    expect(invitee.peek(room.room_id, hostIdentity.node_id, 'carol')).toBeDefined()
    expect(
      published
        .filter(
          (event) =>
            event.node_id === inviteeIdentity.node_id && event.type === 'room.invite.result',
        )
        .at(-1)?.details,
    ).toMatchObject({ status: 'joined', autoJoined: true })
    expect(
      host.peek(room.room_id, hostIdentity.node_id, 'alice')?.members.map((member) => member.actor),
    ).toContain('carol')
  })

  it('emits room.message for each local recipient actor when a remote member posts to a hosted room', async () => {
    const hostIdentity = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['main', 'sprite:spr_a'],
    })
    const remoteIdentity = await createImNodeIdentity({
      capabilities: { participant: true, relay: false, host: true },
      actors: ['default'],
    })
    const identities = new Map([
      [hostIdentity.node_id, hostIdentity],
      [remoteIdentity.node_id, remoteIdentity],
    ])
    const nodes = new Map<string, RoomService>()
    const hostEvents: Array<{ type: string; room_id?: string; details?: Record<string, unknown> }> =
      []
    const hostStorage = new MemoryStorage()
    const makeNode = async (
      identity: typeof hostIdentity,
      actors: string[],
      storage: MemoryStorage,
      record?: typeof hostEvents,
    ) => {
      const service = new RoomService({
        identity,
        storage,
        actors: () => actors,
        events: {
          publish: (event) => {
            record?.push(event)
          },
        },
        resolvePeer: async (id) => {
          const peer = identities.get(id)
          return peer ? validateImNodeIdentityPublic(peer) : undefined
        },
        sendEvent: async (targets, type, payload) => {
          for (const target of targets)
            await nodes
              .get(target)
              ?.receive({ type, from_node_id: identity.node_id, payload } as never)
          return { event_id: 'event', status: 'accepted' }
        },
      })
      await service.hydrate()
      nodes.set(identity.node_id, service)
      return service
    }

    let host = await makeNode(hostIdentity, ['main', 'sprite:spr_a'], hostStorage, hostEvents)
    const remote = await makeNode(remoteIdentity, ['default'], new MemoryStorage())
    const room = await host.create({
      room_id: 'hosted-group',
      kind: 'group',
      name: 'Hosted Group',
      actor: 'main',
    })
    const persisted = await hostStorage.get<RoomRecord>('rooms:v1:host:hosted-group')
    expect(persisted).toBeDefined()
    addMember(persisted!, hostIdentity.node_id, 'sprite:spr_a', 1)
    await hostStorage.set('rooms:v1:host:hosted-group', persisted)
    host = await makeNode(hostIdentity, ['main', 'sprite:spr_a'], hostStorage, hostEvents)
    const remoteInvite = await host.issueInvite({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      actor: 'main',
      target_node_id: remoteIdentity.node_id,
      target_actor: 'default',
    })
    await remote.respondInvite(String(remoteInvite.invite_id), 'default', 'accept')

    hostEvents.length = 0
    const posted = await remote.post({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      speaker_actor: 'default',
      speaker_name: 'Human',
      client_msg_id: 'remote-post-1',
      content: 'hello hosted room',
      mentions: [`main@${hostIdentity.node_id}`],
      attachments: [],
    })
    expect(posted.status).toBe('accepted')

    const messageEvents = hostEvents.filter((event) => event.type === 'room.message')
    expect(messageEvents.map((event) => event.details?.['actor'])).toEqual(['main', 'sprite:spr_a'])
    for (const event of messageEvents) {
      expect(event.details?.['host_node_id']).toBe(hostIdentity.node_id)
    }

    // Retrying the same client_msg_id is a duplicate and must not re-emit room.message.
    hostEvents.length = 0
    const retry = await remote.post({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      speaker_actor: 'default',
      speaker_name: 'Human',
      client_msg_id: 'remote-post-1',
      content: 'hello hosted room',
      mentions: [`main@${hostIdentity.node_id}`],
      attachments: [],
    })
    expect(retry.status).toBe('duplicate')
    expect(hostEvents.filter((event) => event.type === 'room.message')).toEqual([])
  })

  it('broadcasts edit/recall room events to remote members and emits missed messages/events on sync', async () => {
    const hostIdentity = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['main'],
    })
    const remoteIdentity = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['default'],
    })
    const identities = new Map([
      [hostIdentity.node_id, hostIdentity],
      [remoteIdentity.node_id, remoteIdentity],
    ])
    const nodes = new Map<string, RoomService>()
    const remoteEvents: Array<{
      type: string
      room_id?: string
      details?: Record<string, unknown>
    }> = []
    let dropLiveToRemote = false

    const makeNode = async (
      identity: typeof hostIdentity,
      actors: string[],
      record?: typeof remoteEvents,
    ) => {
      const service = new RoomService({
        identity,
        storage: new MemoryStorage(),
        actors: () => actors,
        events: {
          publish: (event) => {
            record?.push(event)
          },
        },
        resolvePeer: async (id) => {
          const peer = identities.get(id)
          return peer ? validateImNodeIdentityPublic(peer) : undefined
        },
        sendEvent: async (targets, type, payload) => {
          for (const target of targets) {
            if (
              dropLiveToRemote &&
              target === remoteIdentity.node_id &&
              (type === 'peer.room.message' || type === 'peer.room.event')
            ) {
              continue
            }
            await nodes
              .get(target)
              ?.receive({ type, from_node_id: identity.node_id, payload } as never)
          }
          return { event_id: 'event', status: 'accepted' }
        },
      })
      await service.hydrate()
      nodes.set(identity.node_id, service)
      return service
    }

    const host = await makeNode(hostIdentity, ['main'])
    const remote = await makeNode(remoteIdentity, ['default'], remoteEvents)
    const room = await host.create({
      room_id: 'sync-edit-recall',
      kind: 'group',
      name: 'Sync & Edit Room',
      actor: 'main',
    })
    const invite = await host.issueInvite({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      actor: 'main',
      target_node_id: remoteIdentity.node_id,
      target_actor: 'default',
    })
    await remote.respondInvite(String(invite.invite_id), 'default', 'accept')

    // 1. Live post, edit, and recall propagate content and emit room.event on remote.
    const first = await host.post({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      speaker_actor: 'main',
      speaker_name: 'Main',
      content: 'initial text',
      mentions: [],
      attachments: [],
    })
    expect(first.status).toBe('accepted')
    remoteEvents.length = 0

    const edited = await host.action({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      actor: 'main',
      action: 'edit_message',
      params: { message_id: first.message_id, content: 'updated live text' },
    })
    expect(edited.status).toBe('accepted')
    expect(remote.peek(room.room_id, hostIdentity.node_id, 'default')?.messages[0]?.content).toBe(
      'updated live text',
    )
    expect(
      remoteEvents.some(
        (ev) =>
          ev.type === 'room.event' &&
          (ev.details?.['event'] as Record<string, unknown> | undefined)?.['event_type'] === 'edit',
      ),
    ).toBe(true)

    remoteEvents.length = 0
    const recalled = await host.action({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      actor: 'main',
      action: 'recall_message',
      params: { message_id: first.message_id },
    })
    expect(recalled.status).toBe('accepted')
    expect(
      remote.peek(room.room_id, hostIdentity.node_id, 'default')?.messages[0]?.recalled_at,
    ).toBeTruthy()
    expect(
      remoteEvents.some(
        (ev) =>
          ev.type === 'room.event' &&
          (ev.details?.['event'] as Record<string, unknown> | undefined)?.['event_type'] ===
            'recall',
      ),
    ).toBe(true)

    // 2. While remote misses live pushes, sync() delivers new messages and edits via events.
    const second = await host.post({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      speaker_actor: 'main',
      speaker_name: 'Main',
      content: 'before offline edit',
      mentions: [],
      attachments: [],
    })
    expect(second.status).toBe('accepted')

    dropLiveToRemote = true
    remoteEvents.length = 0
    const third = await host.post({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      speaker_actor: 'main',
      speaker_name: 'Main',
      content: 'missed while offline',
      mentions: [`default@${remoteIdentity.node_id}`],
      attachments: [],
    })
    expect(third.status).toBe('accepted')
    await host.action({
      room_id: room.room_id,
      host_node_id: hostIdentity.node_id,
      actor: 'main',
      action: 'edit_message',
      params: { message_id: second.message_id, content: 'edited while remote offline' },
    })
    expect(remoteEvents).toEqual([])

    dropLiveToRemote = false
    const synced = await remote.sync(room.room_id, hostIdentity.node_id, 'default')
    expect(synced.status).toBe('accepted')
    const remoteView = remote.peek(room.room_id, hostIdentity.node_id, 'default')!
    expect(remoteView.messages.find((m) => m.message_id === second.message_id)?.content).toBe(
      'edited while remote offline',
    )
    expect(remoteView.messages.find((m) => m.message_id === third.message_id)?.content).toBe(
      'missed while offline',
    )
    expect(
      remoteEvents.some(
        (ev) =>
          ev.type === 'room.message' &&
          (ev.details?.['message'] as { message_id?: string } | undefined)?.message_id ===
            third.message_id,
      ),
    ).toBe(true)
    expect(
      remoteEvents.some(
        (ev) =>
          ev.type === 'room.event' &&
          (ev.details?.['event'] as Record<string, unknown> | undefined)?.['message_id'] ===
            second.message_id &&
          (ev.details?.['event'] as Record<string, unknown> | undefined)?.['event_type'] === 'edit',
      ),
    ).toBe(true)
  })

  it('generates compact 8-char base36 room IDs by default while remaining compatible with explicit UUID room IDs', async () => {
    const identity = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['main'],
    })
    const service = new RoomService({
      identity,
      storage: new MemoryStorage(),
      actors: () => ['main'],
      sendEvent: async (_targets, type, payload) => {
        await service.receive({ type, from_node_id: identity.node_id, payload } as never)
        return { event_id: 'local', status: 'accepted' }
      },
    })
    const group = await service.create({ kind: 'group', name: 'Short ID Room', actor: 'main' })
    expect(group.room_id).toMatch(/^[0-9a-z]{8}$/)

    const space = await service.create({ kind: 'space', name: 'Short ID Space', actor: 'main' })
    expect(space.room_id).toMatch(/^[0-9a-z]{8}$/)

    const childRes = await service.action({
      room_id: space.room_id,
      host_node_id: identity.node_id,
      actor: 'main',
      action: 'space.room.create',
      params: { kind: 'group', name: 'Short Child' },
    })
    expect(childRes.status).toBe('accepted')
    const childId = (childRes.result as { child?: { room_id?: string } } | undefined)?.child
      ?.room_id
    expect(childId).toMatch(/^[0-9a-z]{8}$/)

    // Legacy 36-char UUID room IDs remain fully supported.
    const legacyUuid = '0190f5a4-10a7-480f-ba10-59cd9d313c9f'
    const legacy = await service.create({
      room_id: legacyUuid,
      kind: 'group',
      name: 'Legacy UUID Room',
      actor: 'main',
    })
    expect(legacy.room_id).toBe(legacyUuid)
  })
})
