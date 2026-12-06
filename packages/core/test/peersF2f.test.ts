import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AnalyticsStore,
  AttentionRouter,
  COWORKER_A2A_PEER_EXTENSION_URI,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  PeerManager,
  RoomManager,
  ShortTermMemory,
  buildCoworkerAgentCard,
  decodePairingBundle,
  deriveNodeIdFromPublicKey,
  encodePairingBundle,
  exportEncryptedIdentity,
  importEncryptedIdentity,
  loadOrCreateNodeIdentity,
  peerDmChannelKey,
  relayRouteAllowed,
  remoteRoomChannelKey,
  signPeerEnvelope,
  signPeerRequestHeaders,
  tr,
  verifyPeerEnvelope,
  verifyPeerRequestSignature,
  type A2aAgentCard,
  type InboxWatcher as InboxWatcherType,
  type NodeIdentity,
  type PeerRecord,
  type RoomMemberInput,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []
const clock = { current: new Date() }

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(label: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-${label}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

interface NodeFixture {
  label: string
  dataDir: string
  mailbox: ReturnType<typeof newMailbox>
  router: AttentionRouter
  inboxes: Map<string, InboxWatcherType>
  shortTerms: ShortTermMemory[]
  analytics: AnalyticsStore
  identity: NodeIdentity
  peers: PeerManager
  clock: Date
}

function newMailbox(): MailboxStore {
  return new MailboxStore(':memory:')
}

interface NodeOptions {
  getRooms?: () => RoomManager | null
  sprites?: Array<{ id: string; name: string; role?: string; status?: string }>
  now?: () => Date
}

const network = new Map<string, NodeFixture>()
const offline = new Set<string>()
const captured: Array<{ from: string; to: string; path: string; body: string; envelope: unknown }> =
  []
const externalReplies: string[] = []

function makeNode(label: string, options: NodeOptions = {}): NodeFixture {
  const dataDir = tempDir(`peers-${label}`)
  const mailbox = newMailbox()
  const router = new AttentionRouter({ mailbox, digestWindowMs: 600_000 })
  const inboxes = new Map<string, InboxWatcherType>()
  const shortTerms: ShortTermMemory[] = []
  const owners = ['main', 'sprite:spr_a', 'sprite:spr_b']
  for (const owner of owners) {
    const shortTerm = new ShortTermMemory(':memory:')
    const inbox = new InboxWatcher()
    router.registerOwner({
      ownerId: owner,
      shortTerm,
      inbox,
      scorer: new HeuristicAttentionScorer({ ownerId: owner, dataDir }),
      getIsSleeping: () => false,
    })
    shortTerms.push(shortTerm)
    inboxes.set(owner, inbox)
  }
  const analytics = new AnalyticsStore({ dataDir })
  const identity = loadOrCreateNodeIdentity(dataDir)
  const clockRef = { current: new Date() }
  const now = options.now ?? (() => clockRef.current)
  const node = {
    label,
    dataDir,
    mailbox,
    router,
    inboxes,
    shortTerms,
    analytics,
    identity,
  } as NodeFixture
  const peers = new PeerManager({
    dataDir,
    identity,
    mailbox,
    router,
    rooms: options.getRooms ?? (() => null),
    analytics,
    now,
    getMainDisplayName: () => `Node ${label}`,
    listSprites: () =>
      options.sprites ?? [
        { id: 'spr_a', name: 'Sprite A', role: 'reviewer', status: 'active' },
        { id: 'spr_b', name: 'Sprite B', role: 'writer', status: 'active' },
      ],
    getLocalEndpoints: () => ({ direct_urls: [`https://node-${label}.example`] }),
    sendHttp: async (peer, requestPath, init) => {
      if (offline.has(label)) throw new Error('offline')
      return await deliverHttp(label, peer, requestPath, init)
    },
  })
  node.peers = peers
  peers.updateSettings({ default_exposed_sprites: 'all' })
  network.set(identity.node_id, node)
  cleanups.push(() => {
    peers.close()
    router.shutdown()
    for (const shortTerm of shortTerms) shortTerm.close()
    mailbox.close()
    analytics.close()
    network.delete(identity.node_id)
  })
  return node
}

async function deliverHttp(
  from: string,
  peer: PeerRecord,
  requestPath: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<{ status: number; text: string }> {
  const bodyText = init.body ?? ''
  let parsed: Record<string, unknown> | null
  try {
    parsed = JSON.parse(bodyText) as Record<string, unknown>
  } catch {
    parsed = null
  }
  const params =
    parsed && parsed['params'] && typeof parsed['params'] === 'object'
      ? (parsed['params'] as Record<string, unknown>)
      : {}
  const message =
    params['message'] && typeof params['message'] === 'object'
      ? (params['message'] as Record<string, unknown>)
      : {}
  const metadata =
    message['metadata'] && typeof message['metadata'] === 'object'
      ? (message['metadata'] as Record<string, unknown>)
      : {}
  const envelope = metadata[COWORKER_A2A_PEER_EXTENSION_URI] ?? null
  captured.push({
    from,
    to: peer.node_id,
    path: requestPath,
    body: bodyText,
    envelope,
  })
  if (peer.kind === 'external_a2a') {
    const reply = externalReplies.shift() ?? 'external reply'
    return {
      status: 200,
      text: JSON.stringify({
        jsonrpc: '2.0',
        id: String(parsed?.['id'] ?? 'ext'),
        result: {
          kind: 'task',
          id: 'ext-task',
          status: { state: 'completed' },
          artifacts: [{ parts: [{ kind: 'text', text: reply }] }],
        },
      }),
    }
  }
  const target = network.get(peer.node_id)
  if (!target) return { status: 503, text: '{"detail":"offline"}' }
  if (!envelope || typeof envelope !== 'object') {
    return { status: 400, text: '{"detail":"missing envelope"}' }
  }
  await target.peers.handleInboundEnvelope(
    envelope as Parameters<PeerManager['handleInboundEnvelope']>[0],
  )
  return {
    status: 200,
    text: JSON.stringify({
      jsonrpc: '2.0',
      id: String(parsed?.['id'] ?? 'peer'),
      result: {
        kind: 'task',
        id: (envelope as { event_id: string }).event_id,
        status: { state: 'completed' },
      },
    }),
  }
}

function pairNodes(a: NodeFixture, b: NodeFixture): void {
  a.peers.upsertPeerFromCard({
    cardOrBundle: b.peers.encodeCardBundle({ includeActors: true }).pairing_bundle,
  })
  b.peers.upsertPeerFromCard({
    cardOrBundle: a.peers.encodeCardBundle({ includeActors: true }).pairing_bundle,
  })
}

const MEMBER_BASE: RoomMemberInput[] = [
  { id: 'alice', kind: 'user', display_name: 'Alice' },
  {
    id: 'main',
    kind: 'main',
    display_name: 'A Main',
    attention_mode: 'immediate',
  },
]

function remoteMembers(b: NodeFixture): RoomMemberInput[] {
  return [
    {
      id: `main@${b.identity.node_id}`,
      kind: 'peer',
      display_name: 'B Main',
      node_id: b.identity.node_id,
      remote_actor: 'main',
      attention_mode: 'immediate',
    },
    {
      id: `sprite:spr_a@${b.identity.node_id}`,
      kind: 'peer',
      display_name: 'B Sprite A',
      node_id: b.identity.node_id,
      remote_actor: 'sprite:spr_a',
      attention_mode: 'immediate',
    },
    {
      id: `sprite:spr_b@${b.identity.node_id}`,
      kind: 'peer',
      display_name: 'B Sprite B',
      node_id: b.identity.node_id,
      remote_actor: 'sprite:spr_b',
      attention_mode: 'immediate',
    },
  ]
}

function setupPairWithRooms(): {
  a: NodeFixture
  b: NodeFixture
  rooms: RoomManager
  room: ReturnType<RoomManager['createRoom']>
} {
  let roomsRef: RoomManager | null = null
  const a = makeNode('a', { getRooms: () => roomsRef })
  const b = makeNode('b')
  pairNodes(a, b)
  const rooms = new RoomManager({
    dataDir: a.dataDir,
    mailbox: a.mailbox,
    router: a.router,
    hostNodeId: a.identity.node_id,
    analytics: a.analytics,
    forwardPeerRoomMessage: async (targetNodeId, event) => {
      await a.peers.forwardRoomMessageToPeer(targetNodeId, event)
    },
    forwardPeerMemberDm: async (request) => {
      await a.peers.sendPeerDm({
        fromActor: request.caller.remote_actor?.trim() || request.caller.id,
        fromName: request.caller.display_name,
        targetNodeId: request.targetNodeId,
        targetActor: request.targetActor,
        content: request.content,
        extra: {
          room_id: request.room.id,
          room_name: request.room.name,
          room_channel_key: request.channel_key,
        },
      })
    },
  })
  roomsRef = rooms
  cleanups.push(() => {
    rooms.deleteRoom('f2f-room')
  })
  const room = rooms.createRoom({
    id: 'f2f-room',
    name: 'F2F Room',
    members: [...MEMBER_BASE, ...remoteMembers(b)],
  })
  return { a, b, rooms, room }
}

describe('F2F node identity and envelopes', () => {
  it('persists an Ed25519 identity and derives a deterministic node id', () => {
    const dataDir = tempDir('identity')
    const first = loadOrCreateNodeIdentity(dataDir)
    const second = loadOrCreateNodeIdentity(dataDir)
    expect(first.node_id).toMatch(/^cw_[A-Za-z0-9_-]{16}$/)
    expect(second.node_id).toBe(first.node_id)
    expect(second.public_key).toBe(first.public_key)
    expect(second.private_key_pem).toBe(first.private_key_pem)
    expect(deriveNodeIdFromPublicKey(first.public_key)).toBe(first.node_id)
    expect(() => deriveNodeIdFromPublicKey('not-a-key')).toThrow(
      tr('peer.public_key_invalid', {
        key: 'not-a-key',
      }),
    )
  })

  it('exports and imports a password-encrypted identity and rejects a wrong passphrase', () => {
    const identity = loadOrCreateNodeIdentity(tempDir('identity-export'))
    const bundle = exportEncryptedIdentity(
      identity.private_key_pem,
      identity.public_key,
      'correct horse battery staple',
    )
    expect(bundle.startsWith('coworker-id:v1:')).toBe(true)
    expect(bundle).not.toContain('PRIVATE KEY')
    const imported = importEncryptedIdentity(bundle, 'correct horse battery staple')
    expect(imported.node_id).toBe(identity.node_id)
    expect(imported.public_key).toBe(identity.public_key)
    expect(imported.private_key_pem).toBe(identity.private_key_pem)
    expect(() => importEncryptedIdentity(bundle, 'wrong-passphrase')).toThrow(
      tr('peer.passphrase_wrong'),
    )
  })

  it('signs and verifies peer envelopes, including tamper, key, and expiry checks', () => {
    const a = loadOrCreateNodeIdentity(tempDir('envelope-a'))
    const b = loadOrCreateNodeIdentity(tempDir('envelope-b'))
    const envelope = signPeerEnvelope(
      {
        event_id: 'evt_test_1',
        from_node_id: a.node_id,
        timestamp: new Date().toISOString(),
        type: 'peer.dm',
        payload: { content: 'hello', nested: { b: 2, a: 1 } },
      },
      a.private_key_pem,
    )
    expect(verifyPeerEnvelope(envelope, a.public_key)).toBe(true)
    expect(
      verifyPeerEnvelope({ ...envelope, payload: { content: 'tampered' } }, a.public_key),
    ).toBe(false)
    expect(verifyPeerEnvelope(envelope, b.public_key)).toBe(false)
    const expired = signPeerEnvelope(
      {
        event_id: 'evt_test_2',
        from_node_id: a.node_id,
        timestamp: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        type: 'peer.dm',
        payload: {},
      },
      a.private_key_pem,
    )
    expect(verifyPeerEnvelope(expired, a.public_key)).toBe(false)
    const requestBody = JSON.stringify({ hello: 'world' })
    const headers = signPeerRequestHeaders({
      nodeId: a.node_id,
      body: requestBody,
      privateKeyPem: a.private_key_pem,
    })
    expect(
      verifyPeerRequestSignature({
        nodeId: a.node_id,
        timestamp: headers['X-Coworker-Timestamp']!,
        signature: headers['X-Coworker-Signature']!,
        body: requestBody,
        publicKeyB64: a.public_key,
      }),
    ).toBe(true)
    expect(
      verifyPeerRequestSignature({
        nodeId: a.node_id,
        timestamp: headers['X-Coworker-Timestamp']!,
        signature: headers['X-Coworker-Signature']!,
        body: `${requestBody} `,
        publicKeyB64: a.public_key,
      }),
    ).toBe(false)
    expect(
      verifyPeerRequestSignature({
        nodeId: a.node_id,
        timestamp: headers['X-Coworker-Timestamp']!,
        signature: headers['X-Coworker-Signature']!,
        body: requestBody,
        publicKeyB64: b.public_key,
      }),
    ).toBe(false)
  })
})

describe('F2F agent cards and pairing bundles', () => {
  it('always hides skills and private sprites from the privacy-minimal card', () => {
    const identity = loadOrCreateNodeIdentity(tempDir('card'))
    const publicCard = buildCoworkerAgentCard({
      identity,
      displayName: 'Node A',
      version: '1.2.3',
      baseUrl: 'https://node-a.example',
      includePeerActors: false,
      exposedSprites: [{ id: 'spr_secret', name: 'Secret Sprite' }],
    })
    expect(publicCard.skills).toEqual([])
    const extension = publicCard.capabilities.extensions?.find(
      (item) => item.uri === COWORKER_A2A_PEER_EXTENSION_URI,
    )
    expect(extension).toBeTruthy()
    expect(extension!.params).toMatchObject({ node_id: identity.node_id })
    expect((extension!.params as Record<string, unknown>)['actors']).toBeUndefined()
    expect(JSON.stringify(publicCard)).not.toContain('spr_secret')
    expect(JSON.stringify(publicCard)).not.toContain('Secret Sprite')

    const peerCard = buildCoworkerAgentCard({
      identity,
      displayName: 'Node A',
      version: '1.2.3',
      includePeerActors: true,
      exposedSprites: [{ id: 'spr_secret', name: 'Secret Sprite' }],
    })
    expect(
      (peerCard.capabilities.extensions![0]!.params as Record<string, unknown>)['actors'],
    ).toEqual([
      { id: 'main', name: 'Node A', kind: 'main' },
      { id: 'sprite:spr_secret', name: 'Secret Sprite', kind: 'sprite' },
    ])
  })

  it('round-trips a pairing bundle and accepts a raw external A2A card', () => {
    const identity = loadOrCreateNodeIdentity(tempDir('bundle'))
    const card = buildCoworkerAgentCard({
      identity,
      displayName: 'Node A',
      version: '1.0.0',
      includePeerActors: true,
      exposedSprites: [{ id: 'spr_a', name: 'Sprite A' }],
    })
    const bundle = encodePairingBundle(card, { note: 'scan me' })
    expect(bundle.startsWith('coworker-card:v1:')).toBe(true)
    const decoded = decodePairingBundle(bundle)
    expect(decoded.card.name).toBe(card.name)
    expect(decoded.peerExtension?.node_id).toBe(identity.node_id)
    expect(decoded.note).toBe('scan me')

    const externalCard: A2aAgentCard = {
      name: 'External Agent',
      description: 'Standard A2A',
      version: '0.9.0',
      url: 'https://external.example/a2a',
      protocolVersion: '0.3.0',
      defaultInputModes: ['text'],
      defaultOutputModes: ['text'],
      capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
      skills: [],
    }
    const external = decodePairingBundle(JSON.stringify(externalCard))
    expect(external.peerExtension).toBeNull()
    expect(external.card.url).toBe('https://external.example/a2a')
  })
})

describe('PeerManager rooms, direct messages, invites, and outbox', () => {
  it('fans one standard room broadcast out to every local sprite exactly once', async () => {
    const { a, b, rooms, room } = setupPairWithRooms()
    const before = captured.length
    await rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'hello sprite team',
    })
    const sends = captured.slice(before).filter((item) => item.to === b.identity.node_id)
    expect(sends).toHaveLength(1)
    const body = JSON.parse(sends[0]!.body) as Record<string, unknown>
    const params = body['params'] as Record<string, unknown>
    const message = params['message'] as Record<string, unknown>
    const metadata = message['metadata'] as Record<string, unknown>
    const envelope = metadata[COWORKER_A2A_PEER_EXTENSION_URI] as Record<string, unknown>
    const payload = envelope['payload'] as Record<string, unknown>
    expect(Object.keys(payload).sort()).toEqual(['mentions', 'message', 'room'])
    expect(payload['target_actors']).toBeUndefined()

    const channel = remoteRoomChannelKey(room.id, a.identity.node_id)
    expect(b.mailbox.listMessages(channel)).toHaveLength(1)
    expect(b.inboxes.get('main')!.getPending()).toHaveLength(1)
    expect(b.inboxes.get('sprite:spr_a')!.getPending()).toHaveLength(1)
    expect(b.inboxes.get('sprite:spr_b')!.getPending()).toHaveLength(1)

    // Duplicate delivery of the exact same signed event is a no-op.
    const duplicate = await b.peers.handleInboundPeerRoomMessage(
      envelope as unknown as Parameters<PeerManager['handleInboundPeerRoomMessage']>[0],
    )
    expect(duplicate.duplicate).toBe(true)
    expect(b.mailbox.listMessages(channel)).toHaveLength(1)
    const summary = b.analytics.getNodeAnalyticsSummary({ days: 7 })
    expect(summary.peers.some((item) => item.peer_node_id === a.identity.node_id)).toBe(true)
  })

  it('skips only the exact self-echo while still delivering to main and other sprites', async () => {
    const { a, b, rooms, room } = setupPairWithRooms()
    await rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'kick off',
    })
    expect(b.inboxes.get('sprite:spr_a')!.getPending()).toHaveLength(1)
    expect(b.inboxes.get('main')!.getPending()).toHaveLength(1)
    expect(b.inboxes.get('sprite:spr_b')!.getPending()).toHaveLength(1)

    const replyResult = await b.peers.sendRemoteRoomMessage({
      hostNodeId: a.identity.node_id,
      roomId: room.id,
      speakerActor: 'sprite:spr_a',
      speakerName: 'Sprite A',
      content: 'sprite A replies',
      mentions: [],
    })
    expect(replyResult.delivered).toBe(true)
    const channel = remoteRoomChannelKey(room.id, a.identity.node_id)
    expect(b.mailbox.listMessages(channel)).toHaveLength(2)
    // The first broadcast was drained above, so only the echo round-trip
    // remains: spr_a (the exact speaker) gets nothing, main and spr_b get one.
    expect(b.inboxes.get('sprite:spr_a')!.getPending()).toHaveLength(0)
    expect(b.inboxes.get('main')!.getPending()).toHaveLength(1)
    expect(b.inboxes.get('sprite:spr_b')!.getPending()).toHaveLength(1)
  })

  it('queues an unreachable peer DM in SQLite and delivers it on flush', async () => {
    const a = makeNode('a', { now: () => clock.current })
    const b = makeNode('b', { now: () => clock.current })
    pairNodes(a, b)
    clock.current = new Date()
    offline.add('a')
    const queued = await a.peers.sendPeerDm({
      fromActor: 'main',
      fromName: 'Node A',
      targetNodeId: b.identity.node_id,
      targetActor: 'main',
      content: 'queued hello',
    })
    expect(queued.queued).toBe(true)
    expect(a.peers.listOutboxEntries()).toHaveLength(1)
    offline.delete('a')
    clock.current = new Date(clock.current.getTime() + 6 * 60_000)
    const flushed = await a.peers.flushOutbox()
    expect(flushed.delivered).toBe(1)
    expect(a.peers.listOutboxEntries()).toHaveLength(0)
    expect(
      captured.filter(
        (entry) =>
          entry.envelope && (entry.envelope as { event_id?: string }).event_id === queued.event_id,
      ),
    ).toHaveLength(1)
    const received = b.mailbox.listMessages(peerDmChannelKey(a.identity.node_id, 'main'))
    expect(received.filter((message) => message.content === 'queued hello')).toHaveLength(1)
  })

  it('isolates direct-message conversations by remote actor and delivers to main or a sprite', async () => {
    const a = makeNode('a')
    const b = makeNode('b')
    pairNodes(a, b)
    await a.peers.sendPeerDm({
      fromActor: 'main',
      fromName: 'Node A Main',
      targetNodeId: b.identity.node_id,
      targetActor: 'main',
      content: 'to main',
    })
    await a.peers.sendPeerDm({
      fromActor: 'sprite:spr_a',
      fromName: 'Node A Sprite',
      targetNodeId: b.identity.node_id,
      targetActor: 'sprite:spr_b',
      content: 'to sprite b',
    })
    const mainChannel = b.mailbox.listMessages(peerDmChannelKey(a.identity.node_id, 'main'))
    const spriteChannel = b.mailbox.listMessages(
      peerDmChannelKey(a.identity.node_id, 'sprite:spr_a'),
    )
    expect(mainChannel).toHaveLength(1)
    expect(mainChannel[0]!.content).toBe('to main')
    expect(spriteChannel).toHaveLength(1)
    expect(spriteChannel[0]!.content).toBe('to sprite b')
    expect(b.inboxes.get('main')!.getPending()).toHaveLength(1)
    expect(b.inboxes.get('sprite:spr_b')!.getPending()).toHaveLength(1)
  })

  it('stores offline human invites, auto-joins trusted AI invites, and accepts/declines', async () => {
    const { a, b, room } = setupPairWithRooms()
    const humanInvite = await a.peers.sendRoomInvite({
      targetNodeId: b.identity.node_id,
      targetActor: 'user',
      room,
    })
    expect(humanInvite.result.delivered).toBe(true)
    const pending = b.peers.listInvites()
    expect(pending).toHaveLength(1)
    expect(pending[0]!.status).toBe('pending')
    expect(pending[0]!.target_actor).toBe('user')
    expect(b.peers.acceptInvite(pending[0]!.invite_id).status).toBe('accepted')
    expect(b.peers.listJoinedRemoteRooms()).toHaveLength(1)

    const second = await a.peers.sendRoomInvite({
      targetNodeId: b.identity.node_id,
      targetActor: 'user',
      room,
    })
    expect(second.invite.target_actor).toBe('user')
    expect(b.peers.declineInvite(second.invite.invite_id).status).toBe('declined')

    b.peers.updatePeer(a.identity.node_id, { allow_auto_join_rooms: true })
    const ai = await a.peers.sendRoomInvite({
      targetNodeId: b.identity.node_id,
      targetActor: 'main',
      room,
    })
    const stored = b.peers.listInvites().find((item) => item.invite_id === ai.invite.invite_id)
    expect(stored?.status).toBe('accepted')
  })

  it('enforces allow_member_dm and relays a peer member DM through the peer link', async () => {
    const { a, b, rooms, room } = setupPairWithRooms()
    await expect(rooms.relayMemberDm(room.id, 'alice', 'main', 'not allowed yet')).rejects.toThrow(
      tr('room.member_dm_disabled', { room: room.name }),
    )
    rooms.updateRoom(room.id, { allow_member_dm: true })
    const local = await rooms.relayMemberDm(room.id, 'alice', 'main', 'local dm')
    expect(local.delivered).toBe('local')
    expect(a.mailbox.listMessages(local.channel_key)).toHaveLength(1)

    const remoteTarget = `main@${b.identity.node_id}`
    const remote = await rooms.relayMemberDm(room.id, 'alice', remoteTarget, 'remote dm')
    expect(remote.delivered).toBe('peer')
    expect(remote.channel_key).toBe(
      `room_dm:${room.id}:${['alice', remoteTarget].map(encodeURIComponent).sort().join(':')}`,
    )
    const remoteKey = `room_dm:${room.id}@${a.identity.node_id}:${['alice', remoteTarget].map(encodeURIComponent).sort().join(':')}`
    const onB = b.mailbox.listMessages(remoteKey)
    expect(b.mailbox.listMessages(remote.channel_key)).toHaveLength(0)
    expect(b.mailbox.getRecipientVisibilityFloor('main', remoteKey)).toBe(1)
    expect(b.mailbox.getRecipientVisibilityFloor('sprite:spr_a', remoteKey)).toBeNull()
    expect(onB).toHaveLength(1)
    expect(onB[0]!.content).toBe('remote dm')
    const pending = b.inboxes.get('main')!.getPending()
    expect(pending.some((event) => event.content.includes('remote dm'))).toBe(true)
  })

  it('degrades an external A2A agent room post to JSON-RPC and posts its reply back', async () => {
    let roomsRef: RoomManager | null = null
    const a = makeNode('a', { getRooms: () => roomsRef })
    externalReplies.push('external answer')
    const externalCard: A2aAgentCard = {
      name: 'External Agent',
      description: 'Standard A2A',
      version: '1.0.0',
      url: 'https://external.example/a2a',
      protocolVersion: '0.3.0',
      defaultInputModes: ['text'],
      defaultOutputModes: ['text'],
      capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
      skills: [],
    }
    const external = a.peers.upsertPeerFromCard({ cardOrBundle: externalCard })
    expect(external.kind).toBe('external_a2a')
    const rooms = new RoomManager({
      dataDir: a.dataDir,
      mailbox: a.mailbox,
      router: a.router,
      hostNodeId: a.identity.node_id,
      forwardPeerRoomMessage: async (targetNodeId, event) => {
        await a.peers.forwardRoomMessageToPeer(targetNodeId, event)
      },
    })
    roomsRef = rooms
    const room = rooms.createRoom({
      id: 'ext-room',
      name: 'External room',
      members: [
        ...MEMBER_BASE,
        {
          id: external.node_id,
          kind: 'peer',
          display_name: 'External Agent',
          node_id: external.node_id,
          remote_actor: 'main',
          attention_mode: 'mention_or_badge',
        },
      ],
    })
    const before = captured.length
    await rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'external hello',
    })
    const request = captured.slice(before).find((item) => item.to === external.node_id)
    expect(request).toBeTruthy()
    const parsed = JSON.parse(request!.body) as Record<string, unknown>
    const params = parsed['params'] as Record<string, unknown>
    const message = params['message'] as Record<string, unknown>
    expect(message['metadata']).toBeUndefined()
    expect(message['contextId']).toBe(`room:${room.id}`)
    const messages = rooms.listMessages(room.id)
    expect(messages).toHaveLength(2)
    expect(messages[1]!.speaker_kind).toBe('peer')
    expect(messages[1]!.content).toBe('external answer')
  })

  it('does not wake a remote peer when mentions explicitly target host main even with identical display names', async () => {
    const { b, rooms, room } = setupPairWithRooms()
    const dupRoom = rooms.updateRoom(room.id, {
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
        { id: 'main', kind: 'main', display_name: '搭档', role: 'member' },
        {
          id: `main@${b.identity.node_id}`,
          kind: 'peer',
          node_id: b.identity.node_id,
          remote_actor: 'main',
          display_name: '搭档',
          attention_mode: 'mention_only',
          role: 'member',
        },
      ],
    })
    await rooms.postMessage(dupRoom.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: '@搭档 only host main',
      mentions: ['main'],
    })
    expect(b.inboxes.get('main')!.getPending()).toHaveLength(0)

    await rooms.postMessage(dupRoom.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: '@搭档 remote main',
      mentions: [`main@${b.identity.node_id}`],
    })
    expect(b.inboxes.get('main')!.getPending()).toHaveLength(1)
  })
})

describe('Relay policy for peer routes', () => {
  it('allows /a2a and /api/peer/* while keeping /api/admin/* blocked', () => {
    expect(relayRouteAllowed('POST', '/a2a')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/peer/card')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/peer/stream')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/peer/invites')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/peer/invites/inv_1/accept')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/peer/invites/inv_1/decline')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms/room-1/member-dm')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/peer/unknown')).toBe(false)
    expect(relayRouteAllowed('DELETE', '/api/peer/invites/inv_1/accept')).toBe(false)
    expect(relayRouteAllowed('GET', '/a2a')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/admin/peers')).toBe(false)
    expect(relayRouteAllowed('POST', '/api/admin/peers')).toBe(false)
    expect(relayRouteAllowed('PATCH', '/api/admin/peers/settings')).toBe(false)
  })
})
