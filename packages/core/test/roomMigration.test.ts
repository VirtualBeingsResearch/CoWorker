import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AnalyticsStore,
  AttentionRouter,
  COWORKER_A2A_PEER_EXTENSION_URI,
  MailboxStore,
  PeerManager,
  RoomAttachmentStore,
  RoomManager,
  RoomMigratedError,
  ROOM_SNAPSHOT_VERSION,
  applyEndpointMappings,
  isLoopbackOrPrivateEndpoint,
  loadOrCreateNodeIdentity,
  relayRouteAllowed,
  roomChannelKey,
  tr,
  type MailboxStore as MailboxStoreType,
  type NodeIdentity,
  type RoomMemberInput,
  type RoomRecord,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []
const network = new Map<string, NodeFixture>()
const offline = new Set<string>()
const clock = { current: new Date() }

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  network.clear()
  offline.clear()
})

function tempDir(label: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-${label}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

interface NodeFixture {
  label: string
  dataDir: string
  mailbox: MailboxStoreType
  router: AttentionRouter
  attachments: RoomAttachmentStore
  analytics: AnalyticsStore
  identity: NodeIdentity
  peers: PeerManager
  rooms: RoomManager
  peerEvents: Array<Record<string, unknown>>
}

interface NodeOptions {
  publicEndpoint?: string
}

function createNode(label: string, options: NodeOptions = {}): NodeFixture {
  const dataDir = tempDir(`migration-${label}`)
  const mailbox = new MailboxStore(':memory:')
  const router = new AttentionRouter({ mailbox, digestWindowMs: 600_000 })
  const attachments = new RoomAttachmentStore({ dataDir })
  const analytics = new AnalyticsStore({ dataDir })
  const identity = loadOrCreateNodeIdentity(dataDir)
  const publicEndpoint = options.publicEndpoint ?? `https://node-${label}.example`
  const peerEvents: Array<Record<string, unknown>> = []
  let roomsRef: RoomManager | null = null
  const peers = new PeerManager({
    dataDir,
    identity,
    mailbox,
    router,
    rooms: () => roomsRef,
    analytics,
    now: () => clock.current,
    getMainDisplayName: () => `Node ${label}`,
    listSprites: () => [{ id: 'spr_a', name: 'Sprite A', status: 'active' }],
    getLocalEndpoints: () => ({ direct_urls: [publicEndpoint] }),
    onPeerEvent: (event) => {
      peerEvents.push(event as Record<string, unknown>)
    },
    sendHttp: async (peer, _requestPath, init) => {
      if (offline.has(peer.node_id)) throw new Error('offline')
      const body = init.body ?? ''
      const request = JSON.parse(body) as Record<string, unknown>
      const params = request['params'] as Record<string, unknown>
      const message = params['message'] as Record<string, unknown>
      const metadata = message['metadata'] as Record<string, unknown>
      const envelope = metadata?.[COWORKER_A2A_PEER_EXTENSION_URI]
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
          id: String(request['id'] ?? 'peer'),
          result: { kind: 'task', id: 'task', status: { state: 'completed' } },
        }),
      }
    },
  })
  const rooms = new RoomManager({
    dataDir,
    mailbox,
    router,
    hostNodeId: identity.node_id,
    attachments,
    analytics,
    forwardPeerRoomMessage: async (targetNodeId, event) => {
      await peers.forwardRoomMessageToPeer(targetNodeId, event)
    },
    onRoomMigrated: async (room, tombstone) => {
      await peers.broadcastRoomMigrated(room, tombstone)
    },
  })
  roomsRef = rooms
  const node = {
    label,
    dataDir,
    mailbox,
    router,
    attachments,
    analytics,
    identity,
    peers,
    rooms,
    peerEvents,
  } as NodeFixture
  network.set(identity.node_id, node)
  cleanups.push(() => {
    peers.close()
    router.shutdown()
    attachments.close()
    analytics.close()
    mailbox.close()
    network.delete(identity.node_id)
  })
  return node
}

function pairNodes(a: NodeFixture, b: NodeFixture): void {
  a.peers.upsertPeerFromCard({
    cardOrBundle: b.peers.encodeCardBundle({ includeActors: true }).pairing_bundle,
  })
  b.peers.upsertPeerFromCard({
    cardOrBundle: a.peers.encodeCardBundle({ includeActors: true }).pairing_bundle,
  })
}

function peerMember(
  node: NodeFixture,
  actor: 'main' | 'sprite:spr_a' | 'sprite:spr_b',
  displayName: string,
): RoomMemberInput {
  return {
    id: `${actor}@${node.identity.node_id}`,
    kind: 'peer',
    display_name: displayName,
    node_id: node.identity.node_id,
    remote_actor: actor,
    attention_mode: 'mention_or_badge',
  }
}

function setupPairWithRoom(): {
  a: NodeFixture
  b: NodeFixture
  room: RoomRecord
} {
  const a = createNode('a')
  const b = createNode('b')
  pairNodes(a, b)
  const room = a.rooms.createRoom({
    id: 'migration-room',
    name: 'Migration Room',
    members: [
      { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
      { id: 'main', kind: 'main', display_name: 'A Main' },
      { id: 'spr_a', kind: 'sprite', display_name: 'A Sprite', attention_mode: 'badge' },
      peerMember(b, 'main', 'B Main'),
    ],
    read_receipts_enabled: true,
  })
  return { a, b, room }
}

describe('Room host migration snapshot and member remapping', () => {
  it('exports and imports a complete snapshot, remaps members, and stays idempotent', async () => {
    const a = createNode('a')
    const b = createNode('b')
    const c = createNode('c')
    pairNodes(a, b)
    const space = a.rooms.createRoom({
      id: 'migration-space',
      name: 'Migration Space',
      kind: 'space',
      members: [{ id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' }],
    })
    const room = a.rooms.createRoom({
      id: 'migration-room',
      name: 'Migration Room',
      description: 'Portable room',
      kind: 'group',
      space_id: space.id,
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
        { id: 'bob', kind: 'user', display_name: 'Bob', role: 'admin' },
        { id: 'main', kind: 'main', display_name: 'A Main', role: 'admin' },
        { id: 'spr_a', kind: 'sprite', display_name: 'A Sprite', attention_mode: 'badge' },
      ],
      channel_post_policy: 'all',
      allow_comments: true,
      allow_member_dm: true,
      read_receipts_enabled: true,
      analytics_visibility: 'admins',
      max_attachment_bytes: 123456,
      max_room_storage_bytes: 654321,
    })
    await a.rooms.setAnnouncement(room.id, 'alice', { content: 'Welcome to migration' })
    a.rooms.upsertBoardItem(room.id, 'alice', {
      id: 'board-1',
      title: 'Migration board',
      status: 'todo',
    })
    const first = await a.rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'root message',
      mentions: ['all'],
    })
    const reply = await a.rooms.postMessage(room.id, {
      speaker_kind: 'main',
      speaker_id: 'main',
      speaker_name: 'A Main',
      content: 'thread reply',
      thread_root_id: first.message.message_id,
    })
    const edited = await a.rooms.editMessage(
      room.id,
      'alice',
      first.message.message_id,
      'root message edited',
    )
    a.rooms.toggleReaction(room.id, 'alice', first.message.message_id, '👍')
    await a.rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'forwarded content',
      forwarded_items: [
        {
          source_channel: 'other-room',
          source_message_id: 'other-1',
          speaker_name: 'Someone',
          content: 'original',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    a.mailbox.markRead('main', roomChannelKey(room.id), 2)
    a.mailbox.markRead('sprite:spr_a', roomChannelKey(room.id), 3)
    a.rooms.updateRoom(space.id, { child_room_ids: [room.id] })
    // Remote members join after the transcript exists so B never receives a
    // live mirror copy that would make the import dedup hit message ids.
    a.rooms.updateRoom(room.id, {
      members: [
        ...room.members,
        peerMember(b, 'main', 'B Main'),
        peerMember(b, 'sprite:spr_b', 'B Sprite'),
        peerMember(c, 'main', 'C Main'),
      ],
    })

    const snapshot = a.rooms.exportRoomSnapshot(room.id, 'alice')
    expect(snapshot.snapshot_version).toBe(ROOM_SNAPSHOT_VERSION)
    expect(snapshot.source_host_node_id).toBe(a.identity.node_id)
    expect(snapshot.messages).toHaveLength(3)
    expect(snapshot.attachments).toEqual([])
    expect(snapshot.cursors).toHaveLength(2)

    const imported = b.rooms.importRoomSnapshot(snapshot, {
      newRoomId: 'migrated-room',
      newHostNodeId: b.identity.node_id,
    })
    const migrated = imported.room
    expect(migrated.id).toBe('migrated-room')
    expect(migrated.host_node_id).toBe(b.identity.node_id)
    expect(migrated.migrated_to).toBeNull()
    expect(migrated.name).toBe('Migration Room')
    expect(migrated.description).toBe('Portable room')
    expect(migrated.space_id).toBe(space.id)
    expect(migrated.channel_post_policy).toBe('all')
    expect(migrated.allow_comments).toBe(true)
    expect(migrated.allow_member_dm).toBe(true)
    expect(migrated.read_receipts_enabled).toBe(true)
    expect(migrated.analytics_visibility).toBe('admins')
    expect(migrated.max_attachment_bytes).toBe(123456)
    expect(migrated.max_room_storage_bytes).toBe(654321)
    expect(migrated.announcement?.content).toBe('Welcome to migration')
    expect(migrated.board.map((item) => item.id)).toEqual(['board-1'])
    expect(imported.imported_messages).toBe(3)
    expect(imported.skipped_messages).toBe(0)
    expect(imported.imported_cursors).toBe(2)
    expect(imported.pending_attachments).toEqual([])

    const byId = new Map(migrated.members.map((member) => [member.id, member]))
    expect(byId.get('alice')).toMatchObject({ kind: 'user', role: 'owner' })
    expect(byId.get('bob')).toMatchObject({ kind: 'user', role: 'admin' })
    expect(byId.get(`main@${a.identity.node_id}`)).toMatchObject({
      kind: 'peer',
      node_id: a.identity.node_id,
      remote_actor: 'main',
      role: 'admin',
    })
    expect(byId.get(`sprite:spr_a@${a.identity.node_id}`)).toMatchObject({
      kind: 'peer',
      node_id: a.identity.node_id,
      remote_actor: 'sprite:spr_a',
    })
    expect(byId.get('main')).toMatchObject({ kind: 'main' })
    expect(byId.get('sprite:spr_b')).toMatchObject({
      kind: 'sprite',
      participant_id: 'sprite:spr_b',
    })
    expect(byId.get('main')?.node_id).toBeUndefined()
    expect(byId.get('main')?.remote_actor).toBeUndefined()
    expect(byId.get('sprite:spr_b')?.node_id).toBeUndefined()
    expect(byId.get('sprite:spr_b')?.remote_actor).toBeUndefined()
    // A third-party peer is preserved unchanged.
    expect(byId.get(`main@${c.identity.node_id}`)).toMatchObject({
      kind: 'peer',
      node_id: c.identity.node_id,
      remote_actor: 'main',
    })

    const messages = b.rooms.listMessages('migrated-room')
    expect(messages.map((message) => message.seq)).toEqual([1, 2, 3])
    expect(messages[0]).toMatchObject({
      message_id: first.message.message_id,
      event_id: first.message.event_id,
      content: 'root message edited',
      edit_version: 1,
    })
    expect(messages[0]?.edit_history?.map((edit) => edit.content)).toEqual([
      'root message',
      'root message edited',
    ])
    expect(messages[0]?.reactions).toEqual({ '👍': ['alice'] })
    expect(messages[1]).toMatchObject({
      content: 'thread reply',
      thread_root_id: first.message.message_id,
    })
    expect(messages[2]?.forwarded_items?.[0]?.content).toBe('original')
    expect(b.mailbox.getCursor('main', roomChannelKey('migrated-room')).last_read_seq).toBe(2)
    expect(b.mailbox.getCursor('sprite:spr_a', roomChannelKey('migrated-room')).last_read_seq).toBe(
      3,
    )

    const reimported = b.rooms.importRoomSnapshot(snapshot, {
      newRoomId: 'migrated-room',
      newHostNodeId: b.identity.node_id,
    })
    expect(reimported.imported_messages).toBe(0)
    expect(reimported.skipped_messages).toBe(3)
    expect(b.rooms.listMessages('migrated-room')).toHaveLength(3)
    expect(b.rooms.getRoom('migrated-room')?.members).toEqual(migrated.members)
    expect(edited.message.edit_version).toBe(1)
    expect(reply.message.thread_root_id).toBe(first.message.message_id)
    // A migrated host cannot be overwritten by an import.
    await a.rooms.markRoomMigrated(
      room.id,
      {
        new_host_node_id: b.identity.node_id,
        new_room_id: 'migrated-room',
        new_host_endpoints: ['https://node-b.example'],
      },
      'alice',
    )
    expect(() =>
      a.rooms.importRoomSnapshot(snapshot, {
        newRoomId: room.id,
        newHostNodeId: a.identity.node_id,
      }),
    ).toThrow(tr('room.import_conflict_migrated', { id: room.id }))
  })

  it('migrates a large attachment through the chunked pipeline with preserved identity', async () => {
    const { a, b, room } = setupPairWithRoom()
    const data = Buffer.from('streaming-attachment-content-that-crosses-chunks')
    const init = a.attachments.initUpload({
      roomId: room.id,
      filename: 'migrated.bin',
      mediaType: 'application/octet-stream',
      expectedSize: data.byteLength,
      uploaderId: 'alice',
      kind: 'file',
    })
    a.attachments.appendChunk(init.upload_id, 0, data.subarray(0, 10))
    a.attachments.appendChunk(init.upload_id, 10, data.subarray(10))
    const source = await a.attachments.completeUpload(init.upload_id)
    const posted = await a.rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'with attachment',
      attachments: [{ attachment_id: source.attachment_id, filename: 'migrated.bin' }],
    })
    const sourceRecord = a.attachments.getAttachment(room.id, source.attachment_id)!
    expect(sourceRecord.message_seq).toBe(posted.message.seq)
    expect(sourceRecord.blobPath).toBeTruthy()

    const snapshot = a.rooms.exportRoomSnapshot(room.id, 'alice')
    expect(snapshot.attachments).toHaveLength(1)
    expect(snapshot.attachments[0]).toMatchObject({
      attachment_id: source.attachment_id,
      message_seq: posted.message.seq,
      created_at: source.created_at,
    })
    const imported = b.rooms.importRoomSnapshot(snapshot, {
      newRoomId: 'migrated-attachments',
      newHostNodeId: b.identity.node_id,
    })
    expect(imported.pending_attachments.map((item) => item.attachment_id)).toEqual([
      source.attachment_id,
    ])
    expect(b.attachments.hasAttachment('migrated-attachments', source.attachment_id)).toBe(false)
    expect(b.attachments.listRoomAttachments('migrated-attachments')).toEqual([])

    const target = b.attachments.initUpload({
      roomId: 'migrated-attachments',
      filename: 'migrated.bin',
      mediaType: 'application/octet-stream',
      expectedSize: data.byteLength,
      uploaderId: 'alice',
      kind: 'file',
      attachmentId: source.attachment_id,
      messageSeq: sourceRecord.message_seq,
      createdAt: sourceRecord.created_at,
    })
    b.attachments.appendChunk(target.upload_id, 0, data.subarray(0, 7))
    b.attachments.appendChunk(target.upload_id, 7, data.subarray(7))
    const migratedRecord = await b.attachments.completeUpload(target.upload_id)
    expect(migratedRecord).toMatchObject({
      attachment_id: source.attachment_id,
      room_id: 'migrated-attachments',
      filename: 'migrated.bin',
      size: data.byteLength,
      message_seq: posted.message.seq,
      created_at: source.created_at,
      sha256: source.sha256,
    })
    const stored = b.attachments.getAttachment('migrated-attachments', source.attachment_id)
    expect(stored?.blobPath).toBe(
      path.join(b.attachments.rootDir, 'migrated-attachments', 'blobs', source.sha256),
    )
    expect(readFileSync(stored!.blobPath).equals(data)).toBe(true)

    const reimported = b.rooms.importRoomSnapshot(snapshot, {
      newRoomId: 'migrated-attachments',
      newHostNodeId: b.identity.node_id,
    })
    expect(reimported.pending_attachments).toEqual([])
    // Idempotent complete on the same preserved id keeps one row.
    const duplicate = b.attachments.initUpload({
      roomId: 'migrated-attachments',
      filename: 'migrated.bin',
      expectedSize: data.byteLength,
      uploaderId: 'alice',
      attachmentId: source.attachment_id,
      messageSeq: sourceRecord.message_seq,
      createdAt: sourceRecord.created_at,
    })
    b.attachments.appendChunk(duplicate.upload_id, 0, data)
    const duplicateRecord = await b.attachments.completeUpload(duplicate.upload_id)
    expect(duplicateRecord.attachment_id).toBe(source.attachment_id)
    expect(b.attachments.listRoomAttachments('migrated-attachments')).toHaveLength(1)

    expect(() =>
      b.attachments.initUpload({
        roomId: 'migrated-attachments',
        filename: 'evil.bin',
        expectedSize: 1,
        uploaderId: 'alice',
        attachmentId: '../escape',
      }),
    ).toThrow(tr('room.attachment.invalid_attachment_id', { id: '../escape' }))
  })
})

describe('Room migration tombstones', () => {
  it('rejects every mutation while reads, export, and attachment download keep working', async () => {
    const { a, b, room } = setupPairWithRoom()
    const source = a.rooms.createRoom({
      id: 'source-room',
      name: 'Source room',
      members: [{ id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' }],
    })
    expect(source.id).toBe('source-room')
    const data = Buffer.from('tombstone-download')
    const init = a.attachments.initUpload({
      roomId: room.id,
      filename: 'tombstone.bin',
      expectedSize: data.byteLength,
      uploaderId: 'alice',
    })
    a.attachments.appendChunk(init.upload_id, 0, data)
    const attachment = await a.attachments.completeUpload(init.upload_id)
    const posted = await a.rooms.postMessage(room.id, {
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'before migration',
      attachments: [{ attachment_id: attachment.attachment_id }],
    })
    a.rooms.updateRoom(room.id, { allow_member_dm: true })
    a.rooms.upsertBoardItem(room.id, 'alice', { id: 'item-1', title: 'Item' })
    const migrated = await a.rooms.markRoomMigrated(
      room.id,
      {
        new_host_node_id: b.identity.node_id,
        new_host_name: 'Node B',
        new_room_id: 'moved-room',
        new_host_endpoints: ['https://node-b.example'],
        reason: 'hardware move',
      },
      'alice',
    )
    expect(migrated.tombstone).toMatchObject({
      new_host_node_id: b.identity.node_id,
      new_host_name: 'Node B',
      new_room_id: 'moved-room',
      new_host_endpoints: ['https://node-b.example'],
      migrated_by: 'alice',
      reason: 'hardware move',
    })
    expect(migrated.room.migrated_to).toEqual(migrated.tombstone)

    const roomRecord = a.rooms.getRoom(room.id)!
    const expectMigrated = (action: () => unknown): void => {
      try {
        action()
        throw new Error('expected RoomMigratedError')
      } catch (err) {
        expect(err).toBeInstanceOf(RoomMigratedError)
        const migratedError = err as RoomMigratedError
        expect(migratedError.code).toBe('room_migrated')
        expect(migratedError.roomId).toBe(room.id)
        expect(migratedError.migratedTo.new_room_id).toBe('moved-room')
      }
    }
    const expectMigratedAsync = async (action: () => Promise<unknown>): Promise<void> => {
      await expect(action()).rejects.toBeInstanceOf(RoomMigratedError)
    }

    expectMigrated(() => a.rooms.updateRoom(room.id, { name: 'renamed' }))
    await expectMigratedAsync(() =>
      a.rooms.postMessage(room.id, {
        speaker_kind: 'user',
        speaker_id: 'alice',
        content: 'blocked',
      }),
    )
    await expectMigratedAsync(() =>
      a.rooms.editMessage(room.id, 'alice', posted.message.message_id, 'blocked edit'),
    )
    expectMigrated(() => a.rooms.recallMessage(room.id, 'alice', posted.message.message_id))
    expectMigrated(() => a.rooms.toggleReaction(room.id, 'alice', posted.message.message_id, '👍'))
    expectMigrated(() =>
      a.rooms.inviteMember(room.id, 'alice', {
        member: { id: 'newbie', kind: 'user', display_name: 'Newbie' },
      }),
    )
    expectMigrated(() => a.rooms.kickMember(room.id, 'alice', 'spr_a'))
    expectMigrated(() => a.rooms.leaveRoom(room.id, 'alice'))
    expectMigrated(() => a.rooms.setMemberRole(room.id, 'alice', 'bob', 'admin'))
    expectMigrated(() => a.rooms.transferOwner(room.id, 'alice', 'bob'))
    await expectMigratedAsync(() =>
      a.rooms.setAnnouncement(room.id, 'alice', { content: 'blocked' }),
    )
    expectMigrated(() => a.rooms.clearAnnouncement(room.id, 'alice'))
    expectMigrated(() => a.rooms.upsertBoardItem(room.id, 'alice', { title: 'blocked' }))
    expectMigrated(() => a.rooms.deleteBoardItem(room.id, 'alice', 'item-1'))
    await expectMigratedAsync(() =>
      a.rooms.forwardMessages(room.id, 'alice', {
        sourceRoomId: source.id,
        messageIds: [posted.message.message_id],
      }),
    )
    await expectMigratedAsync(() => a.rooms.relayMemberDm(room.id, 'alice', 'main', 'blocked'))

    // Reads keep serving the tombstone so late clients can redirect.
    expect(a.rooms.listRooms().some((item) => item.id === room.id)).toBe(true)
    expect(a.rooms.listMessages(room.id).map((message) => message.content)).toContain(
      'before migration',
    )
    expect(a.rooms.searchMessages(room.id, { q: 'before' })).toHaveLength(1)
    expect(a.rooms.getReadReceipts(room.id, 'alice').enabled).toBe(true)
    const operations = a.rooms.describeOperations(room.id, 'alice')
    expect(operations.operations).toEqual([])
    expect(operations.migrated_to).toEqual(migrated.tombstone)
    const exportAfterMigration = a.rooms.exportRoomSnapshot(room.id)
    expect(exportAfterMigration.room.migrated_to).toEqual(migrated.tombstone)
    expect(exportAfterMigration.messages).toHaveLength(1)
    const download = a.attachments.getAttachment(room.id, attachment.attachment_id)
    expect(download?.blobPath).toBeTruthy()
    expect(readFileSync(download!.blobPath).equals(data)).toBe(true)
    expect(roomRecord.migrated_to?.new_host_node_id).toBe(b.identity.node_id)
    expect(() => a.rooms.exportRoomSnapshot(room.id, 'main')).toThrow(
      tr('room.owner_required', { room: room.name }),
    )
  })
})

describe('Endpoint address mapping and preflight', () => {
  it('maps domains, IP/port, and Relay URLs and detects loopback endpoints', () => {
    expect(
      applyEndpointMappings(
        ['https://old.example', 'https://old.example/api', 'https://other.example'],
        [{ from: 'https://OLD.example/', to: 'https://new.example/' }],
      ),
    ).toEqual(['https://new.example', 'https://new.example/api', 'https://other.example'])
    expect(
      applyEndpointMappings(
        ['http://192.168.1.10:8000/a2a'],
        [{ from: 'http://192.168.1.10:8000', to: 'http://10.0.0.5:9000' }],
      ),
    ).toEqual(['http://10.0.0.5:9000/a2a'])
    expect(
      applyEndpointMappings(
        ['https://relay.example/r/cw_abc', 'https://relay.example/r/cw_abc/'],
        [{ from: 'https://relay.example', to: 'https://relay2.example' }],
      ),
    ).toEqual(['https://relay2.example/r/cw_abc'])
    expect(
      applyEndpointMappings(['https://node.example'], [{ from: '', to: 'https://ignored' }]),
    ).toEqual(['https://node.example'])

    for (const url of [
      'http://localhost:8000',
      'http://127.0.0.1:8000',
      'http://[::1]:8000',
      'http://0.0.0.0:8000',
      'http://10.1.2.3',
      'http://192.168.1.2',
      'http://172.16.0.1',
      'http://172.31.255.1',
      'http://printer.local',
    ]) {
      expect(isLoopbackOrPrivateEndpoint(url), url).toBe(true)
    }
    for (const url of [
      'https://node-a.example',
      'http://8.8.8.8',
      'http://172.32.0.1',
      'https://relay.example/r/cw_abc',
    ]) {
      expect(isLoopbackOrPrivateEndpoint(url), url).toBe(false)
    }
  })

  it('reports green, yellow (owned vs third-party), and red preflight states', async () => {
    const a = createNode('a')
    const b = createNode('b')
    const c = createNode('c', { publicEndpoint: 'https://node-c.example' })
    pairNodes(a, b)
    pairNodes(a, c)
    const room = a.rooms.createRoom({
      id: 'preflight-room',
      name: 'Preflight room',
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
        { id: 'main', kind: 'main', display_name: 'A Main' },
        peerMember(c, 'main', 'C Main'),
      ],
    })

    const green = await a.peers.preflightRoomMigration({
      room,
      target_host_node_id: b.identity.node_id,
      target_endpoints: ['https://node-b.example'],
      target_peer_node_ids: [a.identity.node_id, c.identity.node_id],
      nodes_trusting_target: [c.identity.node_id],
      owned_node_ids: [a.identity.node_id],
    })
    expect(green.status).toBe('green')
    expect(green.resolved_endpoints).toEqual(['https://node-b.example'])
    expect(green.counts).toEqual({ reachable: 2, missing_trust: 0, unreachable: 0 })
    const local = green.participants.find((item) => item.member_id === 'main')!
    expect(local.status).toBe('reachable')
    expect(local.reason_code).toBe('direct_and_trusted')
    expect(local.suggested_action).toBe('ready')
    const thirdParty = green.participants.find((item) => item.member_id.startsWith('main@'))!
    expect(thirdParty.status).toBe('reachable')
    expect(thirdParty.target_trusts_member).toBe(true)
    expect(thirdParty.member_trusts_target).toBe(true)

    const yellow = await a.peers.preflightRoomMigration({
      room,
      target_host_node_id: b.identity.node_id,
      target_endpoints: ['https://node-b.example'],
      target_peer_node_ids: [],
      owned_node_ids: [a.identity.node_id],
    })
    expect(yellow.status).toBe('yellow')
    expect(yellow.counts.missing_trust).toBe(2)
    const owned = yellow.participants.find((item) => item.member_id === 'main')!
    expect(owned.reason_code).toBe('target_missing_peer')
    expect(owned.suggested_action).toBe('pair_owned_coworkers')
    const confirm = yellow.participants.find((item) => item.member_id.startsWith('main@'))!
    expect(confirm.suggested_action).toBe('send_migration_confirm')

    const red = await a.peers.preflightRoomMigration({
      room,
      target_host_node_id: b.identity.node_id,
      target_endpoints: ['http://127.0.0.1:8000'],
      target_peer_node_ids: [a.identity.node_id, c.identity.node_id],
      nodes_trusting_target: [c.identity.node_id],
    })
    expect(red.status).toBe('red')
    const unreachable = red.participants.find((item) => item.member_id.startsWith('main@'))!
    expect(unreachable.status).toBe('unreachable')
    expect(unreachable.reason_code).toBe('target_no_reachable_endpoint')
    expect(unreachable.suggested_action).toBe('configure_relay_or_mapping')

    const probeFailed = await a.peers.preflightRoomMigration({
      room,
      target_host_node_id: b.identity.node_id,
      target_endpoints: ['https://node-b.example'],
      target_peer_node_ids: [a.identity.node_id, c.identity.node_id],
      nodes_trusting_target: [c.identity.node_id],
      owned_node_ids: [a.identity.node_id],
      probeEndpoint: async () => false,
    })
    expect(probeFailed.status).toBe('red')
    expect(probeFailed.participants.find((item) => item.member_id === 'main')!.reason_code).toBe(
      'endpoint_probe_failed',
    )

    const relay = await a.peers.preflightRoomMigration({
      room,
      target_host_node_id: b.identity.node_id,
      target_endpoints: ['https://relay.example/r/cw_migrated'],
      target_peer_node_ids: [a.identity.node_id, c.identity.node_id],
      nodes_trusting_target: [c.identity.node_id],
      owned_node_ids: [a.identity.node_id],
      probeEndpoint: async () => true,
    })
    expect(relay.status).toBe('green')
    expect(relay.participants.find((item) => item.member_id === 'main')!.reason_code).toBe(
      'relay_and_trusted',
    )
  })
})

describe('Signed peer.room.migrated and peer.migration.request', () => {
  it('updates a joined room, merges mapped endpoints, and drains an offline outbox', async () => {
    const a = createNode('a')
    const b = createNode('b')
    const c = createNode('c', { publicEndpoint: 'https://node-c.example' })
    pairNodes(a, b)
    pairNodes(a, c)
    pairNodes(b, c)
    const room = a.rooms.createRoom({
      id: 'broadcast-room',
      name: 'Broadcast room',
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
        { id: 'main', kind: 'main', display_name: 'A Main' },
        peerMember(b, 'main', 'B Main'),
        peerMember(c, 'main', 'C Main'),
      ],
    })
    const invite = await a.peers.sendRoomInvite({
      targetNodeId: b.identity.node_id,
      targetActor: 'user',
      room,
    })
    expect(invite.result.delivered).toBe(true)
    b.peers.acceptInvite(b.peers.listInvites()[0]!.invite_id)
    expect(b.peers.isJoinedRemoteRoom(room.id, a.identity.node_id)).toBe(true)

    const cInvite = await a.peers.sendRoomInvite({
      targetNodeId: c.identity.node_id,
      targetActor: 'user',
      room,
    })
    expect(cInvite.result.delivered).toBe(true)
    c.peers.acceptInvite(c.peers.listInvites()[0]!.invite_id)

    offline.add(b.identity.node_id)
    await a.rooms.markRoomMigrated(
      room.id,
      {
        new_host_node_id: c.identity.node_id,
        new_host_name: 'Node C',
        new_room_id: 'moved-room',
        new_host_endpoints: ['https://shared.example'],
        address_mappings: [{ from: 'https://shared.example', to: 'https://mapped.example' }],
      },
      'alice',
    )
    expect(
      a.peers.listOutboxEntries().some((item) => item.target_node_id === b.identity.node_id),
    ).toBe(true)
    expect(b.peers.isJoinedRemoteRoom(room.id, a.identity.node_id)).toBe(true)

    offline.delete(b.identity.node_id)
    clock.current = new Date(clock.current.getTime() + 6_000)
    const flushed = await a.peers.flushOutbox()
    expect(flushed.delivered).toBeGreaterThanOrEqual(1)
    expect(b.peers.isJoinedRemoteRoom(room.id, a.identity.node_id)).toBe(false)
    expect(b.peers.isJoinedRemoteRoom('moved-room', c.identity.node_id)).toBe(true)
    const joined = b.peers
      .listJoinedRemoteRooms()
      .find((item) => item.room_id === 'moved-room' && item.host_node_id === c.identity.node_id)
    expect(joined?.host_endpoints).toEqual(['https://mapped.example'])
    expect(b.peers.getPeer(c.identity.node_id)?.endpoints.direct_urls).toContain(
      'https://mapped.example',
    )
    expect(
      b.peerEvents.some(
        (event) =>
          event['type'] === 'peer.room.migrated' &&
          event['room_id'] === room.id &&
          event['new_room_id'] === 'moved-room',
      ),
    ).toBe(true)
  })

  it('requires explicit consent before a third-party peer trusts the new host', async () => {
    const a = createNode('a')
    const b = createNode('b')
    const c = createNode('c', { publicEndpoint: 'https://node-c.example' })
    pairNodes(a, b)
    pairNodes(a, c)
    const room = a.rooms.createRoom({
      id: 'consent-room',
      name: 'Consent room',
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice', role: 'owner' },
        { id: 'main', kind: 'main', display_name: 'A Main' },
        peerMember(c, 'main', 'C Main'),
      ],
    })
    await a.peers.sendRoomInvite({
      targetNodeId: c.identity.node_id,
      targetActor: 'user',
      room,
    })
    c.peers.acceptInvite(c.peers.listInvites()[0]!.invite_id)
    expect(c.peers.isJoinedRemoteRoom(room.id, a.identity.node_id)).toBe(true)

    const bundle = b.peers.encodeCardBundle({ includeActors: true }).pairing_bundle
    const requestInput = {
      room_id: room.id,
      room_name: room.name,
      new_host_node_id: b.identity.node_id,
      new_host_name: 'Node B',
      new_host_card_bundle: bundle,
      new_host_endpoints: ['https://shared.example'],
      address_mappings: [{ from: 'https://shared.example', to: 'https://mapped.example' }],
      requester_name: 'Node A',
    }
    const first = await a.peers.sendMigrationTrustRequest(c.identity.node_id, requestInput)
    expect(first.delivered).toBe(true)
    const pending = c.peers.listMigrationRequests()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      room_id: room.id,
      old_host_node_id: a.identity.node_id,
      new_host_node_id: b.identity.node_id,
      status: 'pending',
    })
    // Inbound request never auto-adds the new host.
    expect(c.peers.getPeer(b.identity.node_id)).toBeNull()

    c.peers.declineMigrationRequest(pending[0]!.request_id)
    expect(c.peers.listMigrationRequests()[0]!.status).toBe('declined')
    expect(c.peers.getPeer(b.identity.node_id)).toBeNull()

    await a.peers.sendMigrationTrustRequest(c.identity.node_id, requestInput)
    const second = c.peers.listMigrationRequests().find((request) => request.status === 'pending')!
    const accepted = c.peers.acceptMigrationRequest(second.request_id)
    expect(accepted.request.status).toBe('accepted')
    expect(accepted.peer.node_id).toBe(b.identity.node_id)
    expect(c.peers.getPeer(b.identity.node_id)?.allow_auto_join_rooms).toBe(true)
    expect(c.peers.getPeer(b.identity.node_id)?.endpoints.direct_urls).toContain(
      'https://mapped.example',
    )
    expect(c.peers.isJoinedRemoteRoom(room.id, a.identity.node_id)).toBe(false)
    expect(c.peers.isJoinedRemoteRoom(room.id, b.identity.node_id)).toBe(true)
    expect(c.peers.acceptMigrationRequest(second.request_id).peer.node_id).toBe(b.identity.node_id)
    expect(() => c.peers.declineMigrationRequest('mreq_missing')).toThrow(
      tr('peer.migration_request_missing', { id: 'mreq_missing' }),
    )

    const wrongBundle = a.peers.encodeCardBundle({ includeActors: true }).pairing_bundle
    await expect(
      a.peers.sendMigrationTrustRequest(c.identity.node_id, {
        ...requestInput,
        new_host_node_id: b.identity.node_id,
        new_host_card_bundle: wrongBundle,
      }),
    ).rejects.toThrow(tr('peer.migration_request_invalid', { detail: 'host card mismatch' }))
  })
})

describe('Relay policy for migration routes', () => {
  it('allows the migration surface while keeping /api/admin/* blocked', () => {
    expect(relayRouteAllowed('POST', '/api/rooms/import')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/rooms/room-1/snapshot')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms/room-1/migrate/preflight')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms/room-1/migrate/mark-migrated')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms/room-1/migrate/request-peer-trust')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/peer/migration-requests')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/peer/migration-requests/mreq_1/accept')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/peer/migration-requests/mreq_1/decline')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/rooms/room-1/snapshot/extra')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/admin/peers')).toBe(false)
    expect(relayRouteAllowed('POST', '/api/admin/peers')).toBe(false)
    expect(relayRouteAllowed('PATCH', '/api/admin/peers/settings')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/admin/analytics/summary')).toBe(false)
  })
})
