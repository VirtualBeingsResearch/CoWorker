import { describe, expect, it } from 'vitest'
import { isPeerRelayFrame } from '../src/wire/index.js'
import {
  ImNode,
  validateNodeCapabilities,
  type ImNodeOptions,
  type PeerRelayFrame,
} from '../src/node/index.js'
import { MemoryStorage } from '../src/storage/memory.js'

const roles = [
  { participant: true, relay: false, host: false },
  { participant: false, relay: true, host: false },
  { participant: true, relay: true, host: false },
  { participant: true, relay: false, host: true },
  { participant: true, relay: true, host: true },
] as const

let eventCounter = 0
function nextEventId(): string {
  const bytes = Buffer.alloc(16)
  bytes.writeUInt32BE(++eventCounter, 12)
  return `evt_${bytes.toString('base64url')}`
}

function createNode(
  nodeId: string,
  capabilities: (typeof roles)[number],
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

const encryptedFor = (nodeIds: string[]) => ({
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

describe('capability validation', () => {
  it('accepts the five supported role combinations and rejects empty/host-only roles', () => {
    for (const capabilities of roles) expect(validateNodeCapabilities(capabilities)).toBe(true)
    expect(validateNodeCapabilities({ participant: false, relay: false, host: false })).toBe(false)
    expect(validateNodeCapabilities({ participant: false, relay: false, host: true })).toBe(false)
    expect(validateNodeCapabilities({ participant: false, relay: true, host: true })).toBe(false)
    expect(validateNodeCapabilities({ participant: true, relay: 1, host: false })).toBe(false)
  })

  it('requires canonical local node IDs and a positive active encryption-key epoch', () => {
    expect(() => createNode('invalid-node-id', roles[0])).toThrow('canonical node ID')
    const identity: ImNodeOptions['identity'] = {
      node_id: 'im_nodea0000001',
      public_key: 'signing-key',
      enc_public_key: 'encryption-key',
      enc_key_epoch: 0,
      enc_key_binding: 'binding',
      capabilities: roles[0],
    }
    expect(
      () =>
        new ImNode({
          identity,
          storage: new MemoryStorage(),
          transport: { sendFrame: async () => undefined },
        }),
    ).toThrow('identity.enc_key_epoch must be a positive integer')
  })
})

describe('multi-hop relay safeguards', () => {
  it('filters wrapped DEKs independently for local delivery and each allowlisted forwarding branch', async () => {
    const forwarded: PeerRelayFrame[] = []
    const relayEvents: Array<{ details?: Readonly<Record<string, unknown>> }> = []
    const relay = createNode('im_nodeb0000001', roles[2], {
      relayTargets: ['im_noded0000001'],
      now: () => 50,
      transport: { sendFrame: async (frame) => void forwarded.push(frame) },
      events: { publish: (event) => void relayEvents.push(event) },
    })
    const targetEvents: Array<{ details?: Readonly<Record<string, unknown>> }> = []
    const target = createNode('im_noded0000001', roles[0], {
      now: () => 50,
      events: { publish: (event) => void targetEvents.push(event) },
    })
    const origin = 'im_nodea0000001'
    const encrypted = encryptedFor(['im_nodeb0000001', 'im_nodec0000001', 'im_noded0000001'])
    const frame: PeerRelayFrame = {
      type: 'peer.relay',
      event_id: nextEventId(),
      origin_node_id: origin,
      target_node_ids: ['im_nodeb0000001', 'im_nodec0000001', 'im_noded0000001'],
      priority: 'chat',
      hop_limit: 3,
      route_trace: [origin],
      encrypted,
      created_at: 1,
      expires_at: 100_000,
    }

    expect(isPeerRelayFrame(frame)).toBe(true)
    expect(
      isPeerRelayFrame({ ...frame, encrypted: { ...encrypted, cipher: 'not-a-wire-cipher' } }),
    ).toBe(false)
    await expect(relay.receiveFrame(frame)).resolves.toMatchObject({
      status: 'delivered-and-forwarded',
    })
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).toMatchObject({
      target_node_ids: ['im_noded0000001'],
      hop_limit: 2,
      route_trace: ['im_nodea0000001', 'im_nodeb0000001'],
    })
    expect(forwarded[0]?.encrypted.recipients).toEqual([encrypted.recipients[2]])
    const local = relayEvents[0]?.details?.['frame'] as PeerRelayFrame
    expect(local.encrypted.recipients).toEqual([encrypted.recipients[0]])
    await expect(target.receiveFrame(forwarded[0]!)).resolves.toMatchObject({ status: 'delivered' })
    const delivered = targetEvents[0]?.details?.['frame'] as PeerRelayFrame
    expect(delivered.encrypted.recipients).toEqual([encrypted.recipients[2]])
    expect(delivered.encrypted.ciphertext).toBe(encrypted.ciphertext)
    await expect(target.receiveFrame(forwarded[0]!)).resolves.toMatchObject({ status: 'duplicate' })
    expect(relayEvents.filter((event) => event.details?.['frame'] !== undefined)).toHaveLength(1)
    await expect(
      relay.receiveFrame({
        ...frame,
        event_id: nextEventId(),
        encrypted: {
          ...encrypted,
          recipients: encrypted.recipients.filter(
            (recipient) => recipient.node_id !== 'im_noded0000001',
          ),
        },
      }),
    ).resolves.toMatchObject({
      status: 'rejected',
      reason: 'wrapped DEK recipients must match frame targets',
    })
    expect(forwarded).toHaveLength(1)

    const firstRecipient = encrypted.recipients[0]!
    const duplicateEpochWithoutLastTarget: PeerRelayFrame = {
      ...frame,
      event_id: nextEventId(),
      encrypted: {
        ...encrypted,
        recipients: [
          firstRecipient,
          { ...firstRecipient, enc_key_epoch: firstRecipient.enc_key_epoch + 1 },
          encrypted.recipients[1]!,
        ],
      },
    }
    expect(isPeerRelayFrame(duplicateEpochWithoutLastTarget)).toBe(false)
    await expect(relay.receiveFrame(duplicateEpochWithoutLastTarget)).resolves.toMatchObject({
      status: 'rejected',
      reason: 'wrapped DEK recipients must match frame targets',
    })

    const multipleEpochsPerTarget: PeerRelayFrame = {
      ...frame,
      event_id: nextEventId(),
      encrypted: {
        ...encrypted,
        recipients: [
          firstRecipient,
          { ...firstRecipient, enc_key_epoch: firstRecipient.enc_key_epoch + 1 },
          ...encrypted.recipients.slice(1),
        ],
      },
    }
    expect(isPeerRelayFrame(multipleEpochsPerTarget)).toBe(true)
    await expect(relay.receiveFrame(multipleEpochsPerTarget)).resolves.toMatchObject({
      status: 'delivered-and-forwarded',
    })
    expect(forwarded).toHaveLength(2)
    expect(forwarded[1]?.encrypted.recipients).toEqual([encrypted.recipients[2]])

    const collision: PeerRelayFrame = {
      ...frame,
      event_id: nextEventId(),
      target_node_ids: ['im_noded0000001'],
      route_trace: [origin],
      encrypted: encryptedFor(['im_noded0000001']),
    }
    await expect(target.receiveFrame(collision)).resolves.toMatchObject({ status: 'delivered' })
    await expect(
      target.receiveFrame({
        ...collision,
        origin_node_id: 'im_nodec0000001',
        route_trace: ['im_nodec0000001'],
      }),
    ).resolves.toMatchObject({ status: 'delivered' })
  })

  it('rejects route loops, exhausted hops, malformed targets, and expired frames', async () => {
    const relay = createNode('im_nodeb0000001', roles[1], {
      relayTargets: ['im_nodez0000001'],
      now: () => 50,
    })
    const encrypted = encryptedFor(['im_nodez0000001'])
    const base: PeerRelayFrame = {
      type: 'peer.relay',
      event_id: nextEventId(),
      origin_node_id: 'im_nodea0000001',
      target_node_ids: ['im_nodez0000001'],
      priority: 'chat',
      hop_limit: 2,
      route_trace: ['im_nodea0000001', 'im_nodeb0000001'],
      encrypted,
      created_at: 1,
      expires_at: 100_000,
    }
    await expect(relay.receiveFrame(base)).resolves.toMatchObject({
      status: 'rejected',
      reason: 'route_trace already contains this node',
    })
    await expect(
      relay.receiveFrame({
        ...base,
        event_id: nextEventId(),
        route_trace: ['im_nodea0000001'],
        hop_limit: 0,
      }),
    ).resolves.toMatchObject({
      status: 'rejected',
      reason: 'hop limit exhausted',
    })
    await expect(
      relay.receiveFrame({
        ...base,
        event_id: nextEventId(),
        route_trace: ['im_nodea0000001'],
        expires_at: 0,
      }),
    ).resolves.toMatchObject({
      status: 'rejected',
      reason: 'frame has expired',
    })
    await expect(
      relay.receiveFrame({
        ...base,
        event_id: nextEventId(),
        route_trace: ['im_nodea0000001'],
        target_node_ids: [],
      }),
    ).resolves.toMatchObject({
      status: 'rejected',
    })
  })

  it('defaults to four hops, 24-hour control and 10-minute chat expiry, with resume-driven blobs', async () => {
    const sent: PeerRelayFrame[] = []
    const encrypted = encryptedFor(['im_nodez0000001'])
    const node = createNode('im_nodea0000001', roles[0], {
      now: () => 1_000,
      transport: { sendFrame: async (frame) => void sent.push(frame) },
    })
    for (const priority of ['control', 'chat', 'blob'] as const) {
      await node.send({ target_node_ids: ['im_nodez0000001'], priority, encrypted })
    }
    expect(sent.map((frame) => frame.hop_limit)).toEqual([4, 4, 4])
    expect(sent.every((frame) => /^evt_[A-Za-z0-9_-]{22}$/.test(frame.event_id))).toBe(true)
    expect(sent.map((frame) => frame.expires_at)).toEqual([86_401_000, 601_000, undefined])
    const records = await node.getOutbox()
    expect(records.map((record) => record.expires_at)).toEqual([86_401_000, 601_000, undefined])
  })

  it('keeps network event IDs separate from generic room IDs', async () => {
    const sent: PeerRelayFrame[] = []
    let genericId = 0
    const node = createNode('im_nodea0000001', roles[3], {
      newId: () => `room-fixture-${++genericId}`,
      newEventId: () => `evt_${'A'.repeat(22)}`,
      transport: { sendFrame: async (frame) => void sent.push(frame) },
    })
    await node.send({
      target_node_ids: ['im_nodez0000001'],
      priority: 'control',
      encrypted: encryptedFor(['im_nodez0000001']),
    })
    const room = await node.createRoom({ name: 'Fixture room', type: 'group' })
    expect(sent[0]?.event_id).toBe(`evt_${'A'.repeat(22)}`)
    expect(room.room_id).toBe('room-fixture-1')
  })

  it('queues failed sends, flushes by priority, and expires configured tiers', async () => {
    let now = 10
    let fail = true
    const sent: PeerRelayFrame[] = []
    const encrypted = encryptedFor(['im_nodez0000001'])
    const storage = new MemoryStorage({ now: () => now })
    const node = createNode('im_nodea0000001', roles[0], {
      storage,
      now: () => now,
      newEventId: nextEventId,
      retryBaseMs: 1,
      outboxTtl: { controlMs: 5, chatMs: 20, blobMs: 30 },
      transport: {
        sendFrame: async (frame) => {
          if (fail) throw new Error('offline')
          sent.push(frame)
        },
      },
    })
    for (const priority of ['blob', 'chat', 'control'] as const) {
      await node.send({ target_node_ids: ['im_nodez0000001'], priority, encrypted })
    }
    expect((await node.getOutbox()).map((item) => item.state)).toEqual([
      'queued',
      'queued',
      'queued',
    ])
    fail = false
    now = 16
    await expect(node.flushOutbox()).resolves.toMatchObject({ sent: 2, expired: 0, remaining: 2 })
    expect(sent.map((frame) => frame.priority)).toEqual(['chat', 'blob'])
  })

  it('retries sent frames until a matching target ACK arrives', async () => {
    let now = 1
    const sent: PeerRelayFrame[] = []
    const node = createNode('im_nodea0000001', roles[0], {
      now: () => now,
      retryBaseMs: 10,
      outboxTtl: { controlMs: 1_000 },
      transport: { sendFrame: async (frame) => void sent.push(frame) },
    })
    const result = await node.send({
      target_node_ids: ['im_nodez0000001'],
      priority: 'control',
      encrypted: encryptedFor(['im_nodez0000001']),
    })
    expect((await node.getOutbox())[0]).toMatchObject({
      state: 'sent',
      attempts: 1,
      next_retry_at: 11,
    })
    now = 10
    await expect(node.flushOutbox()).resolves.toMatchObject({ sent: 0, remaining: 1 })
    now = 11
    await expect(node.flushOutbox()).resolves.toMatchObject({ sent: 1, remaining: 1 })
    expect(sent).toHaveLength(2)
    expect(await node.acknowledge(result.frame.event_id, 'im_nodex0000001')).toBe(false)
    expect(await node.acknowledge(result.frame.event_id, 'im_nodez0000001')).toBe(true)
    expect(await node.acknowledge(result.frame.event_id, 'im_nodez0000001')).toBe(false)
    await expect(node.flushOutbox()).resolves.toMatchObject({ sent: 0, remaining: 0 })
  })

  it('sends transient frames without persisting them to the outbox', async () => {
    const sent: PeerRelayFrame[] = []
    const node = createNode('im_nodea0000001', roles[0], {
      transport: { sendFrame: async (frame) => void sent.push(frame) },
    })
    const result = await node.sendTransient({
      target_node_ids: ['im_nodez0000001'],
      priority: 'control',
      encrypted: encryptedFor(['im_nodez0000001']),
    })
    expect(result.status).toBe('sent')
    expect(sent).toHaveLength(1)
    expect(await node.getOutbox()).toEqual([])
  })

  it('lets policy veto send operations', async () => {
    const policyActions: string[] = []
    const encrypted = encryptedFor(['im_nodez0000001'])
    const node = createNode('im_nodea0000001', roles[0], {
      policy: {
        authorize: ({ action }) => {
          policyActions.push(action)
          return action !== 'frame.send'
        },
      },
    })
    await expect(
      node.send({ target_node_ids: ['im_nodez0000001'], priority: 'control', encrypted }),
    ).rejects.toThrow('Policy denied')
    expect(policyActions).toEqual(['frame.send'])
  })

  it('drops only unacknowledged single-target outbox records for an unbound peer', async () => {
    const events: Array<{ type: string; event_id?: string }> = []
    const node = createNode('im_nodea0000001', roles[0], {
      now: () => 100,
      transport: { sendFrame: async () => undefined },
      events: { publish: (event) => void events.push(event) },
    })
    const targetPeer = 'im_nodez0000001'
    const otherPeer = 'im_nodey0000001'
    const pendingTarget = await node.send({
      target_node_ids: [targetPeer],
      priority: 'control',
      encrypted: encryptedFor([targetPeer]),
    })
    const ackedTarget = await node.send({
      target_node_ids: [targetPeer],
      priority: 'control',
      encrypted: encryptedFor([targetPeer]),
    })
    await node.acknowledge(ackedTarget.frame.event_id, targetPeer)
    const pendingOther = await node.send({
      target_node_ids: [otherPeer],
      priority: 'control',
      encrypted: encryptedFor([otherPeer]),
    })
    const multiTarget = await node.send({
      target_node_ids: [targetPeer, otherPeer],
      priority: 'control',
      encrypted: encryptedFor([targetPeer, otherPeer]),
    })

    await expect(node.dropOutboxForTarget(targetPeer)).resolves.toBe(1)
    expect((await node.getOutbox()).map((record) => record.frame.event_id).sort()).toEqual(
      [ackedTarget.frame.event_id, pendingOther.frame.event_id, multiTarget.frame.event_id].sort(),
    )
    expect(events).toContainEqual({
      type: 'outbox.expired',
      at: 100,
      node_id: 'im_nodea0000001',
      event_id: pendingTarget.frame.event_id,
    })
  })

  it('flushes backed-off outbox records immediately when requested, optionally scoped to one target', async () => {
    const now = 100
    const sent: PeerRelayFrame[] = []
    const node = createNode('im_nodea0000001', roles[0], {
      now: () => now,
      retryBaseMs: 10_000,
      transport: { sendFrame: async (frame) => void sent.push(frame) },
    })
    const first = 'im_nodez0000001'
    const second = 'im_nodey0000001'
    await node.send({
      target_node_ids: [first],
      priority: 'control',
      encrypted: encryptedFor([first]),
    })
    await node.send({
      target_node_ids: [second],
      priority: 'control',
      encrypted: encryptedFor([second]),
    })
    sent.length = 0

    // Before backoff elapses, a normal flush skips both records.
    await expect(node.flushOutbox()).resolves.toMatchObject({ sent: 0, remaining: 2 })
    expect(sent).toEqual([])

    // An immediate scoped flush retries only the targeted peer right away.
    await expect(node.flushOutbox({ immediate: true, targetNodeId: first })).resolves.toMatchObject(
      { sent: 1, remaining: 2 },
    )
    expect(sent.map((frame) => frame.target_node_ids)).toEqual([[first]])

    // An immediate global flush retries both peers right away.
    sent.length = 0
    await expect(node.flushOutbox({ immediate: true })).resolves.toMatchObject({
      sent: 2,
      remaining: 2,
    })
    expect(sent.map((frame) => frame.target_node_ids).sort()).toEqual([[second], [first]].sort())
  })

  it('coalesces concurrent periodic flushOutbox calls and serializes explicit immediate flushes', async () => {
    let now = 100
    let failInitialSend = true
    let activeSends = 0
    let maxActiveSends = 0
    let sendCalls = 0
    let releaseFirstFlush!: () => void
    const firstFlushStarted = new Promise<void>((resolve) => {
      releaseFirstFlush = resolve
    })
    let unblockSend!: () => void
    const sendGate = new Promise<void>((resolve) => {
      unblockSend = resolve
    })
    const target = 'im_nodez0000001'
    const node = createNode('im_nodea0000001', roles[0], {
      now: () => now,
      retryBaseMs: 10,
      transport: {
        sendFrame: async () => {
          if (failInitialSend) throw new Error('offline')
          sendCalls += 1
          activeSends += 1
          maxActiveSends = Math.max(maxActiveSends, activeSends)
          if (sendCalls === 1) {
            releaseFirstFlush()
            await sendGate
          }
          activeSends -= 1
        },
      },
    })
    await node.send({
      target_node_ids: [target],
      priority: 'control',
      encrypted: encryptedFor([target]),
    })
    failInitialSend = false
    now = 200

    const first = node.flushOutbox()
    await firstFlushStarted
    const coalesced = [node.flushOutbox(), node.flushOutbox(), node.flushOutbox()]
    const immediateFollowUp = node.flushOutbox({ immediate: true, targetNodeId: target })

    unblockSend()
    const results = await Promise.all([first, ...coalesced])
    const immediateResult = await immediateFollowUp

    expect(maxActiveSends).toBe(1)
    expect(sendCalls).toBe(2)
    for (const result of results) expect(result).toEqual({ sent: 1, expired: 0, remaining: 1 })
    expect(immediateResult).toEqual({ sent: 1, expired: 0, remaining: 1 })
  })

  it('short-circuits remaining frames for a failing single-target peer without starving other peers', async () => {
    let now = 100
    let offline = true
    const attempted: string[] = []
    const badPeer = 'im_nodebad00001'
    const goodPeer = 'im_nodegood0001'
    const node = createNode('im_nodea0000001', roles[0], {
      now: () => now,
      retryBaseMs: 10,
      transport: {
        sendFrame: async (frame) => {
          const target = frame.target_node_ids[0]!
          if (offline) throw new Error('initial offline')
          attempted.push(target)
          if (target === badPeer) throw new Error('still offline')
        },
      },
    })
    for (let i = 0; i < 3; i += 1) {
      await node.send({
        target_node_ids: [badPeer],
        priority: 'control',
        encrypted: encryptedFor([badPeer]),
      })
    }
    // Same-tier frames flush in queued_at order, so queue the good peer last to
    // pin the pass order; storage ties alone would order frames by random event ID.
    now = 150
    await node.send({
      target_node_ids: [goodPeer],
      priority: 'control',
      encrypted: encryptedFor([goodPeer]),
    })
    offline = false
    now = 200

    const result = await node.flushOutbox()
    expect(result).toEqual({ sent: 1, expired: 0, remaining: 4 })
    expect(attempted).toEqual([badPeer, goodPeer])
  })

  it('caps acknowledged outbox record retention so acked control and blob frames expire promptly', async () => {
    let now = 1_000
    const target = 'im_nodez0000001'
    const storage = new MemoryStorage({ now: () => now })
    const node = createNode('im_nodea0000001', roles[0], {
      storage,
      now: () => now,
      transport: { sendFrame: async () => undefined },
    })
    const control = await node.send({
      target_node_ids: [target],
      priority: 'control',
      encrypted: encryptedFor([target]),
    })
    const blob = await node.send({
      target_node_ids: [target],
      priority: 'blob',
      encrypted: encryptedFor([target]),
    })
    expect(await node.acknowledge(control.frame.event_id, target)).toBe(true)
    expect(await node.acknowledge(blob.frame.event_id, target)).toBe(true)
    expect((await node.getOutbox()).map((r) => r.state)).toEqual(['acked', 'acked'])

    now += 60_000
    expect(await node.getOutbox()).toEqual([])
  })
})
