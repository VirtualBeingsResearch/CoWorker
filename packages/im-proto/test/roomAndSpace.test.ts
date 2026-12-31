import { generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ImNode,
  type ImNodeOptions,
  type InviteAuthenticator,
  type InviteTicketDraft,
  type NodeRequest,
  type NodeResponse,
  type PeerRelayFrame,
  type SignedInviteTicket,
} from '../src/node/index.js'
import { MemoryStorage } from '../src/storage/memory.js'

const participant = { participant: true, relay: false, host: false }
const hostCapabilities = { participant: true, relay: true, host: true }
const inviteKeys = generateKeyPairSync('ed25519')

function inviteBytes(ticket: InviteTicketDraft): Buffer {
  return Buffer.from(
    JSON.stringify({
      invite_id: ticket.invite_id,
      issuer_node_id: ticket.issuer_node_id,
      invitee_node_id: ticket.invitee_node_id,
      room_id: ticket.room_id,
      room_name: ticket.room_name,
      room_kind: ticket.room_kind,
      issued_at: ticket.issued_at,
      expires_at: ticket.expires_at,
    }),
  )
}

const inviteAuthenticator: InviteAuthenticator = {
  sign: async (ticket) => ({
    ...ticket,
    signature: cryptoSign(null, inviteBytes(ticket), inviteKeys.privateKey).toString('base64url'),
  }),
  verify: async (ticket, expected, now) => {
    if (!ticket || typeof ticket !== 'object') return false
    const signed = ticket as SignedInviteTicket & Partial<InviteTicketDraft>
    if (
      typeof signed['signature'] !== 'string' ||
      signed['invite_id'] !== expected.invite_id ||
      signed['issuer_node_id'] !== expected.issuer_node_id ||
      signed['invitee_node_id'] !== expected.invitee_node_id ||
      signed['room_id'] !== expected.room_id ||
      signed['expires_at'] !== expected.expires_at ||
      typeof signed['issued_at'] !== 'number' ||
      signed['issued_at'] > now ||
      typeof signed['room_name'] !== 'string' ||
      !['group', 'channel', 'voice', 'space'].includes(signed['room_kind'] ?? '') ||
      signed['expires_at'] <= now
    )
      return false
    const draft: InviteTicketDraft = {
      invite_id: signed['invite_id'],
      issuer_node_id: signed['issuer_node_id'],
      invitee_node_id: signed['invitee_node_id'],
      room_id: signed['room_id'],
      room_name: signed['room_name'],
      room_kind: signed['room_kind'] as InviteTicketDraft['room_kind'],
      issued_at: signed['issued_at'],
      expires_at: signed['expires_at'],
    }
    return cryptoVerify(
      null,
      inviteBytes(draft),
      inviteKeys.publicKey,
      Buffer.from(signed['signature'], 'base64url'),
    )
  },
}

function createNode(
  nodeId: string,
  capabilities: typeof participant | typeof hostCapabilities,
  options: Partial<ImNodeOptions> = {},
): ImNode {
  return new ImNode({
    identity: {
      node_id: nodeId,
      public_key: `signing-key-${nodeId}`,
      enc_public_key: `encryption-key-${nodeId}`,
      enc_key_epoch: 1,
      enc_key_binding: `binding-${nodeId}`,
      capabilities,
    },
    storage: options.storage ?? new MemoryStorage({ now: options.now }),
    transport: { sendFrame: async () => undefined },
    policy: { authorize: () => true },
    ...options,
  })
}

function connectedTransport(
  nodeId: string,
  getPeer: () => ImNode | undefined,
  frames: PeerRelayFrame[] = [],
) {
  return {
    sendFrame: async (frame: PeerRelayFrame) => void frames.push(frame),
    request: async (_target: string, request: NodeRequest): Promise<NodeResponse> => {
      const peer = getPeer()
      return peer ? peer.handleRequest(nodeId, request) : { accepted: false, reason: 'offline' }
    },
  }
}

const encrypted = (nodeIds: string[]) => ({
  cipher: 'x25519-hkdf-sha256-aes-256-gcm',
  ephemeral_pub: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  nonce: 'AAAAAAAAAAAAAAAA',
  ciphertext: 'AAAAAAAAAAAAAAAAAAAAAA',
  recipients: nodeIds.map((node_id, index) => ({
    node_id,
    enc_key_epoch: index + 1,
    wrap_nonce: 'AAAAAAAAAAAAAAAA',
    wrapped_dek: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })),
})

describe('rooms, spaces, membership, invitations, and messages', () => {
  it('creates each room type and enforces host authorization and governance updates', async () => {
    const host = createNode('im_host00000001', hostCapabilities)
    for (const type of ['group', 'channel', 'voice', 'space'] as const) {
      const room = await host.createRoom({
        name: `${type} room`,
        type,
        tags: [' Team ', 'team', type],
      })
      expect(room.type).toBe(type)
      expect(room.tags).toEqual([...new Set([type, 'team'])].sort())
      expect(room.members).toContainEqual(
        expect.objectContaining({ node_id: 'im_host00000001', status: 'active', role: 'owner' }),
      )
      if (type === 'channel')
        expect(room).toMatchObject({ admins_only: false, comments_enabled: true })
    }
    const space = (await host.listRooms()).find((room) => room.type === 'space')!
    const withGovernance = await host.setRoomGovernance(space.room_id, 'majority')
    const tagged = await host.addRoomTags(space.room_id, ['releases', 'Team'])
    expect(withGovernance.governance).toBe('majority')
    expect(tagged.tags).toEqual(['releases', 'space', 'team'])
    expect(tagged.version).toBe(space.version + 2)

    const noHost = createNode('im_participant1', participant)
    await expect(noHost.createRoom({ name: 'forbidden', type: 'group' })).rejects.toThrow(
      'requires host capability',
    )
  })

  it('performs a pending join, host ACK, synchronization, and retry after transport failure', async () => {
    let now = 1_000
    const peers: { participantNode?: ImNode } = {}
    let failJoin = true
    const hostTransport = connectedTransport('im_host00000001', () => peers.participantNode)
    const host = createNode('im_host00000001', hostCapabilities, {
      now: () => now,
      transport: {
        ...hostTransport,
        request: async (target: string, request: NodeRequest): Promise<NodeResponse> => {
          const peer = target === 'im_participant1' ? peers.participantNode : undefined
          return peer ? peer.handleRequest('im_host00000001', request) : { accepted: false }
        },
      },
    })
    const participantTransport = {
      sendFrame: async (_frame: PeerRelayFrame) => undefined,
      request: async (target: string, request: NodeRequest): Promise<NodeResponse> => {
        if (target !== 'im_host00000001') return { accepted: false }
        if (request.type === 'room.join' && failJoin) throw new Error('host unavailable')
        return host!.handleRequest('im_participant1', request)
      },
    }
    const participantNode = createNode('im_participant1', participant, {
      now: () => now,
      retryBaseMs: 10,
      transport: participantTransport,
    })
    peers.participantNode = participantNode
    const room = await host.createRoom({
      name: 'planning',
      type: 'space',
      members: ['im_participant1'],
      tags: ['planning'],
    })

    const first = await participantNode.joinRoom(room.room_id, 'im_host00000001')
    expect(first.status).toBe('pending')
    expect((await participantNode.getMembership(room.room_id))?.status).toBe('pending')
    now += 10
    failJoin = false
    await expect(participantNode.retryPendingJoins()).resolves.toEqual({
      attempted: 1,
      joined: 1,
      expired: 0,
    })
    expect(await participantNode.getPendingJoin(room.room_id)).toBeUndefined()
    expect(await participantNode.getMembership(room.room_id)).toMatchObject({
      status: 'active',
      host_node_id: 'im_host00000001',
    })
    expect((await host.getRoom(room.room_id))?.members).toContainEqual(
      expect.objectContaining({ node_id: 'im_participant1', status: 'active' }),
    )
    await expect(participantNode.syncRooms('im_host00000001')).resolves.toContainEqual(
      expect.objectContaining({ room_id: room.room_id }),
    )
  })

  it('delivers a signed invite, rejects tampering, and allows the intended node to join', async () => {
    const peers: { invitee?: ImNode } = {}
    let sentInvite: NodeRequest | undefined
    const host = createNode('im_host00000001', hostCapabilities, {
      inviteAuthenticator,
      transport: {
        sendFrame: async () => undefined,
        request: async (_target, request) => {
          sentInvite = request
          return peers.invitee!.handleRequest('im_host00000001', request)
        },
      },
    })
    const invitee = createNode('im_invitee00001', participant, {
      inviteAuthenticator,
      transport: {
        sendFrame: async () => undefined,
        request: async (_target, request) => host.handleRequest('im_invitee00001', request),
      },
    })
    peers.invitee = invitee
    const room = await host.createRoom({ name: 'private voice room', type: 'voice' })
    const invitation = await host.inviteToRoom({
      room_id: room.room_id,
      invitee_node_id: 'im_invitee00001',
    })
    expect(invitation.delivered).toBe(true)
    expect(sentInvite?.type).toBe('room.invite')
    if (!sentInvite || sentInvite.type !== 'room.invite')
      throw new Error('expected signed invitation RPC')
    const tampered = {
      ...sentInvite,
      signed_ticket: { ...sentInvite.signed_ticket, signature: 'invalid' },
    }
    await expect(invitee.handleRequest('im_host00000001', tampered)).resolves.toMatchObject({
      accepted: false,
    })
    await expect(invitee.joinRoom(room.room_id, 'im_host00000001')).resolves.toMatchObject({
      status: 'joined',
    })
  })

  it('expires pending joins without sending further retries', async () => {
    let now = 1_000
    const participantNode = createNode('im_participant1', participant, {
      now: () => now,
      pendingJoinTtlMs: 50,
      transport: {
        sendFrame: async () => undefined,
        request: async () => ({ accepted: false, reason: 'host unavailable' }),
      },
    })
    const roomId = 'pending-room'
    await expect(participantNode.joinRoom(roomId, 'im_host00000001')).resolves.toMatchObject({
      status: 'pending',
    })
    now += 51
    await expect(participantNode.retryPendingJoins()).resolves.toEqual({
      attempted: 0,
      joined: 0,
      expired: 1,
    })
    expect(await participantNode.getPendingJoin(roomId)).toBeUndefined()
    expect(await participantNode.getMembership(roomId)).toMatchObject({ status: 'expired' })
  })

  it('routes direct, room, member-DM, and attachment sends as encrypted envelopes', async () => {
    const frames: PeerRelayFrame[] = []
    const peers: { host?: ImNode } = {}
    const makeParticipant = (nodeId: string) =>
      createNode(nodeId, participant, {
        transport: {
          sendFrame: async (frame) => void frames.push(frame),
          request: async (_target, request) => peers.host!.handleRequest(nodeId, request),
        },
      })
    const host = createNode('im_host00000001', hostCapabilities)
    peers.host = host
    const member = makeParticipant('im_member000001')
    const other = makeParticipant('im_other0000001')
    const room = await host.createRoom({
      name: 'shared',
      type: 'group',
      members: ['im_member000001', 'im_other0000001'],
      allow_member_dm: true,
    })
    await member.joinRoom(room.room_id, 'im_host00000001')
    await other.joinRoom(room.room_id, 'im_host00000001')
    await member.syncRooms('im_host00000001')

    const sentRoom = await member.sendRoomMessage(
      room.room_id,
      encrypted(['im_host00000001', 'im_other0000001']),
    )
    expect(sentRoom.status).toBe('sent')
    expect(sentRoom.frame.target_node_ids).toEqual(['im_host00000001', 'im_other0000001'])
    expect(sentRoom.frame.encrypted).toEqual(encrypted(['im_host00000001', 'im_other0000001']))
    const sentDm = await member.sendDirectMessage({
      target_node_id: 'im_friend000001',
      encrypted: encrypted(['im_friend000001']),
    })
    expect(sentDm.frame.target_node_ids).toEqual(['im_friend000001'])
    const memberDm = await member.sendDirectMessage({
      room_id: room.room_id,
      target_node_id: 'im_other0000001',
      encrypted: encrypted(['im_other0000001']),
    })
    expect(memberDm.frame.target_node_ids).toEqual(['im_other0000001'])
    const sentAttachment = await member.sendAttachment({
      room_id: room.room_id,
      attachment_id: 'file-1',
      encrypted: encrypted(['im_host00000001', 'im_other0000001']),
    })
    expect(sentAttachment.frame.priority).toBe('blob')
    expect((await member.getRoom(room.room_id))?.attachment_ids).toContain('file-1')
    const disabledDmRoom = await host.createRoom({
      name: 'No DMs',
      type: 'group',
      members: ['im_member000001'],
    })
    await member.joinRoom(disabledDmRoom.room_id, 'im_host00000001')
    await expect(
      member.sendDirectMessage({
        room_id: disabledDmRoom.room_id,
        target_node_id: 'im_host00000001',
        encrypted: encrypted(['im_host00000001']),
      }),
    ).rejects.toThrow('disabled')
    const space = await host.createRoom({ name: 'Space', type: 'space' })
    await expect(
      host.sendRoomMessage(space.room_id, encrypted(['im_member000001'])),
    ).rejects.toThrow('not supported in spaces')
    expect(frames).toHaveLength(4)
  })

  it('enforces channel admin-only and comments settings', async () => {
    const frames: PeerRelayFrame[] = []
    const peers: { host?: ImNode } = {}
    const member = createNode('im_member000001', participant, {
      transport: {
        sendFrame: async (frame) => void frames.push(frame),
        request: async (_target, request) => peers.host!.handleRequest('im_member000001', request),
      },
    })
    const host = createNode('im_host00000001', hostCapabilities, {
      transport: { sendFrame: async (frame) => void frames.push(frame) },
    })
    peers.host = host
    const adminChannel = await host.createRoom({
      name: 'Admin channel',
      type: 'channel',
      members: ['im_member000001'],
      admins_only: true,
      comments_enabled: true,
    })
    await member.joinRoom(adminChannel.room_id, 'im_host00000001')
    await expect(
      member.sendRoomMessage(adminChannel.room_id, encrypted(['im_host00000001'])),
    ).rejects.toThrow('restricted to admins')
    await expect(
      host.sendRoomMessage(adminChannel.room_id, encrypted(['im_member000001'])),
    ).resolves.toMatchObject({ status: 'sent' })

    const closedComments = await host.createRoom({
      name: 'No comments',
      type: 'channel',
      comments_enabled: false,
    })
    await expect(
      host.sendRoomMessage(closedComments.room_id, encrypted(['im_member000001'])),
    ).rejects.toThrow('comments are disabled')
    expect(frames).toHaveLength(1)
  })
})
