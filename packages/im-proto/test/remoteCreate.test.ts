import { describe, expect, it } from 'vitest'
import { createImNodeIdentity, type PeerEnvelope } from '../src/wire/index.js'
import { RoomService, type RoomServiceOptions } from '../src/node/rooms.js'
import { MemoryStorage } from '../src/storage/memory.js'
import type { ImNodeIdentity, ImNodeIdentityPublic } from '../src/wire/index.js'

type Identity = ImNodeIdentity & { actors: string[] }

function publicOf(identity: ImNodeIdentity): ImNodeIdentityPublic {
  const { private_key: _private, enc_private_key: _enc, ...publicIdentity } = identity
  return publicIdentity
}

function makeService(identity: Identity, now: number): RoomService {
  return new RoomService({
    identity,
    storage: new MemoryStorage({ now: () => now }),
    sendEvent: async () => ({ event_id: 'evt', status: 'sent' }),
    now: () => now,
  } as RoomServiceOptions)
}

/** Point `from`'s outbound frames at the peer each target id resolves to. */
function route(from: RoomService, resolve: (target: string) => RoomService | undefined): void {
  const fromNode = (): string => (from as unknown as { node: string }).node
  ;(from as unknown as { options: RoomServiceOptions }).options.sendEvent = async (
    targets,
    type,
    payload,
  ) => {
    for (const target of targets) {
      const to = resolve(target)
      if (to) await to.receive({ type, from_node_id: fromNode(), payload } as PeerEnvelope)
    }
    return { event_id: 'evt', status: 'sent' }
  }
}

describe('remote room.create (Owner ≠ Host)', () => {
  it('lets a paired requester own a room hosted on the peer, and rejects unknown requesters', async () => {
    const now = 1_000
    const identities = {
      human: (await createImNodeIdentity({ actors: ['default'] })) as Identity,
      coworker: (await createImNodeIdentity({
        actors: ['main'],
        capabilities: { participant: true, relay: true, host: true },
      })) as Identity,
      stranger: (await createImNodeIdentity({ actors: ['default'] })) as Identity,
    }
    const human = makeService(identities.human, now)
    const coworker = makeService(identities.coworker, now)
    const stranger = makeService(identities.stranger, now)
    ;(coworker as unknown as { options: RoomServiceOptions }).options.resolvePeer = async (id) =>
      id === identities.human.node_id ? publicOf(identities.human) : undefined
    const byNode = (service: RoomService): string => (service as unknown as { node: string }).node
    route(human, (target) => (target === byNode(coworker) ? coworker : undefined))
    route(coworker, (target) =>
      target === byNode(human) ? human : target === byNode(stranger) ? stranger : undefined,
    )
    route(stranger, (target) => (target === byNode(coworker) ? coworker : undefined))

    const result = (await human.createOnRemote(
      {
        kind: 'group',
        name: '架构群',
        actor: 'default',
        host_node_id: identities.coworker.node_id,
      },
      5000,
    )) as Record<string, unknown>
    const ackResult = result['result'] as Record<string, unknown>
    expect(result['status']).toBe('accepted')
    expect(ackResult['host_node_id']).toBe(identities.coworker.node_id)
    expect(ackResult['room_snapshot']).toBeTruthy()

    const view = human.peek(result['room_id'] as string, identities.coworker.node_id, 'default')
    expect(view).toMatchObject({
      name: '架构群',
      kind: 'group',
      host_node_id: identities.coworker.node_id,
      owner_member_id: `default@${identities.human.node_id}`,
    })
    expect(view?.members[0]).toMatchObject({ role: 'owner', node_id: identities.human.node_id })
    expect(view?.messages).toEqual([])

    // The hosted room works end to end: the post reaches the peer host, gets
    // an authoritative seq, and broadcasts back into the owner's local view.
    const posted = await human.post(
      {
        room_id: view!.room_id,
        host_node_id: identities.coworker.node_id,
        speaker_actor: 'default',
        speaker_name: 'Owner',
        content: 'hello from the owner',
        client_msg_id: 'client-1',
      },
      5000,
    )
    expect(posted.status).toBe('accepted')
    expect(posted.seq).toBe(1)
    expect(
      human.peek(view!.room_id, identities.coworker.node_id, 'default')?.messages,
    ).toHaveLength(1)

    // An unknown (unresolvable) requester is refused without creating anything.
    const rejected = (await stranger.createOnRemote(
      {
        kind: 'group',
        name: 'nope',
        actor: 'default',
        host_node_id: identities.coworker.node_id,
      },
      5000,
    )) as Record<string, unknown>
    expect(rejected['status']).toBe('rejected')
    expect(rejected['error_code']).toBe('not_room_member')
  })
})
