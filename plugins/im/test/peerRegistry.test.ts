import { MemoryStorage } from '@virtualbeings/im-proto/storage'
import {
  buildImA2aAgentCard,
  createImNodeIdentity,
  encodePairingBundle,
  getEncryptionKeyBindingMessage,
  IM_ROOM_DM_EXTENSION_URI,
  publicImIdentity,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
} from '@virtualbeings/im-proto/wire'
import { describe, expect, it } from 'vitest'
import { PeerRegistry } from '@coworker/im-runtime'

async function setup() {
  const local = await createImNodeIdentity()
  const remote = await createImNodeIdentity({ actors: ['main'] })
  const identity = publicImIdentity(remote)
  const storage = new MemoryStorage()
  const open = () => new PeerRegistry(storage, local.node_id, () => true)
  return { registry: open(), open, storage, remote, identity, nodeId: identity.node_id }
}

async function code(
  identity: ImNodeIdentityPublic,
  supportsRoomDm = true,
  url = 'https://example.test/a2a',
) {
  const card = await buildImA2aAgentCard({ identity, name: 'Test peer', url })
  if (supportsRoomDm) {
    card.capabilities?.extensions?.push({ uri: IM_ROOM_DM_EXTENSION_URI, required: false })
  }
  return encodePairingBundle(card)
}

async function withEncryptionEpoch(
  signer: ImNodeIdentity,
  epoch: number,
  encKey = signer.enc_public_key,
) {
  const next = { ...publicImIdentity(signer), enc_key_epoch: epoch, enc_public_key: encKey }
  const key = await crypto.subtle.importKey(
    'pkcs8',
    Uint8Array.from(Buffer.from(signer.private_key, 'base64url')),
    'Ed25519',
    false,
    ['sign'],
  )
  next.enc_key_binding = Buffer.from(
    await crypto.subtle.sign('Ed25519', key, Uint8Array.from(getEncryptionKeyBindingMessage(next))),
  ).toString('base64url')
  return next
}

describe('PeerRegistry explicit room DM pairing', () => {
  it('uses the pairing card capability and preserves local settings through refresh', async () => {
    const { registry, open, identity, nodeId } = await setup()
    await registry.addCode(await code(identity, false))
    expect(await registry.getRoomDmPeer(nodeId)).toBeUndefined()
    expect(await registry.getExplicit(nodeId)).toMatchObject({ node_id: nodeId })
    const endpoint = 'https://local-override.test/a2a'
    const relay_url = 'https://relay.test/direct'
    const relay_token = 'local-test-token'
    await registry.update(nodeId, {
      enabled: false,
      allow_relay: false,
      endpoint,
      relay_url,
      relay_token,
    })
    const result = await registry.addCode(await code(identity, true, 'https://new.test/a2a'))
    expect(result).toMatchObject({
      enabled: false,
      allow_relay: false,
      endpoint,
      relay_url,
      room_dm: true,
    })
    expect(result).not.toHaveProperty('relay_token')
    expect(result).not.toHaveProperty('explicit_pairing')
    expect(await registry.getRoomDmPeer(nodeId)).toBeUndefined()
    const reopened = open()
    expect(await reopened.outboundConfig(nodeId)).toMatchObject({ relayToken: relay_token })
    await reopened.update(nodeId, { enabled: true })
    expect(await reopened.getRoomDmPeer(nodeId)).toMatchObject({ node_id: nodeId, room_dm: true })
    await reopened.addCode(await code(identity, false))
    expect(await reopened.getRoomDmPeer(nodeId)).toBeUndefined()
    expect(await reopened.getExplicit(nodeId)).toMatchObject({ node_id: nodeId, endpoint })
  })

  it('refreshes advertised endpoints and preserves an existing pairing when room identity is observed', async () => {
    const { registry, identity, nodeId } = await setup()
    await registry.addCode(await code(identity))
    const url = 'https://moved.test/a2a'
    await registry.addCode(await code(identity, true, url))
    await registry.add({ ...identity, actors: ['room-only'] }, '', undefined, 'legacy-room-host')
    expect(await registry.getRoomDmPeer(nodeId)).toMatchObject({ endpoint: url, actors: ['main'] })
  })

  it('requires re-import before granting routing authority for unproven legacy records', async () => {
    const { registry, storage, identity, nodeId } = await setup()
    await storage.set(`im:peer:${nodeId}`, {
      ...identity,
      name: nodeId,
      display_name: nodeId,
      enabled: true,
      allow_relay: true,
      paired: true,
      online: false,
      via_node_id: 'legacy-room-host',
      updated_at: new Date().toISOString(),
      room_dm: true,
      endpoint: 'https://old-config.test/a2a',
    })
    // Even editing the legacy route marker cannot establish explicit pairing.
    await registry.update(nodeId, { via_node_id: undefined })
    expect(await registry.getExplicit(nodeId)).toBeUndefined()
    expect(await registry.getRoomDmPeer(nodeId)).toBeUndefined()
    await registry.add(identity)
    expect(await registry.getExplicit(nodeId)).toBeDefined()
    expect(await registry.getRoomDmPeer(nodeId)).toBeUndefined()
    await registry.addCode(await code(identity))
    expect(await registry.getRoomDmPeer(nodeId)).toMatchObject({
      endpoint: 'https://old-config.test/a2a',
      room_dm: true,
    })
  })

  it('supports programmatic imports and prevents the via parameter from granting routing authority', async () => {
    const { registry, identity, nodeId } = await setup()
    const observed = await registry.add(identity, '', undefined, 'legacy-room-host')
    expect(observed).toMatchObject({ paired: false, allow_relay: false })
    expect(await registry.getExplicit(nodeId)).toBeUndefined()
    await registry.add(identity, 'Explicit programmatic peer')
    expect(await registry.getExplicit(nodeId)).toMatchObject({ paired: true })
    expect(await registry.getRoomDmPeer(nodeId)).toBeUndefined()
    await registry.add(identity, '', undefined, { room_dm: true })
    expect(await registry.getRoomDmPeer(nodeId)).toMatchObject({ node_id: nodeId, room_dm: true })
    expect(await registry.remove(nodeId)).toBe(true)
    expect(await registry.getRoomDmPeer(nodeId)).toBeUndefined()
  })

  it('keeps local settings when an import and edits run concurrently', async () => {
    const { registry, open, identity, nodeId } = await setup()
    await registry.addCode(await code(identity, false))
    const updatedCode = await code(identity)
    await Promise.all([
      registry.addCode(updatedCode),
      registry.markVerified(nodeId),
      registry.update(nodeId, { enabled: false, relay_token: 'local-token' }),
      registry.list(),
    ])
    expect(await open().outboundConfig(nodeId)).toMatchObject({
      peer: { room_dm: true, enabled: false, online: true },
      relayToken: 'local-token',
    })
    expect(await registry.getRoomDmPeer(nodeId)).toBeUndefined()
  })

  it('accepts a rotated key and rejects rollback or key replacement at the same epoch', async () => {
    const { registry, remote, identity, nodeId } = await setup()
    const anotherKey = (await createImNodeIdentity()).enc_public_key
    const rotated = await withEncryptionEpoch(remote, 2, anotherKey)
    const conflicting = await withEncryptionEpoch(remote, 2)
    await registry.addCode(await code(identity))
    await registry.addCode(await code(rotated))
    await expect(registry.addCode(await code(identity))).rejects.toThrow(
      'incompatible peer identity',
    )
    await expect(registry.addCode(await code(conflicting))).rejects.toThrow(
      'incompatible peer identity',
    )
    expect(await registry.getRoomDmPeer(nodeId)).toMatchObject({
      enc_key_epoch: 2,
      enc_public_key: anotherKey,
    })
  })
})
