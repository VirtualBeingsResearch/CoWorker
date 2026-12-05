import { afterEach, describe, expect, it } from 'vitest'
import {
  AnalyticsStore,
  AttentionRouter,
  CommunicationTokenRegistry,
  HeuristicAttentionScorer,
  MailboxStore,
  PeerManager,
  RoomAttachmentStore,
  RoomManager,
  buildCoworkerAgentCard,
  encodePairingBundle,
  loadOrCreateNodeIdentity,
  tr,
  type NodeIdentity,
  type RoomRecord,
} from '@coworker/core'
import { createHarness, mountApp, type Harness } from './helpers/runtimeHarness.js'

const COMM = {
  authorization: 'Bearer comm-tok',
  'content-type': 'application/json',
}
const ADMIN = {
  authorization: 'Bearer adm-tok',
  'content-type': 'application/json',
}

const cleanups: Array<() => Promise<void> | void> = []
const apps = new Map<string, ReturnType<typeof mountApp>>()

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  apps.clear()
})

interface Fixture {
  label: string
  harness: Harness
  mailbox: MailboxStore
  router: AttentionRouter
  attachments: RoomAttachmentStore
  analytics: AnalyticsStore
  identity: NodeIdentity
  peers: PeerManager
  rooms: RoomManager
  app: ReturnType<typeof mountApp>
  endpoint: string
}

async function bootNode(label: string): Promise<Fixture> {
  const tokens = new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: true })
  const harness = await createHarness({ adminToken: 'adm-tok', tokens })
  const mailbox = new MailboxStore({ dataDir: harness.config.dataDir })
  const router = new AttentionRouter({ mailbox, digestWindowMs: 600_000 })
  const mainScorer = new HeuristicAttentionScorer({
    ownerId: 'main',
    dataDir: harness.config.dataDir,
  })
  router.registerOwner({
    ownerId: 'main',
    shortTerm: harness.runtime.shortTerm,
    inbox: harness.runtime.inboxWatcher,
    scorer: mainScorer,
    getIsSleeping: () => harness.runtime.state.is_sleeping,
  })
  const attachments = new RoomAttachmentStore({ dataDir: harness.config.dataDir })
  const analytics = new AnalyticsStore({ dataDir: harness.config.dataDir })
  const identity = loadOrCreateNodeIdentity(harness.config.dataDir)
  const endpoint = `https://node-${label}.example`
  let roomsRef: RoomManager | null = null
  const peers = new PeerManager({
    dataDir: harness.config.dataDir,
    identity,
    mailbox,
    router,
    analytics,
    rooms: () => roomsRef,
    getMainDisplayName: () => `Node ${label}`,
    listSprites: () => [{ id: 'spr_a', name: 'Sprite A', status: 'active' }],
    getLocalEndpoints: () => ({ direct_urls: [endpoint] }),
    sendHttp: async (peer, requestPath, init) => {
      const target = apps.get(peer.node_id)
      if (!target) throw new Error(`node ${peer.node_id} is offline`)
      const response = await target.request(requestPath, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
      })
      return { status: response.status, text: await response.text() }
    },
  })
  const rooms = new RoomManager({
    dataDir: harness.config.dataDir,
    mailbox,
    router,
    hostNodeId: identity.node_id,
    attachments,
    analytics,
    onRoomMigrated: async (room, tombstone) => {
      await peers.broadcastRoomMigrated(room, tombstone)
    },
  })
  roomsRef = rooms
  const app = mountApp(harness, {
    mailbox,
    attentionRouter: router,
    rooms,
    roomAttachments: attachments,
    analytics,
    nodeIdentity: identity,
    peers,
    adminToken: 'adm-tok',
  })
  apps.set(identity.node_id, app)
  cleanups.push(() => {
    peers.close()
    router.shutdown()
    attachments.close()
    analytics.close()
    mailbox.close()
    apps.delete(identity.node_id)
    harness.close()
  })
  return {
    label,
    harness,
    mailbox,
    router,
    attachments,
    analytics,
    identity,
    peers,
    rooms,
    app,
    endpoint,
  }
}

function cardBundle(identity: NodeIdentity, name: string, endpoint: string): string {
  return encodePairingBundle(
    buildCoworkerAgentCard({
      identity,
      displayName: name,
      version: '1.0.0',
      directUrls: [endpoint],
      includePeerActors: true,
    }),
  )
}

function pairNodes(a: Fixture, b: Fixture): void {
  a.peers.upsertPeerFromCard({
    cardOrBundle: cardBundle(b.identity, `Node ${b.label}`, b.endpoint),
  })
  b.peers.upsertPeerFromCard({
    cardOrBundle: cardBundle(a.identity, `Node ${a.label}`, a.endpoint),
  })
}

async function createMigrationRoom(
  a: Fixture,
  b: Fixture,
  id = 'http-migration',
): Promise<RoomRecord> {
  const response = await a.app.request('/api/rooms', {
    method: 'POST',
    headers: COMM,
    body: JSON.stringify({
      id,
      name: 'HTTP Migration Room',
      read_receipts_enabled: true,
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
        { id: 'main', kind: 'main', display_name: 'Node A Main' },
        {
          id: `main@${b.identity.node_id}`,
          kind: 'peer',
          display_name: 'Node B Main',
          node_id: b.identity.node_id,
          remote_actor: 'main',
        },
      ],
    }),
  })
  expect(response.status).toBe(201)
  return (await response.json()) as RoomRecord
}

async function uploadAttachment(
  fixture: Fixture,
  roomId: string,
  data: Buffer,
  options: {
    filename?: string
    attachmentId?: string
    messageSeq?: number | null
    createdAt?: string
  } = {},
): Promise<Record<string, unknown>> {
  const init = await fixture.app.request(`/api/rooms/${roomId}/attachments/init`, {
    method: 'POST',
    headers: COMM,
    body: JSON.stringify({
      filename: options.filename ?? 'migrated.bin',
      media_type: 'application/octet-stream',
      expected_size: data.byteLength,
      caller_id: 'alice',
      ...(options.attachmentId ? { attachment_id: options.attachmentId } : {}),
      ...(options.messageSeq !== undefined ? { message_seq: options.messageSeq } : {}),
      ...(options.createdAt ? { created_at: options.createdAt } : {}),
    }),
  })
  expect(init.status).toBe(201)
  const upload = (await init.json()) as Record<string, unknown>
  const uploadId = String(upload['upload_id'])
  const split = Math.max(1, Math.floor(data.byteLength / 2))
  const chunkOne = await fixture.app.request(`/api/rooms/${roomId}/attachments/${uploadId}/chunk`, {
    method: 'PUT',
    headers: { ...COMM, 'x-upload-offset': '0' },
    body: data.subarray(0, split),
  })
  expect(chunkOne.status).toBe(200)
  const chunkTwo = await fixture.app.request(`/api/rooms/${roomId}/attachments/${uploadId}/chunk`, {
    method: 'PUT',
    headers: { ...COMM, 'x-upload-offset': String(split) },
    body: data.subarray(split),
  })
  expect(chunkTwo.status).toBe(200)
  const completed = await fixture.app.request(
    `/api/rooms/${roomId}/attachments/${uploadId}/complete`,
    { method: 'POST', headers: COMM },
  )
  expect(completed.status).toBe(201)
  return (await completed.json()) as Record<string, unknown>
}

describe('Room host migration HTTP flow', () => {
  it('exports/imports, migrates attachments, redirects writes, and asks a third peer', async () => {
    const a = await bootNode('a')
    const b = await bootNode('b')
    const c = await bootNode('c')
    pairNodes(a, b)
    pairNodes(a, c)

    const room = await createMigrationRoom(a, b)
    const data = Buffer.from('server-side streaming attachment for migration')
    const sourceAttachment = await uploadAttachment(a, room.id, data)

    const posted = await a.app.request(`/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        sender_id: 'alice',
        content: 'message with attachment',
        attachments: [{ attachment_id: sourceAttachment['attachment_id'] }],
      }),
    })
    expect(posted.status).toBe(201)
    await a.app.request(`/api/rooms/${room.id}/read`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'alice', up_to_seq: 1 }),
    })

    const snapshotResponse = await a.app.request(`/api/rooms/${room.id}/snapshot?caller_id=alice`, {
      headers: COMM,
    })
    expect(snapshotResponse.status).toBe(200)
    const snapshot = (await snapshotResponse.json()) as Record<string, unknown>
    expect(snapshot['snapshot_version']).toBe(1)
    expect((snapshot['messages'] as unknown[]).length).toBe(1)
    const snapshotAttachments = snapshot['attachments'] as Array<Record<string, unknown>>
    expect(snapshotAttachments).toHaveLength(1)
    expect(snapshotAttachments[0]!['message_seq']).toBe(1)
    const sourceCreatedAt = String(snapshotAttachments[0]!['created_at'])

    const targetRoomId = 'http-migrated'
    const imported = await b.app.request('/api/rooms/import', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        snapshot,
        new_room_id: targetRoomId,
        new_host_node_id: b.identity.node_id,
      }),
    })
    expect(imported.status).toBe(201)
    const importResult = (await imported.json()) as Record<string, unknown>
    expect(importResult['imported_messages']).toBe(1)
    expect(importResult['skipped_messages']).toBe(0)
    const pending = importResult['pending_attachments'] as Array<Record<string, unknown>>
    expect(pending.map((item) => item['attachment_id'])).toEqual([
      sourceAttachment['attachment_id'],
    ])
    const migratedRoom = importResult['room'] as Record<string, unknown>
    expect(migratedRoom['host_node_id']).toBe(b.identity.node_id)
    expect(migratedRoom['migrated_to']).toBeNull()

    const migratedAttachment = await uploadAttachment(b, targetRoomId, data, {
      attachmentId: String(sourceAttachment['attachment_id']),
      messageSeq: Number(snapshotAttachments[0]!['message_seq']),
      createdAt: sourceCreatedAt,
    })
    expect(migratedAttachment['attachment_id']).toBe(sourceAttachment['attachment_id'])
    expect(migratedAttachment['message_seq']).toBe(1)
    expect(migratedAttachment['created_at']).toBe(sourceCreatedAt)
    expect(
      b.attachments.hasAttachment(targetRoomId, String(sourceAttachment['attachment_id'])),
    ).toBe(true)

    const reimported = await b.app.request('/api/rooms/import', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        snapshot,
        new_room_id: targetRoomId,
        new_host_node_id: b.identity.node_id,
      }),
    })
    expect(reimported.status).toBe(201)
    const reimportResult = (await reimported.json()) as Record<string, unknown>
    expect(reimportResult['skipped_messages']).toBe(1)
    expect(reimportResult['pending_attachments']).toEqual([])
    const bSnapshotResponse = await b.app.request(
      `/api/rooms/${targetRoomId}/snapshot?caller_id=alice`,
      { headers: COMM },
    )
    const bSnapshot = (await bSnapshotResponse.json()) as Record<string, unknown>
    const bMessages = bSnapshot['messages'] as Array<Record<string, unknown>>
    expect(bMessages).toHaveLength(1)
    expect(bMessages[0]!['seq']).toBe(1)
    expect(
      (bMessages[0]!['attachments'] as Array<Record<string, unknown>>)[0]!['attachment_id'],
    ).toBe(sourceAttachment['attachment_id'])

    const preflight = await a.app.request(`/api/rooms/${room.id}/migrate/preflight`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        target_host_node_id: b.identity.node_id,
        target_endpoints: [b.endpoint],
        target_peer_node_ids: [a.identity.node_id],
        owned_node_ids: [a.identity.node_id],
      }),
    })
    expect(preflight.status).toBe(200)
    const report = (await preflight.json()) as Record<string, unknown>
    expect(report['status']).toBe('green')
    expect(
      (report['participants'] as Array<Record<string, unknown>>).every(
        (item) => item['status'] === 'reachable',
      ),
    ).toBe(true)

    // C is a third-party peer that joined the room but is not listed as a
    // member, so it never receives the direct tombstone broadcast.
    const invite = await a.peers.sendRoomInvite({
      targetNodeId: c.identity.node_id,
      targetActor: 'user',
      room: a.rooms.getRoom(room.id)!,
    })
    expect(invite.result.delivered).toBe(true)
    const cInvites = (await (
      await c.app.request('/api/peer/invites', { headers: COMM })
    ).json()) as Record<string, unknown>
    const cInvite = (cInvites['invites'] as Array<Record<string, unknown>>)[0]!
    const cAcceptInvite = await c.app.request(
      `/api/peer/invites/${String(cInvite['invite_id'])}/accept`,
      { method: 'POST', headers: COMM },
    )
    expect(cAcceptInvite.status).toBe(200)
    expect(c.peers.isJoinedRemoteRoom(room.id, a.identity.node_id)).toBe(true)

    const marked = await a.app.request(`/api/rooms/${room.id}/migrate/mark-migrated`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        new_host_node_id: b.identity.node_id,
        new_host_name: 'Node B',
        new_room_id: targetRoomId,
        new_host_endpoints: [b.endpoint],
        address_mappings: [{ from: b.endpoint, to: 'https://node-b-mapped.example' }],
        reason: 'planned host migration',
        caller_id: 'alice',
      }),
    })
    expect(marked.status).toBe(200)
    const markedBody = (await marked.json()) as Record<string, unknown>
    const tombstone = markedBody['tombstone'] as Record<string, unknown>
    expect(tombstone).toMatchObject({
      new_host_node_id: b.identity.node_id,
      new_room_id: targetRoomId,
      migrated_by: 'alice',
    })
    expect((markedBody['room'] as Record<string, unknown>)['migrated_to']).toEqual(tombstone)

    const writeMessage = await a.app.request(`/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ sender_id: 'alice', content: 'blocked write' }),
    })
    expect(writeMessage.status).toBe(410)
    const writeBody = (await writeMessage.json()) as Record<string, unknown>
    expect(writeBody['code']).toBe('room_migrated')
    expect(writeBody['detail']).toBe(
      tr('room.migrated_read_only', { id: room.id, target: 'Node B' }),
    )
    expect((writeBody['migrated_to'] as Record<string, unknown>)['new_room_id']).toBe(targetRoomId)

    const patch = await a.app.request(`/api/rooms/${room.id}`, {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ name: 'blocked rename' }),
    })
    expect(patch.status).toBe(410)

    for (const [method, suffix] of [
      ['DELETE', ''],
      ['POST', '/messages'],
      ['PATCH', '/messages/missing'],
      ['POST', '/messages/missing/recall'],
      ['POST', '/messages/missing/reactions'],
      ['POST', '/members/invite'],
      ['POST', '/members/missing/kick'],
      ['PATCH', '/members/missing/role'],
      ['POST', '/leave'],
      ['POST', '/transfer-owner'],
      ['PUT', '/announcement'],
      ['DELETE', '/announcement'],
      ['POST', '/board'],
      ['DELETE', '/board/missing'],
      ['POST', '/forward'],
      ['POST', '/member-dm'],
      ['POST', '/attachments/init'],
      ['PUT', '/attachments/missing/chunk'],
      ['POST', '/attachments/missing/complete'],
      ['POST', '/attachments/prune'],
      ['POST', '/typing'],
      ['POST', '/read'],
      ['POST', '/migrate/mark-migrated'],
    ] as const) {
      const path = `/api/rooms/${room.id}${suffix}`
      const denied = await a.app.request(path, { method, body: '{' })
      expect(denied.status, `${method} ${suffix} requires authentication`).toBe(401)
      const redirected = await a.app.request(path, { method, headers: COMM, body: '{' })
      expect(redirected.status, `${method} ${suffix}`).toBe(410)
      expect(await redirected.json()).toMatchObject({
        code: 'room_migrated',
        migrated_to: tombstone,
      })
    }

    // Reads and the export keep serving the tombstone.
    const messages = await a.app.request(`/api/rooms/${room.id}/messages`, { headers: COMM })
    expect(messages.status).toBe(200)
    expect(((await messages.json()) as Record<string, unknown>)['room_id']).toBe(room.id)
    const readSnapshot = await a.app.request(`/api/rooms/${room.id}/snapshot?caller_id=alice`, {
      headers: COMM,
    })
    expect(readSnapshot.status).toBe(200)
    const operations = await a.app.request(`/api/rooms/${room.id}/operations?caller_id=alice`, {
      headers: COMM,
    })
    expect(operations.status).toBe(200)
    const operationBody = (await operations.json()) as Record<string, unknown>
    expect(operationBody['operations']).toEqual([])
    expect((operationBody['migrated_to'] as Record<string, unknown>)['new_room_id']).toBe(
      targetRoomId,
    )

    const download = await a.app.request(
      `/api/rooms/${room.id}/attachments/${String(sourceAttachment['attachment_id'])}`,
      { headers: COMM },
    )
    expect(download.status).toBe(200)
    expect(Buffer.from(await download.arrayBuffer()).equals(data)).toBe(true)

    // Third-party consent: C does not auto-trust B until it explicitly accepts.
    const requestResponse = await a.app.request(
      `/api/rooms/${room.id}/migrate/request-peer-trust`,
      {
        method: 'POST',
        headers: COMM,
        body: JSON.stringify({
          target_peer_node_id: c.identity.node_id,
          new_host_node_id: b.identity.node_id,
          new_host_name: 'Node B',
          new_host_card_bundle: cardBundle(b.identity, 'Node B', b.endpoint),
          new_host_endpoints: [b.endpoint],
          address_mappings: [{ from: b.endpoint, to: 'https://node-b-mapped.example' }],
          requester_name: 'Node A',
        }),
      },
    )
    expect(requestResponse.status).toBe(202)
    expect(c.peers.getPeer(b.identity.node_id)).toBeNull()

    const requestsResponse = await c.app.request('/api/peer/migration-requests', {
      headers: COMM,
    })
    expect(requestsResponse.status).toBe(200)
    const requests = ((await requestsResponse.json()) as Record<string, unknown>)[
      'requests'
    ] as Array<Record<string, unknown>>
    expect(requests).toHaveLength(1)
    expect(requests[0]!['status']).toBe('pending')
    expect(requests[0]!['old_host_node_id']).toBe(a.identity.node_id)

    const accepted = await c.app.request(
      `/api/peer/migration-requests/${String(requests[0]!['request_id'])}/accept`,
      { method: 'POST', headers: COMM },
    )
    expect(accepted.status).toBe(200)
    const acceptedBody = (await accepted.json()) as Record<string, unknown>
    expect((acceptedBody['request'] as Record<string, unknown>)['status']).toBe('accepted')
    expect((acceptedBody['peer'] as Record<string, unknown>)['node_id']).toBe(b.identity.node_id)
    expect(c.peers.getPeer(b.identity.node_id)?.endpoints.direct_urls).toContain(
      'https://node-b-mapped.example',
    )
    expect(c.peers.isJoinedRemoteRoom(room.id, a.identity.node_id)).toBe(false)
    expect(c.peers.isJoinedRemoteRoom(room.id, b.identity.node_id)).toBe(true)

    // A second request can be declined without touching C's roster.
    const secondRequest = await a.app.request(`/api/rooms/${room.id}/migrate/request-peer-trust`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        target_peer_node_id: c.identity.node_id,
        new_host_node_id: b.identity.node_id,
        new_host_card_bundle: cardBundle(b.identity, 'Node B', b.endpoint),
        new_host_endpoints: [b.endpoint],
      }),
    })
    expect(secondRequest.status).toBe(202)
    const afterSecond = (await (
      await c.app.request('/api/peer/migration-requests', { headers: COMM })
    ).json()) as Record<string, unknown>
    const pendingSecond = (afterSecond['requests'] as Array<Record<string, unknown>>).find(
      (item) => item['status'] === 'pending',
    )!
    const declined = await c.app.request(
      `/api/peer/migration-requests/${String(pendingSecond['request_id'])}/decline`,
      { method: 'POST', headers: COMM },
    )
    expect(declined.status).toBe(200)
    expect(((await declined.json()) as Record<string, unknown>)['request']).toMatchObject({
      status: 'declined',
    })
    expect(c.peers.getPeer(b.identity.node_id)).not.toBeNull()

    // Admin token is also accepted on the migration surface.
    const adminSnapshot = await a.app.request(`/api/rooms/${room.id}/snapshot`, {
      headers: ADMIN,
    })
    expect(adminSnapshot.status).toBe(200)
    expect((await a.app.request('/api/peer/migration-requests')).status).toBe(401)
    expect(
      (
        await a.app.request('/api/admin/peers', {
          headers: ADMIN,
        })
      ).status,
    ).toBe(200)
  })
})
