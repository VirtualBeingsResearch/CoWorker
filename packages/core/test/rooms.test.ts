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
})
