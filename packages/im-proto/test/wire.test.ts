import { beforeAll, describe, expect, it } from 'vitest'
import { ImNode } from '../src/node/index.js'
import { MemoryStorage } from '../src/storage/memory.js'
import {
  EVENT_ID_PATTERN,
  IM_A2A_PEER_EXTENSION_URI,
  IM_PAIRING_BUNDLE_PREFIX,
  IM_PAIRING_INVITE_PREFIX,
  MAX_PAIRING_NOTE_LENGTH,
  PAIR_TOKEN_ID_PATTERN,
  PAIR_TOKEN_SECRET_PATTERN,
  buildImA2aAgentCard,
  createImNodeIdentity,
  createPairingSecret,
  createPairingTokenId,
  createPeerEventId,
  formatImAddress,
  createPeerRelayFrame,
  decodePairingBundle,
  decodePairingInvite,
  decryptAttachmentChunks,
  decryptEnvelopeForRecipient,
  deriveIdentityExportKey,
  derivePairingHopKey,
  encodePairingBundle,
  encodePairingInvite,
  encryptAttachmentChunks,
  encryptEnvelopeForRecipients,
  exportEncryptedIdentity,
  extractImA2aPeerExtension,
  getEncryptionKeyBindingMessage,
  getEnvelopeEncryptionContext,
  getHopRequestSigningText,
  hashPairingSecret,
  importEncryptedIdentity,
  isImNodeIdentityPublic,
  isPairingInviteCode,
  isPeerEnvelope,
  isPeerHostEvictionNotice,
  isPeerRelayFrame,
  parseImAddress,
  publicImIdentity,
  signEnvelope,
  signInviteTicket,
  signPairingHopProof,
  signStreamRequest,
  verifyInviteTicket,
  verifyPairingHopProof,
  verifyPairingSecretHash,
  verifyStreamRequestSignature,
  signHopRequest,
  stripRecipientsForBranch,
  verifyEnvelope,
  verifyHopRequestSignature,
  validateImNodeIdentityPublic,
  type ImNodeIdentity,
  type PeerDmPayload,
  type PeerEnvelopeDraft,
  type PeerPairRequestPayload,
  type PeerPairResultPayload,
  type PeerRoomDmPayload,
} from '../src/wire/index.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const timestamp = '2025-01-02T03:04:05.000Z'
const roomId = 'room-test'

let alice: ImNodeIdentity
let bob: ImNodeIdentity
let carol: ImNodeIdentity

beforeAll(async () => {
  const identities = await Promise.all([
    createImNodeIdentity(),
    createImNodeIdentity(),
    createImNodeIdentity(),
  ])
  alice = identities[0]!
  bob = identities[1]!
  carol = identities[2]!
})

function postDraft(
  identity: ImNodeIdentity,
  eventId = createPeerEventId(),
  at = timestamp,
): PeerEnvelopeDraft {
  return {
    protocol_version: 1,
    event_id: eventId,
    from_node_id: identity.node_id,
    timestamp: at,
    type: 'peer.room.post',
    payload: {
      client_msg_id: 'client-1',
      room_id: roomId,
      host_node_id: alice.node_id,
      speaker_actor: 'alice',
      speaker_name: 'Alice',
      content: 'hello over the wire',
      reply_to_id: null,
      thread_root_id: null,
    },
  }
}

function hex(value: Uint8Array): string {
  return [...value].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

describe('wire identity and event signatures', () => {
  it('uses the exact fixed encryption-key binding message', () => {
    const message = getEncryptionKeyBindingMessage({
      node_id: 'im_ABCDEFGHIJKL',
      enc_public_key: 'A'.repeat(43),
      enc_key_epoch: 7,
    })
    expect(decoder.decode(message)).toBe(
      'im-proto-enc-bind-v1\nim_ABCDEFGHIJKL\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n7',
    )
  })

  it('binds generated identities and rejects an unrelated private signing key', async () => {
    expect(await isImNodeIdentityPublic(alice)).toBe(true)
    const malformed = { ...alice, private_key: bob.private_key }
    await expect(signEnvelope(postDraft(alice), malformed)).rejects.toThrow(/keys do not match/)

    const changed = { ...alice, enc_key_epoch: alice.enc_key_epoch + 1 }
    await expect(validateImNodeIdentityPublic(changed)).rejects.toThrow()
  })

  it('generates and validates event IDs separately from node IDs', async () => {
    const eventId = createPeerEventId()
    expect(eventId).toMatch(EVENT_ID_PATTERN)
    const signed = await signEnvelope(postDraft(alice, eventId), alice)
    expect(isPeerEnvelope(signed)).toBe(true)
    expect(isPeerEnvelope({ ...signed, event_id: alice.node_id })).toBe(false)
    expect(isPeerEnvelope({ ...signed, event_id: `${eventId.slice(0, -1)}B` })).toBe(false)
    const extended = { ...signed, unsigned_extension: 'not covered by the signature' }
    expect(isPeerEnvelope(extended)).toBe(false)
    expect(await verifyEnvelope(extended, alice, { nowMs: Date.parse(timestamp) })).toBe(false)
    const extendedDraft = { ...postDraft(alice), unsigned_extension: true }
    await expect(signEnvelope(extendedDraft, alice)).rejects.toThrow('invalid peer envelope draft')
  })

  it('requires strict ISO-8601 UTC text and signs that exact text', async () => {
    await expect(
      signEnvelope(postDraft(alice, createPeerEventId(), 'Jan 2, 2025'), alice),
    ).rejects.toThrow()
    await expect(
      signEnvelope(postDraft(alice, createPeerEventId(), '2025-02-30T03:04:05.000Z'), alice),
    ).rejects.toThrow()
    await expect(
      getHopRequestSigningText(alice.node_id, 'Jan 2, 2025', encoder.encode('abc')),
    ).rejects.toThrow()

    const fractionalTimestamp = '2025-01-02T03:04:05.000000123Z'
    const signed = await signEnvelope(
      postDraft(alice, createPeerEventId(), fractionalTimestamp),
      alice,
    )
    expect(await verifyEnvelope(signed, alice, { nowMs: Date.parse(timestamp) })).toBe(true)
    expect(
      await verifyEnvelope({ ...signed, timestamp: '2025-01-02T03:04:05.000Z' }, alice, {
        nowMs: Date.parse(timestamp),
      }),
    ).toBe(false)
  })

  it('keeps underspecified event payloads and local eviction notices extensible', async () => {
    for (const type of ['peer.room.read_cursor', 'peer.room.typing', 'peer.room.ping'] as const) {
      const draft: PeerEnvelopeDraft = {
        ...postDraft(alice),
        event_id: createPeerEventId(),
        type,
        payload: { future_extension: { value: 1 } },
      }
      expect(isPeerEnvelope(await signEnvelope(draft, alice))).toBe(true)
    }
    expect(isPeerHostEvictionNotice({ future_extension: true })).toBe(true)
    expect(isPeerHostEvictionNotice(null)).toBe(false)
  })

  it('verifies the 24-hour age and five-minute future-skew boundaries', async () => {
    const signed = await signEnvelope(postDraft(alice), alice)
    const base = Date.parse(timestamp)
    expect(await verifyEnvelope(signed, alice, { nowMs: base + 24 * 60 * 60 * 1000 })).toBe(true)
    expect(await verifyEnvelope(signed, alice, { nowMs: base + 24 * 60 * 60 * 1000 + 1 })).toBe(
      false,
    )
    expect(await verifyEnvelope(signed, alice, { nowMs: base - 5 * 60 * 1000 })).toBe(true)
    expect(await verifyEnvelope(signed, alice, { nowMs: base - 5 * 60 * 1000 - 1 })).toBe(false)
  })
})

describe('wire request authentication', () => {
  it('hashes the exact raw body into the request signature message', async () => {
    const body = encoder.encode('abc')
    const message = await getHopRequestSigningText(alice.node_id, timestamp, body)
    expect(message).toBe(
      `im-proto-hop-v1\n${alice.node_id}\n${timestamp}\nba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`,
    )
  })

  it('signs raw request bytes and enforces the replay window', async () => {
    const body = encoder.encode('{"request":"body"}')
    const signature = await signHopRequest(body, alice, timestamp)
    const nowMs = Date.parse(timestamp)
    expect(
      await verifyHopRequestSignature(body, alice.node_id, timestamp, signature, alice, { nowMs }),
    ).toBe(true)
    expect(
      await verifyHopRequestSignature(body, alice.node_id, timestamp, signature, alice, {
        nowMs: nowMs + 5 * 60 * 1000,
      }),
    ).toBe(true)
    expect(
      await verifyHopRequestSignature(body, alice.node_id, timestamp, signature, alice, {
        nowMs: nowMs + 5 * 60 * 1000 + 1,
      }),
    ).toBe(false)
    expect(
      await verifyHopRequestSignature(body, alice.node_id, timestamp, signature, alice, {
        nowMs,
        maxSkewMs: Number.NaN,
      }),
    ).toBe(false)
    expect(
      await verifyHopRequestSignature(
        encoder.encode('changed'),
        alice.node_id,
        timestamp,
        signature,
        alice,
        {
          nowMs,
        },
      ),
    ).toBe(false)
  })
})

describe('room-scoped direct message carriers', () => {
  const nowMs = Date.parse(timestamp)

  function dmDraft(payload: Partial<PeerDmPayload> = {}): PeerEnvelopeDraft<PeerDmPayload> {
    return {
      protocol_version: 1,
      event_id: createPeerEventId(),
      from_node_id: alice.node_id,
      timestamp,
      type: 'peer.dm',
      payload: {
        dm_id: 'test-dm',
        from_actor: 'alice',
        from_name: 'Alice',
        to_actor: 'bob',
        content: 'Hello, Bob',
        ...payload,
      },
    }
  }

  async function roomDm(content = 'Room DM text') {
    const inner = await signEnvelope(
      dmDraft({
        room_id: roomId,
        host_node_id: carol.node_id,
        to_node_id: bob.node_id,
        content,
      }),
      alice,
    )
    const frame = await createPeerRelayFrame(inner, [bob], {
      target_node_ids: [bob.node_id],
      priority: 'chat',
      hop_limit: 0,
      expires_at: nowMs + 30_000,
    })
    const payload: PeerRoomDmPayload = {
      phase: 'submit',
      room_id: roomId,
      host_node_id: carol.node_id,
      from_node_id: alice.node_id,
      from_actor: 'alice',
      to_node_id: bob.node_id,
      to_actor: 'bob',
      frame,
    }
    const draft: PeerEnvelopeDraft<PeerRoomDmPayload> = {
      protocol_version: 1,
      event_id: createPeerEventId(),
      from_node_id: alice.node_id,
      timestamp,
      type: 'peer.room.dm',
      payload,
    }
    return { draft, inner, frame }
  }

  it('validates both phases and preserves the inner envelope for its sole recipient', async () => {
    const { draft, inner, frame } = await roomDm()
    const submit = await signEnvelope(draft, alice)
    const delivery = await signEnvelope(
      {
        ...draft,
        from_node_id: carol.node_id,
        event_id: createPeerEventId(),
        payload: { ...draft.payload, phase: 'delivery' },
      },
      carol,
    )
    expect(isPeerEnvelope(submit)).toBe(true)
    expect(isPeerEnvelope(delivery)).toBe(true)
    expect(await verifyEnvelope(submit, alice, { nowMs })).toBe(true)
    expect(await verifyEnvelope(delivery, carol, { nowMs })).toBe(true)
    const context = getEnvelopeEncryptionContext(inner)
    expect(await decryptEnvelopeForRecipient(frame.encrypted, bob, context)).toEqual(inner)
    await expect(decryptEnvelopeForRecipient(frame.encrypted, carol, context)).rejects.toThrow()
  })

  it('requires one addressed chat frame with the original trace and an expiry', async () => {
    const { draft, frame } = await roomDm()
    const envelope = await signEnvelope(draft, alice)
    const recipient = frame.encrypted.recipients[0]!
    const malformed = [
      ['room', { room_id: 'other-room' }],
      ['origin', { origin_node_id: carol.node_id }],
      ['target', { target_node_ids: [carol.node_id] }],
      ['priority', { priority: 'control' }],
      ['hop limit', { hop_limit: 1 }],
      ['trace', { route_trace: [carol.node_id] }],
      ['trace length', { route_trace: [alice.node_id, carol.node_id] }],
      ['expiry', { expires_at: undefined }],
      [
        'wrapped recipient',
        {
          encrypted: { ...frame.encrypted, recipients: [{ ...recipient, node_id: carol.node_id }] },
        },
      ],
      [
        'wrapped recipient count',
        { encrypted: { ...frame.encrypted, recipients: [recipient, recipient] } },
      ],
    ] as const
    for (const [field, change] of malformed) {
      expect(
        isPeerEnvelope({
          ...envelope,
          payload: { ...draft.payload, frame: { ...frame, ...change } },
        }),
        field,
      ).toBe(false)
    }
    expect(isPeerEnvelope({ ...envelope, payload: { ...draft.payload, phase: 'ack' } })).toBe(false)
  })

  it('bounds encoded ciphertext and excludes extensions of the sealed frame', async () => {
    const { draft, frame } = await roomDm()
    const envelope = await signEnvelope(draft, alice)
    const { draft: oversized, frame: oversizedFrame } = await roomDm('a'.repeat(25_000))
    expect(oversizedFrame.encrypted.ciphertext.length).toBeGreaterThan(32 * 1024)
    await expect(signEnvelope(oversized, alice)).rejects.toThrow('invalid peer envelope draft')
    expect(
      isPeerEnvelope({
        ...envelope,
        payload: {
          ...draft.payload,
          frame: { ...frame, encrypted: { ...frame.encrypted, extension: 'extra' } },
        },
      }),
    ).toBe(false)
  })

  it('permits a recipient node only on named-room DMs and accepts older DMs', async () => {
    for (const payload of [
      {},
      { room_id: roomId },
      { room_id: roomId, host_node_id: carol.node_id },
    ]) {
      expect(isPeerEnvelope(await signEnvelope(dmDraft(payload), alice))).toBe(true)
    }
    const exact = { room_id: roomId, host_node_id: carol.node_id, to_node_id: bob.node_id }
    expect(isPeerEnvelope(await signEnvelope(dmDraft(exact), alice))).toBe(true)
    for (const payload of [
      { to_node_id: bob.node_id },
      { room_id: roomId, to_node_id: bob.node_id },
      { ...exact, to_node_id: 'invalid' },
    ]) {
      await expect(signEnvelope(dmDraft(payload), alice)).rejects.toThrow(
        'invalid peer envelope draft',
      )
    }
  })
})

describe('envelope encryption and relay frames', () => {
  it('round-trips only with the signed envelope event/origin/room context', async () => {
    const envelope = await signEnvelope(postDraft(alice), alice)
    const context = getEnvelopeEncryptionContext(envelope)
    await expect(
      createPeerRelayFrame(envelope, [alice, carol], {
        target_node_ids: [bob.node_id, carol.node_id],
        priority: 'chat',
        hop_limit: 4,
      }),
    ).rejects.toThrow('relay targets must match encrypted recipients')
    const frame = await createPeerRelayFrame(envelope, [bob, carol], {
      target_node_ids: [bob.node_id, carol.node_id],
      priority: 'chat',
      hop_limit: 4,
    })
    const encrypted = frame.encrypted

    expect(frame.event_id).toBe(envelope.event_id)
    expect(frame.origin_node_id).toBe(envelope.from_node_id)
    expect(Object.keys(encrypted).sort()).toEqual([
      'cipher',
      'ciphertext',
      'ephemeral_pub',
      'nonce',
      'recipients',
    ])
    expect(encrypted.recipients.map((recipient) => recipient.node_id)).toEqual([
      bob.node_id,
      carol.node_id,
    ])
    expect(await decryptEnvelopeForRecipient(encrypted, bob, context)).toEqual(envelope)
    const receiver = new ImNode({
      identity: bob,
      storage: new MemoryStorage(),
      transport: { sendFrame: async () => undefined },
    })
    await expect(receiver.receiveFrame(frame)).resolves.toMatchObject({ status: 'delivered' })

    await expect(
      decryptEnvelopeForRecipient(encrypted, bob, { ...context, event_id: createPeerEventId() }),
    ).rejects.toThrow()
    await expect(
      decryptEnvelopeForRecipient(encrypted, bob, { ...context, origin_node_id: carol.node_id }),
    ).rejects.toThrow()
    await expect(
      decryptEnvelopeForRecipient(encrypted, bob, { ...context, room_id: 'other-room' }),
    ).rejects.toThrow()

    expect(isPeerRelayFrame(frame)).toBe(true)
    expect(isPeerRelayFrame({ ...frame, target_node_ids: [alice.node_id, carol.node_id] })).toBe(
      false,
    )
    const bobRecipient = encrypted.recipients[0]!
    const bobAtAnotherEpoch = {
      ...bobRecipient,
      enc_key_epoch: bobRecipient.enc_key_epoch + 1,
    }
    expect(
      isPeerRelayFrame({
        ...frame,
        encrypted: { ...encrypted, recipients: [bobRecipient, bobAtAnotherEpoch] },
      }),
    ).toBe(false)
    expect(
      isPeerRelayFrame({
        ...frame,
        encrypted: {
          ...encrypted,
          recipients: [bobRecipient, bobAtAnotherEpoch, encrypted.recipients[1]!],
        },
      }),
    ).toBe(true)
    expect(isPeerRelayFrame({ ...frame, event_id: alice.node_id })).toBe(false)
  })

  it('filters branch recipients without mutating payloads or collapsing multiplicity', async () => {
    const envelope = await signEnvelope(postDraft(alice), alice)
    const encrypted = await encryptEnvelopeForRecipients(envelope, [alice, bob, carol])
    const duplicated = {
      ...encrypted,
      recipients: [...encrypted.recipients, { ...encrypted.recipients[1]! }],
    }
    const branch = stripRecipientsForBranch(duplicated, alice.node_id, [carol.node_id, bob.node_id])
    expect(branch.recipients.map((recipient) => recipient.node_id)).toEqual([
      bob.node_id,
      carol.node_id,
      bob.node_id,
    ])
    expect(duplicated.recipients).toHaveLength(4)
    expect(() => stripRecipientsForBranch(encrypted, alice.node_id, [])).toThrow()
  })
})

describe('host signatures', () => {
  it('binds an invite to the target actor, host and expiration', async () => {
    const issued = Date.parse(timestamp)
    const ticket = await signInviteTicket(
      {
        invite_id: 'inv_test',
        room_id: roomId,
        room_name: 'Design',
        room_kind: 'group',
        host: alice,
        inviter_node_id: alice.node_id,
        target_node_id: bob.node_id,
        target_actor: 'main',
        mode: 'opt_in',
        history_mode: 'all',
        issued_at: timestamp,
        expires_at: new Date(issued + 1000).toISOString(),
      },
      alice,
    )
    expect(ticket.host).not.toHaveProperty('private_key')
    expect(await verifyInviteTicket(ticket, issued)).toBe(true)
    expect(await verifyInviteTicket(ticket, issued + 1000)).toBe(false)
    expect(await verifyInviteTicket({ ...ticket, target_actor: 'sprite:a' }, issued)).toBe(false)
    expect(await verifyInviteTicket({ ...ticket, host: carol }, issued)).toBe(false)
  })
})

describe('identity export and attachments', () => {
  it('matches an independent scrypt test vector', async () => {
    const salt = Uint8Array.from({ length: 16 }, (_, index) => index)
    const key = await deriveIdentityExportKey('password', salt)
    expect(hex(key)).toBe('ea23095e981e22db97492de26a5e5c794ea8f8b400d1a28803c39199396134c5')
    key.fill(0)
  })

  it('exports and imports a key-pair-validated identity', async () => {
    const bundle = await exportEncryptedIdentity(alice, 'correct horse battery staple')
    const imported = await importEncryptedIdentity(bundle, 'correct horse battery staple')
    expect(imported.node_id).toBe(alice.node_id)
    expect(await isImNodeIdentityPublic(imported)).toBe(true)
    await expect(importEncryptedIdentity(bundle, 'wrong passphrase')).rejects.toThrow()
  })

  it('keeps attachment ciphertext outside the manifest and detects tampering', async () => {
    const clear = encoder.encode('chunked attachment bytes')
    const transfer = await encryptAttachmentChunks(clear, {
      filename: 'note.txt',
      mediaType: 'text/plain',
      chunkSize: 8,
    })
    expect(transfer.encrypted_chunks).toHaveLength(3)
    expect(transfer.manifest).not.toHaveProperty('encrypted_chunks')
    expect(transfer.manifest.chunks.every((descriptor) => !('ciphertext' in descriptor))).toBe(true)
    expect(await decryptAttachmentChunks(transfer)).toEqual(clear)

    const tampered = {
      ...transfer,
      encrypted_chunks: transfer.encrypted_chunks.map((chunk, index) =>
        index === 0 ? { ...chunk, ciphertext: `${chunk.ciphertext}A` } : chunk,
      ),
    }
    await expect(decryptAttachmentChunks(tampered)).rejects.toThrow()
  })
})

describe('address and A2A pairing', () => {
  it('requires an actor on canonical peer addresses and round-trips extensions', () => {
    expect(parseImAddress(`peer:${alice.node_id}:alice`)).toEqual({
      kind: 'peer',
      node_id: alice.node_id,
      actor: 'alice',
    })
    expect(() => parseImAddress(`peer:${alice.node_id}`)).toThrow()
    const spriteAddress = {
      kind: 'peer' as const,
      node_id: alice.node_id,
      actor: 'sprite:spr_1234567890',
    }
    expect(parseImAddress(formatImAddress(spriteAddress))).toEqual(spriteAddress)
    expect(parseImAddress(`peer:${alice.node_id}:alice:sprite:spr_123`)).toEqual({
      kind: 'peer',
      node_id: alice.node_id,
      actor: 'alice:sprite:spr_123',
    })
    expect(() => formatImAddress({ ...spriteAddress, actor: 'bad actor' })).toThrow()
    expect(parseImAddress(`node:${alice.node_id}`)).toEqual({
      kind: 'node',
      node_id: alice.node_id,
    })
    expect(parseImAddress('im:control')).toEqual({ kind: 'control' })
  })

  it('keeps exact room DM addresses canonical, round-trips Actor delimiters, and accepts legacy addresses', () => {
    const host = 'im_bbbbbbbbbbbb'
    const first = { node_id: 'im_aaaaaaaaaaaa', actor: 'main' }
    const second = { node_id: 'im_cccccccccccc', actor: 'sprite:分析/%' }
    const exact = `room_dm:planning@${host}:${first.node_id}:main:${second.node_id}:${encodeURIComponent(second.actor)}`
    const room = { kind: 'room_dm' as const, room_id: 'planning', host_node_id: host }
    expect(formatImAddress({ ...room, participants: [second, first] })).toBe(exact)
    expect(parseImAddress(exact)).toEqual({ ...room, participants: [first, second] })
    expect(parseImAddress(`room_dm:planning@${host}:main:reviewer`)).toEqual({
      ...room,
      actors: ['main', 'reviewer'],
    })
    for (const invalid of [
      exact.replace('main:', '%6Dain:'),
      exact.replace('main:', '%zz:'),
      exact.replace(first.node_id, 'bad-node'),
      `room_dm:planning@${host}:${first.node_id}:main:${first.node_id}:main`,
    ])
      expect(() => parseImAddress(invalid)).toThrow()
  })

  it('encodes the canonical A2A extension and pairing prefix', async () => {
    const card = await buildImA2aAgentCard({ identity: alice, name: 'Alice' })
    expect(card.capabilities.extensions?.[0]?.uri).toBe(IM_A2A_PEER_EXTENSION_URI)
    expect(JSON.stringify(card)).not.toContain(alice.private_key)
    expect(JSON.stringify(card)).not.toContain(alice.enc_private_key)
    const bundle = await encodePairingBundle(card, { note: 'paired' })
    expect(bundle.startsWith(IM_PAIRING_BUNDLE_PREFIX)).toBe(true)
    const decoded = await decodePairingBundle(bundle)
    expect(decoded.peerExtension?.node_id).toBe(alice.node_id)
    expect(decoded.note).toBe('paired')
  })

  it('encodes, decodes, and authenticates capability-token pairing invites and envelopes', async () => {
    const bobCard = await buildImA2aAgentCard({
      identity: bob,
      name: 'Bob',
      url: 'https://bob.example/a2a',
    })
    const aliceCard = await buildImA2aAgentCard({
      identity: alice,
      name: 'Alice',
      url: 'https://alice.example/a2a',
    })
    const tokenId = createPairingTokenId()
    const tokenSecret = createPairingSecret()
    expect(tokenId).toMatch(PAIR_TOKEN_ID_PATTERN)
    expect(tokenSecret).toMatch(PAIR_TOKEN_SECRET_PATTERN)

    const expiresAt = '2025-01-02T03:19:05.000Z'
    const code = await encodePairingInvite({
      card: bobCard,
      token_id: tokenId,
      token_secret: tokenSecret,
      expires_at: expiresAt,
    })
    expect(code.startsWith(IM_PAIRING_INVITE_PREFIX)).toBe(true)
    expect(isPairingInviteCode(code)).toBe(true)
    expect(isPairingInviteCode(await encodePairingBundle(bobCard))).toBe(false)

    const decoded = await decodePairingInvite(code)
    expect(decoded.token_id).toBe(tokenId)
    expect(decoded.token_secret).toBe(tokenSecret)
    expect(decoded.expires_at).toBe(expiresAt)
    expect(decoded.peerExtension.node_id).toBe(bob.node_id)

    await expect(decodePairingInvite(await encodePairingBundle(bobCard))).rejects.toThrow()
    await expect(decodePairingInvite(`${IM_PAIRING_INVITE_PREFIX}invalid`)).rejects.toThrow()
    await expect(
      decodePairingInvite(`${IM_PAIRING_INVITE_PREFIX}${'A'.repeat(20_000)}`),
    ).rejects.toThrow()

    const hopKey = await derivePairingHopKey(tokenId, tokenSecret)
    const verifier = await hashPairingSecret(tokenId, tokenSecret)
    expect(await verifyPairingSecretHash(tokenId, tokenSecret, verifier)).toBe(true)
    expect(await verifyPairingSecretHash(tokenId, createPairingSecret(), verifier)).toBe(false)

    const rawBody = encoder.encode('{"pair":"frame"}')
    const nowMs = Date.parse(timestamp)
    const proof = await signPairingHopProof(rawBody, tokenId, alice.node_id, timestamp, hopKey)
    expect(
      await verifyPairingHopProof(rawBody, tokenId, alice.node_id, timestamp, proof, hopKey, {
        nowMs,
      }),
    ).toBe(true)
    expect(
      await verifyPairingHopProof(
        encoder.encode('{"pair":"tampered"}'),
        tokenId,
        alice.node_id,
        timestamp,
        proof,
        hopKey,
        { nowMs },
      ),
    ).toBe(false)
    expect(
      await verifyPairingHopProof(rawBody, tokenId, alice.node_id, timestamp, proof, hopKey, {
        nowMs: nowMs + 5 * 60 * 1000 + 1,
      }),
    ).toBe(false)
    expect(
      await verifyPairingHopProof(rawBody, tokenId, carol.node_id, timestamp, proof, hopKey, {
        nowMs,
      }),
    ).toBe(false)

    const requestPayload: PeerPairRequestPayload = {
      request_id: 'req-1',
      token_id: tokenId,
      token_secret: tokenSecret,
      requester_card: aliceCard,
      note: 'Hi Bob, this is Alice',
    }
    const reqEnv = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: alice.node_id,
        timestamp,
        type: 'peer.pair.request',
        payload: requestPayload,
      },
      alice,
    )
    expect(isPeerEnvelope(reqEnv)).toBe(true)
    expect(await verifyEnvelope(reqEnv, alice, { nowMs })).toBe(true)

    await expect(
      signEnvelope(
        {
          protocol_version: 1,
          event_id: createPeerEventId(),
          from_node_id: alice.node_id,
          timestamp,
          type: 'peer.pair.request',
          payload: { ...requestPayload, note: 'x'.repeat(MAX_PAIRING_NOTE_LENGTH + 1) },
        },
        alice,
      ),
    ).rejects.toThrow()

    const resultPayload: PeerPairResultPayload = {
      request_id: 'req-1',
      token_id: tokenId,
      decision: 'accepted',
      responder_card: bobCard,
    }
    const resEnv = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: bob.node_id,
        timestamp,
        type: 'peer.pair.result',
        payload: resultPayload,
      },
      bob,
    )
    expect(isPeerEnvelope(resEnv)).toBe(true)
    expect(await verifyEnvelope(resEnv, bob, { nowMs })).toBe(true)
  })

  it('preserves outbound_only reachability and verifies domain-separated stream signatures', async () => {
    const natNode = await createImNodeIdentity({
      capabilities: { participant: true, relay: false, host: false },
      reachability: 'outbound_only',
      endpoints: [],
      actors: ['default'],
    })
    expect(publicImIdentity(natNode).reachability).toBe('outbound_only')
    const validated = await validateImNodeIdentityPublic(publicImIdentity(natNode))
    expect(validated.reachability).toBe('outbound_only')
    await expect(
      validateImNodeIdentityPublic({ ...publicImIdentity(natNode), reachability: 'bogus' }),
    ).rejects.toThrow()

    const card = await buildImA2aAgentCard({
      identity: publicImIdentity(natNode),
      name: 'NAT Laptop',
      url: '',
    })
    const ext = await extractImA2aPeerExtension(card)
    expect(ext?.reachability).toBe('outbound_only')

    const nowMs = Date.parse(timestamp)
    const emptyBody = new Uint8Array(0)
    const streamSig = await signStreamRequest('GET', '/a2a/stream', emptyBody, natNode, timestamp)
    expect(
      await verifyStreamRequestSignature(
        'GET',
        '/a2a/stream',
        emptyBody,
        natNode.node_id,
        timestamp,
        streamSig,
        natNode,
        { nowMs },
      ),
    ).toBe(true)
    // Cross-method / cross-path / replay window / body tamper checks fail closed.
    expect(
      await verifyStreamRequestSignature(
        'POST',
        '/a2a/stream',
        emptyBody,
        natNode.node_id,
        timestamp,
        streamSig,
        natNode,
        { nowMs },
      ),
    ).toBe(false)
    expect(
      await verifyStreamRequestSignature(
        'GET',
        '/a2a/ack',
        emptyBody,
        natNode.node_id,
        timestamp,
        streamSig,
        natNode,
        { nowMs },
      ),
    ).toBe(false)
    expect(
      await verifyStreamRequestSignature(
        'GET',
        '/a2a/stream',
        emptyBody,
        natNode.node_id,
        timestamp,
        streamSig,
        natNode,
        { nowMs: nowMs + 6 * 60_000 },
      ),
    ).toBe(false)

    const ackBody = encoder.encode('{"event_ids":["evt_1"]}')
    const ackSig = await signStreamRequest('POST', '/a2a/ack', ackBody, natNode, timestamp)
    expect(
      await verifyStreamRequestSignature(
        'POST',
        '/a2a/ack',
        ackBody,
        natNode.node_id,
        timestamp,
        ackSig,
        natNode,
        { nowMs },
      ),
    ).toBe(true)
    expect(
      await verifyStreamRequestSignature(
        'POST',
        '/a2a/ack',
        encoder.encode('{"event_ids":["evt_2"]}'),
        natNode.node_id,
        timestamp,
        ackSig,
        natNode,
        { nowMs },
      ),
    ).toBe(false)
  })
})
