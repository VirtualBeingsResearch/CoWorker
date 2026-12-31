import { describe, expect, it, vi } from 'vitest'
import { RoomService, type SpaceLifecycleHooks } from '../src/node/rooms.js'
import { MemoryStorage } from '../src/storage/memory.js'
import {
  createImNodeIdentity,
  createPeerEventId,
  publicImIdentity,
  signEnvelope,
  verifyEnvelope,
  type ImNodeIdentity,
  type PeerEnvelope,
  type PeerEventType,
} from '../src/wire/index.js'

const ACTOR = 'default'
const SPACE = 'team'

async function fixture(lifecycle?: SpaceLifecycleHooks) {
  const nodes = new Map<string, { identity: ImNodeIdentity; rooms: RoomService }>()
  const now = Date.now()
  function connect(identity: ImNodeIdentity) {
    const rooms = new RoomService({
      identity,
      now: () => now,
      storage: new MemoryStorage({ now: () => now }),
      lifecycle,
      sendEvent: async (targets: string[], type: PeerEventType, payload: unknown) => {
        const envelope = (await signEnvelope(
          {
            protocol_version: 1,
            from_node_id: identity.node_id,
            event_id: createPeerEventId(),
            timestamp: new Date(now).toISOString(),
            type,
            payload: JSON.parse(JSON.stringify(payload)),
          },
          identity,
        )) as PeerEnvelope
        for (const to of targets) {
          expect(await verifyEnvelope(envelope, publicImIdentity(identity), { nowMs: now })).toBe(
            true,
          )
          await nodes.get(to)!.rooms.receive(envelope)
        }
        return { event_id: envelope.event_id, status: 'sent' }
      },
      resolvePeer: async (nodeId) => {
        const peer = nodes.get(nodeId)
        return peer && publicImIdentity(peer.identity)
      },
    })
    const node = { identity, rooms }
    nodes.set(identity.node_id, node)
    return node
  }
  const host = connect(
    await createImNodeIdentity({
      actors: [ACTOR],
      capabilities: { host: true, relay: false, participant: true },
    }),
  )
  const alice = connect(await createImNodeIdentity({ actors: [ACTOR] }))
  const hostId = host.identity.node_id
  const action = (name: string, params: Record<string, unknown>, room = SPACE) =>
    host.rooms.action(
      { room_id: room, host_node_id: hostId, actor: ACTOR, action: name, params },
      5000,
    )
  const joinAlice = async () => {
    await host.rooms.issueInvite(
      {
        room_id: SPACE,
        host_node_id: hostId,
        actor: ACTOR,
        target_node_id: alice.identity.node_id,
        target_actor: ACTOR,
        history_mode: 'all',
      },
      5000,
    )
    const ticket = alice.rooms
      .peekInvites(ACTOR)
      .find((entry) => entry.ticket.room_id === SPACE)!.ticket
    expect(await alice.rooms.respondInvite(ticket.invite_id, ACTOR, 'accept', 5000)).toMatchObject({
      status: 'joined',
    })
  }
  return { host, alice, hostId, action, joinAlice }
}

describe('Space lifecycle hooks', () => {
  it('tells an embedding what each persisted Space write removed and changed', async () => {
    const changed = vi.fn()
    const tagDeleted = vi.fn()
    const memberRemoved = vi.fn()
    const f = await fixture({
      onSpaceStateChanged: async (...args) => void changed(...args),
      onSpaceTagDeleted: (...args) => void tagDeleted(...args),
      onSpaceMemberRemoved: (...args) => void memberRemoved(...args),
    })

    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    expect(changed.mock.calls).toEqual([[SPACE, 1]])

    await f.action('space.tag.create', { tag_id: 'core', name: 'Core' })
    await f.action('space.tag.create', { tag_id: 'fe', name: 'Frontend' })
    await f.joinAlice()
    expect(tagDeleted).not.toHaveBeenCalled()
    expect(memberRemoved).not.toHaveBeenCalled()

    await f.action('space.tag.delete', { tag_id: 'core' })
    expect(tagDeleted.mock.calls).toEqual([[SPACE, 'core']])

    await f.action('space.members.kick', { member_id: `${ACTOR}@${f.alice.identity.node_id}` })
    expect(memberRemoved.mock.calls).toEqual([[SPACE, `${ACTOR}@${f.alice.identity.node_id}`]])

    // Every write reports the version that is now durable, and never an older one.
    const versions = changed.mock.calls.map(([, version]) => version)
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
    expect(new Set(versions).size).toBe(versions.length)
    expect(f.host.rooms.hostedRoom(SPACE)).toMatchObject({
      kind: 'space',
      room_state_version: versions.at(-1),
      tags: [{ tag_id: 'fe', name: 'Frontend' }],
      members: [{ role: 'owner' }],
    })
  })

  it('reports each removed member when a Space is deleted', async () => {
    const memberRemoved = vi.fn()
    const f = await fixture({ onSpaceMemberRemoved: (...args) => void memberRemoved(...args) })
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.joinAlice()
    memberRemoved.mockClear()

    await f.action('space.delete', {})

    expect(memberRemoved.mock.calls.map(([space, member_id]) => [space, member_id]).sort()).toEqual(
      [
        [SPACE, `${ACTOR}@${f.alice.identity.node_id}`],
        [SPACE, `${ACTOR}@${f.hostId}`],
      ].sort(),
    )
    expect(f.host.rooms.hostedRoom(SPACE)).toMatchObject({ deleted: true, members: [] })
  })

  it('keeps the Space write durable when a hook throws, and still runs the other hooks', async () => {
    const changed = vi.fn()
    const tagDeleted = vi.fn(() => {
      throw new Error('embedding is down')
    })
    const f = await fixture({
      onSpaceStateChanged: changed,
      onSpaceTagDeleted: tagDeleted,
      onSpaceMemberRemoved: () => {
        throw new Error('embedding is down')
      },
    })
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.action('space.tag.create', { tag_id: 'core', name: 'Core' })
    await f.joinAlice()
    changed.mockClear()

    await expect(f.action('space.tag.delete', { tag_id: 'core' })).resolves.toBeDefined()
    await expect(
      f.action('space.members.kick', { member_id: `${ACTOR}@${f.alice.identity.node_id}` }),
    ).resolves.toBeDefined()

    expect(tagDeleted).toHaveBeenCalledWith(SPACE, 'core')
    expect(changed).toHaveBeenCalledTimes(2)
    expect(f.host.rooms.hostedRoom(SPACE)).toMatchObject({
      tags: [],
      members: [{ role: 'owner' }],
    })
  })

  it('hands out a detached copy that cannot change the hosted Space', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })

    const copy = f.host.rooms.hostedRoom(SPACE)!
    copy.name = 'renamed'
    copy.tags.push({ tag_id: 'smuggled', name: 'Smuggled' })
    copy.members[0]!.role = 'member'

    expect(f.host.rooms.hostedRoom(SPACE)).toMatchObject({
      name: 'Team',
      tags: [],
      members: [{ role: 'owner' }],
    })
    expect(f.host.rooms.hostedRoom('missing')).toBeUndefined()
  })

  it('stays silent for plain rooms and for Spaces when no hooks are configured', async () => {
    const changed = vi.fn()
    const f = await fixture({ onSpaceStateChanged: changed })
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    expect(changed).toHaveBeenCalledTimes(1)

    await f.host.rooms.create({ kind: 'group', room_id: 'plain', name: 'Plain', actor: ACTOR })
    await f.action('members.kick', {}, 'plain').catch(() => undefined)

    expect(changed).toHaveBeenCalledTimes(1)

    const bare = await fixture()
    await bare.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await bare.action('space.tag.create', { tag_id: 'core', name: 'Core' })
    await bare.action('space.tag.delete', { tag_id: 'core' })
    expect(bare.host.rooms.hostedRoom(SPACE)).toMatchObject({ tags: [] })
  })
})
