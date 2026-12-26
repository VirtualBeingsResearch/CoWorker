import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ImAttachmentService,
  ImNode,
  RoomError,
  RoomService,
  isImAttachmentManifest,
  roomAllowsMultiHop,
  roomRelayScope,
  roomRelayScopeFromFrame,
  type RoomRelayScope,
  type CreateActorRoom,
  type ImAttachmentManifest,
  type NodeEvent,
  type PeerRelayFrame as NodePeerRelayFrame,
  type RelayPriority,
  type RoomView,
} from '@virtualbeings/im-proto/node'
import { SqliteStorage } from '@virtualbeings/im-proto/storage-sqlite'
import {
  createPeerEventId,
  createPeerRelayFrame,
  publicImIdentity,
  signEnvelope,
  type ImNodeIdentity,
  type PeerEnvelope,
  type PeerEventType,
  type PeerRelayFrame,
  type SignedInviteTicket,
} from '@virtualbeings/im-proto/wire'
import { HUMAN_ACTOR, HUMAN_MAX_HOPS } from './identity.js'
import type { HumanImStore } from './store.js'

export { RoomError }
export type { RoomView, RoomInvite } from '@virtualbeings/im-proto/node'
export type HumanRoomInput = Omit<CreateActorRoom, 'actor' | 'owner_node_id' | 'owner_actor'>
export type HumanRoomInviteInput = Omit<Parameters<RoomService['issueInvite']>[0], 'actor'>

export interface HumanImRelayRoute {
  originNodeId: string
  targetNodeId: string
  nextHopNodeId: string
}

interface RelayDelivery {
  originNodeId: string
  targetNodeId: string
  eventId: string
  previousHop: string
  body: Uint8Array
  expiresAt: number
  attempts: number
}

const MAX_RELAY_ROUTES = 128
const MAX_RELAY_QUEUE = 64
const MAX_RELAY_QUEUE_BYTES = 32 * 1024 * 1024
const MAX_RELAY_ORIGIN_QUEUE = 8
const MAX_RELAY_RECEIPTS = 2048
const MAX_RELAY_ORIGIN_RECEIPTS = 128

/** Durable blind transit, including replay receipts, independently of room membership. */
export class HumanRelayStore {
  private readonly db: DatabaseSync

  constructor(filename: string) {
    const db = new DatabaseSync(filename)
    try {
      db.exec(`
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS human_relay_routes (
          originNodeId TEXT NOT NULL,
          targetNodeId TEXT NOT NULL,
          nextHopNodeId TEXT NOT NULL,
          PRIMARY KEY (originNodeId, targetNodeId)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS human_relay_frames (
          originNodeId TEXT NOT NULL,
          targetNodeId TEXT NOT NULL,
          eventId TEXT NOT NULL,
          previousHop TEXT NOT NULL,
          body BLOB,
          digest TEXT NOT NULL,
          priority INTEGER NOT NULL,
          expiresAt INTEGER NOT NULL,
          nextAttempt INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (originNodeId, targetNodeId, eventId)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS human_relay_due ON human_relay_frames (priority, nextAttempt) WHERE body IS NOT NULL;
        CREATE INDEX IF NOT EXISTS human_relay_expiry ON human_relay_frames (expiresAt);
      `)
    } catch (error) {
      db.close()
      throw error
    }
    this.db = db
  }

  routes(): HumanImRelayRoute[] {
    return this.db
      .prepare('SELECT * FROM human_relay_routes ORDER BY originNodeId, targetNodeId')
      .all() as unknown as HumanImRelayRoute[]
  }

  nextHop(origin: string, target: string): string | undefined {
    const route = this.db
      .prepare(
        'SELECT nextHopNodeId FROM human_relay_routes WHERE originNodeId = ? AND targetNodeId = ?',
      )
      .get(origin, target)
    return route?.nextHopNodeId as string | undefined
  }

  setRoute(origin: string, target: string, nextHop: string | null): boolean {
    if (nextHop === null) {
      this.db
        .prepare('DELETE FROM human_relay_routes WHERE originNodeId = ? AND targetNodeId = ?')
        .run(origin, target)
      return true
    }
    return (
      this.db
        .prepare(
          `INSERT INTO human_relay_routes (originNodeId, targetNodeId, nextHopNodeId)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM human_relay_routes WHERE originNodeId = ? AND targetNodeId = ?)
        OR (SELECT count(*) FROM human_relay_routes) < ?
      ON CONFLICT (originNodeId, targetNodeId) DO UPDATE SET nextHopNodeId = excluded.nextHopNodeId`,
        )
        .run(origin, target, nextHop, origin, target, MAX_RELAY_ROUTES).changes > 0
    )
  }

  /**
   * Remove every route and pending transit record that references one unbound
   * node, so this node stops advertising or attempting impossible hops.
   */
  removeRoutesForNode(nodeId: string): number {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const routes = this.db
        .prepare(
          `DELETE FROM human_relay_routes
          WHERE originNodeId = ? OR targetNodeId = ? OR nextHopNodeId = ?`,
        )
        .run(nodeId, nodeId, nodeId)
      this.db
        .prepare(
          `DELETE FROM human_relay_frames
          WHERE body IS NOT NULL AND (originNodeId = ? OR targetNodeId = ? OR previousHop = ?)`,
        )
        .run(nodeId, nodeId, nodeId)
      this.db.exec('COMMIT')
      return Number(routes.changes)
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Make queued transit due immediately, for one peer or for every route. */
  flushDue(now: number, nodeId?: string): number {
    const result =
      nodeId === undefined
        ? this.db
            .prepare('UPDATE human_relay_frames SET nextAttempt = ? WHERE body IS NOT NULL')
            .run(now)
        : this.db
            .prepare(
              `UPDATE human_relay_frames SET nextAttempt = ?
              WHERE body IS NOT NULL AND (originNodeId = ? OR targetNodeId = ?)`,
            )
            .run(now, nodeId, nodeId)
    return Number(result.changes)
  }

  /** Pending transit custody per target node, for the Outbox summary. */
  pendingCounts(): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT targetNodeId AS nodeId, count(*) AS count FROM human_relay_frames
        WHERE body IS NOT NULL GROUP BY targetNodeId`,
      )
      .all() as unknown as { nodeId: string; count: number }[]
    return new Map(rows.map((row) => [row.nodeId, Number(row.count)]))
  }

  enqueue(
    frame: PeerRelayFrame,
    previousHop: string,
    body: Buffer,
    digest: string,
    now: number,
  ): 'forwarded' | 'full' | 'conflict' {
    const origin = frame.origin_node_id
    const target = frame.target_node_ids[0]!
    this.prune(now)
    const priority = frame.priority === 'control' ? 0 : frame.priority === 'chat' ? 1 : 2
    const inserted = this.db
      .prepare(
        `INSERT INTO human_relay_frames
      (originNodeId, targetNodeId, eventId, previousHop, body, digest, priority, expiresAt, nextAttempt)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT count(*) FROM human_relay_frames) < ?
        AND (SELECT count(*) FROM human_relay_frames WHERE originNodeId = ?) < ?
        AND (SELECT count(*) FROM human_relay_frames WHERE body IS NOT NULL) < ?
        AND (SELECT count(*) FROM human_relay_frames WHERE originNodeId = ? AND body IS NOT NULL) < ?
        AND (SELECT coalesce(sum(length(body)), 0) FROM human_relay_frames WHERE body IS NOT NULL) + ? <= ?
      ON CONFLICT DO NOTHING`,
      )
      .run(
        origin,
        target,
        frame.event_id,
        previousHop,
        body,
        digest,
        priority,
        frame.expires_at ?? now + TTL,
        now,
        MAX_RELAY_RECEIPTS,
        origin,
        MAX_RELAY_ORIGIN_RECEIPTS,
        MAX_RELAY_QUEUE,
        origin,
        MAX_RELAY_ORIGIN_QUEUE,
        body.byteLength,
        MAX_RELAY_QUEUE_BYTES,
      )
    if (inserted.changes) return 'forwarded'
    const receipt = this.db
      .prepare(
        'SELECT digest FROM human_relay_frames WHERE originNodeId = ? AND targetNodeId = ? AND eventId = ?',
      )
      .get(origin, target, frame.event_id)
    return !receipt ? 'full' : receipt.digest === digest ? 'forwarded' : 'conflict'
  }

  due(now: number, limit: number): RelayDelivery[] {
    this.prune(now)
    return this.db
      .prepare(
        `SELECT originNodeId, targetNodeId, eventId, previousHop, body, expiresAt, attempts
      FROM human_relay_frames WHERE body IS NOT NULL AND nextAttempt <= ?
      ORDER BY priority, nextAttempt LIMIT ?`,
      )
      .all(now, limit) as unknown as RelayDelivery[]
  }

  defer(frame: RelayDelivery, nextAttempt: number): void {
    this.db
      .prepare(
        `UPDATE human_relay_frames SET nextAttempt = ?, attempts = attempts + 1
      WHERE originNodeId = ? AND targetNodeId = ? AND eventId = ?`,
      )
      .run(nextAttempt, frame.originNodeId, frame.targetNodeId, frame.eventId)
  }

  finish(frame: RelayDelivery, sent: boolean): void {
    this.db
      .prepare(
        `${sent ? 'UPDATE human_relay_frames SET body = NULL' : 'DELETE FROM human_relay_frames'}
      WHERE originNodeId = ? AND targetNodeId = ? AND eventId = ?`,
      )
      .run(frame.originNodeId, frame.targetNodeId, frame.eventId)
  }

  private prune(now: number): void {
    this.db.prepare('DELETE FROM human_relay_frames WHERE expiresAt <= ?').run(now)
  }

  close(): void {
    this.db.close()
  }
}
export interface HumanRoomPostOptions {
  thread_root_id?: string
  reply_to_id?: string
  mentions?: string[]
  mention_all?: boolean
  attachmentIds?: string[]
}
export interface HumanRoomInboxItem {
  id: string
  type: string
  room_id: string
  host_node_id?: string
  timestamp: string
  read?: boolean
  details: Record<string, unknown>
}
export interface HumanRoomAttachment {
  attachment_id: string
  filename: string
  media_type: string
  size: number
}

const MAX_ATTACHMENT = 20 * 1024 * 1024
const TTL = 23 * 60 * 60 * 1000
const INBOX_PREFIX = 'dsh:room:inbox:'
const INBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const UPLOAD_PREFIX = 'dsh:room:upload:'
const DM_UPLOAD_PREFIX = 'dsh:dm:upload:'
const EXPECTED_PREFIX = 'dsh:room:ack:'
const RELAY_SCOPE_PREFIX = 'dsh:room:relay-scope:'
const INBOX_EVENTS = new Set([
  'room.result',
  'room.invite.result',
  'room.removed',
  'room.eviction',
  'space.access_changed',
])
function sameSpaceRemoval(child: HumanRoomInboxItem, space: HumanRoomInboxItem) {
  if (child.type !== 'room.removed' || space.type !== 'space.access_changed') return false
  const origin = child.details.space_policy_removal as
    { host_node_id: string; room_id: string; room_state_version: number } | undefined
  return Boolean(
    origin &&
    origin.host_node_id === space.host_node_id &&
    origin.room_id === space.room_id &&
    origin.room_state_version === space.details.room_state_version &&
    Number(space.details.removed_rooms) > 0,
  )
}

const ROOM_KINDS = new Set(['group', 'channel', 'space', 'voice'])
const WAIT_MS = 2000

function publicAttachment(manifest: ImAttachmentManifest): HumanRoomAttachment {
  const { attachment_id, filename, media_type, size } = manifest
  return { attachment_id, filename, media_type, size }
}

/** JSON projection keeps protocol manifests and nested private fields in the Host. */
function project<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, entry: unknown) => {
      if (
        key === 'blob_token' ||
        key === 'file_key' ||
        key === 'private_key' ||
        key === 'enc_private_key'
      )
        return undefined
      return isImAttachmentManifest(entry) ? publicAttachment(entry) : entry
    }),
  ) as T
}

type AckExpectation = { target: string; room: string }
type Send = (frame: PeerRelayFrame, multiHop: boolean) => Promise<boolean>

export class HumanRooms {
  readonly node: ImNode
  readonly rooms: RoomService
  private readonly storage: SqliteStorage
  private readonly attachments?: ImAttachmentService
  private maintenance?: Promise<void>
  private inboxWrites = Promise.resolve()
  private syncCursor?: string
  private nextRoomSync = 0
  private readonly attachmentJobs = new Set<Promise<unknown>>()
  private readonly activeDownloads = new Map<
    string,
    { transfer: Promise<Uint8Array>; controller: AbortController; users: number }
  >()
  private readonly busyUploads = new Set<string>()
  /** Rooms the human asked to leave recently; their removal needs no inbox notice. */
  private readonly localLeaves = new Map<string, number>()
  private closed = false

  constructor(
    private readonly identity: ImNodeIdentity,
    private readonly name: string,
    databasePath: string,
    private readonly peers: HumanImStore,
    private readonly now: () => number,
    send: Send,
    deliver: (frame: PeerRelayFrame) => Promise<void>,
  ) {
    this.storage = new SqliteStorage(databasePath, { now })
    try {
      const transport = async (frame: PeerRelayFrame) => {
        const target = frame.target_node_ids[0]
        const storedScope = await this.storage.get<RoomRelayScope>(
          RELAY_SCOPE_PREFIX + frame.event_id,
        )
        const scope = storedScope ?? roomRelayScopeFromFrame(frame)
        const multiHop = roomAllowsMultiHop(scope, (room, host) =>
          this.rooms.roomMultiHop(room, host),
        )
        if (!target || !(await send(frame, multiHop))) throw new RoomError('upstream_unreachable')
        // A successful transport can acknowledge either direct delivery or relay custody.
        await this.node.acknowledge(frame.event_id, target!)
      }
      this.node = new ImNode({
        identity: publicImIdentity(identity),
        storage: this.storage,
        transport: { sendFrame: transport },
        deliver: (frame: NodePeerRelayFrame) => deliver(frame as PeerRelayFrame),
        now,
        allowRelay: false,
        maxHops: HUMAN_MAX_HOPS,
        outboxTtl: { controlMs: TTL, chatMs: TTL, blobMs: TTL },
      })
      this.rooms = new RoomService({
        identity,
        storage: this.storage,
        sendEvent: (targets, type, payload, priority) =>
          this.sendEvent(targets, type, payload, priority),
        sendTransient: (targets, type, payload) =>
          this.sendEvent(targets, type, payload, 'control', true),
        actors: () => [HUMAN_ACTOR],
        now,
        // The human explicitly accepts a membership invitation from the inbox.
        canAutoJoin: () => false,
        // A disabled peer keeps its identity on disk but must not resolve for
        // room membership, host selection, or invitation delivery.
        resolvePeer: async (nodeId) => {
          const peer = peers.peer(nodeId)
          return peer && peer.enabled !== false ? peer.identity : undefined
        },
        events: { publish: (event) => this.record(event) },
      })
      if (databasePath !== ':memory:') {
        this.attachments = new ImAttachmentService({
          dataDir: dirname(databasePath),
          nodeId: identity.node_id,
          now,
          sendEvent: (target, type, payload) =>
            this.sendEvent([target], type, payload, 'blob', true),
          roomUploadLimit: (room, from, actor) =>
            this.rooms.roomUploadLimit(room, from, actor ?? HUMAN_ACTOR),
        })
      }
    } catch (error) {
      this.storage.close()
      throw error
    }
  }

  async start() {
    await this.rooms.hydrate()
  }

  tick() {
    if (this.closed) return Promise.resolve()
    this.maintenance ??= Promise.allSettled([
      this.rooms.retryPendingJoins(),
      this.node.flushOutbox(),
      this.syncRemoteRoom(),
    ])
      .then(() => undefined)
      .finally(() => {
        this.maintenance = undefined
      })
    return this.maintenance
  }

  /** Force an immediate retry of queued room frames, bypassing backoff for one peer or all peers. */
  async flushPeerOutbox(peerNodeId?: string): Promise<void> {
    if (this.closed) return
    await this.node.flushOutbox({
      immediate: true,
      ...(peerNodeId !== undefined ? { targetNodeId: peerNodeId } : {}),
    })
  }

  private async syncRemoteRoom() {
    const now = this.now()
    if (this.nextRoomSync > now) return
    this.nextRoomSync = now + 10_000
    this.syncCursor = await this.rooms.syncNextRemote(HUMAN_ACTOR, this.syncCursor)
  }

  stopTransfers() {
    this.closed = true
    this.attachments?.close()
    return Promise.allSettled([this.maintenance, ...this.attachmentJobs])
  }

  async close() {
    await this.stopTransfers()
    this.storage.close()
  }

  private async sendEvent(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
    priority: RelayPriority = 'control',
    transient = false,
  ) {
    if (this.closed) throw new RoomError('upstream_unreachable')
    // Use one frame per direct peer so an offline member cannot block ack for the rest.
    const results = await Promise.all(
      targets.map(async (target) => {
        const peer = this.peers.peer(target)
        if (
          payload &&
          typeof payload === 'object' &&
          'room_id' in payload &&
          typeof payload.room_id === 'string'
        ) {
          const requestId =
            type === 'peer.room.action' && 'action_id' in payload
              ? payload.action_id
              : type === 'peer.room.sync_request' && 'sync_id' in payload
                ? payload.sync_id
                : undefined
          if (typeof requestId === 'string') {
            await this.storage.set<AckExpectation>(
              EXPECTED_PREFIX + requestId,
              { target, room: payload.room_id },
              this.now() + (type === 'peer.room.sync_request' ? 30_000 : TTL),
            )
          }
        }
        const now = this.now()
        const envelope = await signEnvelope(
          {
            protocol_version: 1,
            event_id: createPeerEventId(),
            from_node_id: this.identity.node_id,
            timestamp: new Date(now).toISOString(),
            type,
            // RoomService operation DTOs can hold undefined optional fields in memory.
            payload: JSON.parse(JSON.stringify(payload)),
          },
          this.identity,
        )
        const recipient = peer?.identity
        if (!recipient) throw new RoomError('unknown_peer')
        const frame = await createPeerRelayFrame(envelope, [recipient], {
          target_node_ids: [target],
          priority,
          hop_limit: HUMAN_MAX_HOPS,
          created_at: now,
          expires_at: now + (transient ? 30000 : TTL),
        })
        const scope = this.relayScope(type, envelope.payload, this.identity.node_id, target)
        if (scope) {
          await this.storage.set<RoomRelayScope>(
            RELAY_SCOPE_PREFIX + frame.event_id,
            scope,
            frame.expires_at,
          )
        }
        const result = transient
          ? await this.node.sendTransient(frame)
          : await this.node.send(frame)
        return { event_id: frame.event_id, status: result.status }
      }),
    )
    return {
      event_id: results[0]?.event_id ?? '',
      status: results.some((result) => result.status === 'queued') ? 'queued' : 'sent',
    }
  }

  acceptsRelay(envelope: PeerEnvelope): boolean {
    const scope = this.relayScope(
      envelope.type,
      envelope.payload,
      envelope.from_node_id,
      this.identity.node_id,
    )
    return roomAllowsMultiHop(scope, (room, host) => this.rooms.roomMultiHop(room, host), true)
  }

  private relayScope(type: PeerEventType, payload: unknown, origin: string, target: string) {
    const scope = roomRelayScope(type, payload, origin, [target])
    if (type !== 'peer.blob.chunk' && type !== 'peer.blob.request') return scope
    const attachment = this.attachments?.relayContext(payload)
    if (!attachment) return scope
    return roomRelayScope(type, attachment, origin, [target])
  }

  async receive(envelope: PeerEnvelope): Promise<void> {
    if (envelope.type === 'peer.room.action_ack') {
      const p = envelope.payload as { action_id: string; room_id: string }
      const expected = await this.storage.get<AckExpectation>(EXPECTED_PREFIX + p.action_id)
      if (!expected || expected.target !== envelope.from_node_id || expected.room !== p.room_id)
        throw new RoomError('unexpected_room_ack')
    }
    if (envelope.type === 'peer.blob.chunk' || envelope.type === 'peer.blob.request') {
      if (!this.attachments) throw new RoomError('attachment_unavailable')
      const payload = envelope.payload as { attachment_id: string; blob_token: string }
      if (envelope.type === 'peer.blob.request') {
        await this.checkBlobRequester(
          payload.attachment_id,
          payload.blob_token,
          envelope.from_node_id,
        )
      }
      await this.attachments.receive(envelope.from_node_id, envelope.type, envelope.payload)
      return
    }
    if (!envelope.type.startsWith('peer.room.') && envelope.type !== 'peer.space.view')
      throw new RoomError('unsupported_event')
    const payload = envelope.payload as {
      room_id?: string
      host_node_id?: string
      actor?: string
      speaker_actor?: string
      removed?: boolean
      space_policy_removal?: { host_node_id: string; room_id: string; room_state_version: number }
    }
    if (
      ['peer.room.post', 'peer.room.action', 'peer.room.invite_response'].includes(envelope.type)
    ) {
      const actor = envelope.type === 'peer.room.post' ? payload.speaker_actor : payload.actor
      const actors = this.peers.peer(envelope.from_node_id)?.actors
      if (!actor || !actors?.includes(actor)) throw new RoomError('unknown_actor')
    }
    const removal =
      envelope.type === 'peer.room.event' &&
      payload.removed &&
      payload.actor === HUMAN_ACTOR &&
      payload.room_id &&
      this.rooms.peek(payload.room_id, envelope.from_node_id, HUMAN_ACTOR)
    // Terminal ack rejections and failed posts can converge local views
    // without any `removed` event from the Host; snapshot the room list so the
    // disappearance can be reported to the inbox below.
    const converging =
      envelope.type === 'peer.room.action_ack' || envelope.type === 'peer.room.post_ack'
    const beforeViews = converging ? this.rooms.list(HUMAN_ACTOR) : undefined
    const handled = await this.rooms.receive(envelope)
    if (!handled) throw new RoomError('room_event_rejected')
    if (beforeViews) await this.recordConvergedRemovals(beforeViews, envelope.from_node_id)
    const policy = payload.space_policy_removal
    const parent = removal && removal.parent_space
    const policyVersion = policy?.room_state_version
    const origin =
      parent &&
      policy?.host_node_id === parent.host_node_id &&
      policy.room_id === parent.room_id &&
      typeof policyVersion === 'number' &&
      Number.isSafeInteger(policyVersion) &&
      policyVersion > 0
        ? {
            host_node_id: parent.host_node_id,
            room_id: parent.room_id,
            room_state_version: policyVersion,
          }
        : undefined
    if (removal && !this.rooms.peek(removal.room_id, envelope.from_node_id, HUMAN_ACTOR))
      await this.record({
        type: 'room.removed',
        room_id: removal.room_id,
        at: this.now(),
        node_id: this.identity.node_id,
        details: {
          actor: HUMAN_ACTOR,
          host_node_id: envelope.from_node_id,
          room: removal.name,
          ...(origin ? { space_policy_removal: origin } : {}),
        },
      })
    // Register manifests from admitted room views before accepting unsolicited chunks.
    if (
      ['peer.room.post', 'peer.room.message', 'peer.room.sync_response'].includes(envelope.type) &&
      payload.room_id &&
      payload.host_node_id
    ) {
      this.registerViewManifests(payload.room_id, payload.host_node_id)
    }
  }

  /**
   * Report room views that a terminal ack just removed locally. Only views
   * hosted by the ack's sender are considered, and a room the human
   * deliberately left is not reported again.
   */
  private async recordConvergedRemovals(before: RoomView[], fromNodeId: string) {
    const now = this.now()
    const remaining = new Set(
      this.rooms.list(HUMAN_ACTOR).map((v) => `${v.host_node_id}/${v.room_id}`),
    )
    for (const view of before) {
      if (view.host_node_id !== fromNodeId) continue
      const key = `${view.host_node_id}/${view.room_id}`
      if (remaining.has(key) || (this.localLeaves.get(key) ?? 0) > now) continue
      await this.record({
        type: 'room.removed',
        room_id: view.room_id,
        at: now,
        node_id: this.identity.node_id,
        details: {
          actor: HUMAN_ACTOR,
          host_node_id: view.host_node_id,
          room: view.name,
        },
      })
    }
  }

  /** Mark a room as deliberately left so its removal is not reported twice. */
  private noteLocalLeave(roomId: string, hostNodeId: string) {
    const now = this.now()
    // Long enough to cover a leave that sits queued in the outbox while the
    // host is unreachable; a refused leave clears its own entry again.
    const expire = now + 5 * 60_000
    this.localLeaves.set(`${hostNodeId}/${roomId}`, expire)
    // Leaving a Space also cascades to its same-host children, so their
    // converged removal is not reported as an incoming notice either.
    for (const view of this.rooms.list(HUMAN_ACTOR))
      if (view.parent_space?.host_node_id === hostNodeId && view.parent_space?.room_id === roomId)
        this.localLeaves.set(`${hostNodeId}/${view.room_id}`, expire)
    for (const [stale, expiry] of this.localLeaves)
      if (expiry <= now) this.localLeaves.delete(stale)
  }

  /** A leave that the Host refused leaves the member in the room again. */
  private forgetLocalLeave(roomId: string, hostNodeId: string) {
    this.localLeaves.delete(`${hostNodeId}/${roomId}`)
    for (const view of this.rooms.list(HUMAN_ACTOR))
      if (view.parent_space?.host_node_id === hostNodeId && view.parent_space?.room_id === roomId)
        this.localLeaves.delete(`${hostNodeId}/${view.room_id}`)
  }

  private async record(event: NodeEvent) {
    if (event.type === 'room.message' && event.room_id) {
      const message = event.details?.message as
        { speaker_node_id?: string; attachments?: unknown[] } | undefined
      for (const entry of message?.attachments ?? []) {
        if (!isImAttachmentManifest(entry, MAX_ATTACHMENT) || !message?.speaker_node_id) continue
        const manifest = this.rooms.hostedAttachment(
          event.room_id,
          entry.attachment_id,
          message.speaker_node_id,
        )
        if (manifest) this.attachments?.registerManifest(manifest)
      }
    }
    if (
      !event.room_id ||
      !event.details ||
      !INBOX_EVENTS.has(event.type) ||
      event.details.actor !== HUMAN_ACTOR
    )
      return
    const incoming = event.details
    const eviction = event.type === 'room.eviction'
    const spaceChanged = event.type === 'space.access_changed'
    if (spaceChanged && (typeof incoming.host_node_id !== 'string' || !event.event_id)) return
    const tagNames = (entries: unknown): string[] =>
      Array.isArray(entries)
        ? entries
            .slice(0, 32)
            .flatMap((entry) =>
              entry && typeof entry.name === 'string' ? [entry.name.slice(0, 160)] : [],
            )
        : []
    const deadline = incoming.eviction_at
    if (
      eviction &&
      (typeof incoming.host_node_id !== 'string' ||
        typeof deadline !== 'number' ||
        !Number.isSafeInteger(deadline) ||
        deadline <= 0)
    )
      return
    const details: Record<string, unknown> = eviction
      ? { eviction_at: deadline }
      : spaceChanged
        ? {
            room_name:
              typeof incoming.room_name === 'string' ? incoming.room_name.slice(0, 160) : undefined,
            room_state_version: incoming.room_state_version,
            added_tags: tagNames(incoming.added_tags),
            removed_tags: tagNames(incoming.removed_tags),
            added_tags_total: Array.isArray(incoming.added_tags) ? incoming.added_tags.length : 0,
            removed_tags_total: Array.isArray(incoming.removed_tags)
              ? incoming.removed_tags.length
              : 0,
            added_rooms: Array.isArray(incoming.added_rooms) ? incoming.added_rooms.length : 0,
            removed_rooms: Array.isArray(incoming.removed_rooms)
              ? incoming.removed_rooms.length
              : 0,
          }
        : project(incoming)
    const ticket = details.ticket as SignedInviteTicket | undefined
    const host = incoming.host_node_id ?? ticket?.host.node_id
    const status = details.status
    const successful = status === 'accepted' || status === 'joined' || status === 'declined'
    // Completed operations already report their result in the active panel.
    if (
      event.type === 'room.result' &&
      (details.action === 'read_cursor' || (successful && !details.async))
    )
      return
    const identity = eviction
      ? [deadline]
      : spaceChanged
        ? [event.event_id]
        : event.type === 'room.invite.result' && ticket
          ? [ticket.invite_id, status]
          : undefined
    const id = identity
      ? createHash('sha256')
          .update(JSON.stringify([event.type, host, event.room_id, ...identity]))
          .digest('hex')
      : randomUUID()
    const item: HumanRoomInboxItem = {
      id,
      type: event.type,
      room_id: event.room_id,
      timestamp: new Date(event.at).toISOString(),
      details,
      ...(typeof host === 'string' ? { host_node_id: host } : {}),
      ...(event.type === 'room.invite.result' && status === 'declined' ? { read: true } : {}),
    }
    await this.writeInbox(async () => {
      const key = INBOX_PREFIX + id
      if (identity && (await this.storage.get(key))) return
      if (item.type === 'room.removed' && item.details.space_policy_removal) {
        const entries = await this.listInbox()
        if (entries.some((space) => space.read && sameSpaceRemoval(item, space))) item.read = true
      }
      await this.storage.set(key, item, event.at + INBOX_RETENTION_MS)
      const entries = await this.listInbox()
      for (const old of entries.slice(200)) await this.storage.delete(INBOX_PREFIX + old.id)
    })
  }

  private writeInbox<T>(write: () => Promise<T>): Promise<T> {
    const task = this.inboxWrites.then(write)
    this.inboxWrites = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  async listInbox() {
    return (await this.storage.entries<HumanRoomInboxItem>(INBOX_PREFIX))
      .map(({ value }) => value)
      .sort(
        (left, right) =>
          right.timestamp.localeCompare(left.timestamp) || right.id.localeCompare(left.id),
      )
  }

  readInbox(id: string) {
    return this.writeInbox(async () => {
      const key = INBOX_PREFIX + id
      const item = await this.storage.get<HumanRoomInboxItem>(key)
      if (!item) return
      const mark = async (entry: HumanRoomInboxItem) => {
        if (entry.read) return
        await this.storage.set(
          INBOX_PREFIX + entry.id,
          { ...entry, read: true },
          Date.parse(entry.timestamp) + INBOX_RETENTION_MS,
        )
      }
      if (item.type === 'space.access_changed') {
        for (const child of await this.listInbox()) {
          if (sameSpaceRemoval(child, item)) await mark(child)
        }
      }
      await mark(item)
    })
  }

  /**
   * Drop handled records from the inbox. A removed record leaves no trace of its
   * own; the room, the invitation it was about, and the signed ticket are kept.
   */
  removeInbox(ids: readonly string[]) {
    const targets = [...new Set(ids)].filter(
      (id) => typeof id === 'string' && id.length > 0 && id.length <= 256,
    )
    if (!targets.length) return Promise.resolve({ removed: 0 })
    return this.writeInbox(async () => {
      let removed = 0
      for (const id of targets) {
        const key = INBOX_PREFIX + id
        if (!(await this.storage.get(key))) continue
        await this.storage.delete(key)
        removed++
      }
      return { removed }
    })
  }

  list() {
    return project(this.rooms.list(HUMAN_ACTOR))
  }

  /** What unbinding one peer would do to rooms on both sides of the pairing. */
  describePeerRoomImpact(nodeId: string) {
    return this.rooms.describePeerRoomImpact(nodeId)
  }

  /**
   * Settle every room relationship with one peer before the trust is revoked:
   * hosted memberships and owner rooms, our views of its rooms, invites, and
   * the cross-node Space bindings. Best-effort notifications to the peer are
   * time-boxed so an offline peer cannot stall the unbind.
   */
  cleanupPeerBeforeUnbind(
    nodeId: string,
    options: { notifyPeer?: boolean; notifyTimeoutMs?: number } = {},
  ) {
    return this.rooms.cleanupPeerBeforeUnbind(nodeId, options)
  }

  listHosted() {
    return this.rooms.listHosted()
  }

  async retireHosted(roomId: string) {
    return { eviction_at: await this.rooms.retire(roomId) }
  }

  invites() {
    return project(this.rooms.peekInvites(HUMAN_ACTOR))
  }

  /**
   * Drop queued room frames that target one unbound peer, together with the
   * per-frame relay-scope decisions they carried. Without this an unbound node
   * would be retried every second until the 23-hour envelope TTL expired.
   */
  async dropPeerOutbox(peerNodeId: string): Promise<number> {
    const scoped = (await this.node.getOutbox()).filter(
      (record) =>
        record.state !== 'acked' &&
        record.frame.target_node_ids.length === 1 &&
        record.frame.target_node_ids[0] === peerNodeId,
    )
    for (const record of scoped) {
      await this.storage.delete(RELAY_SCOPE_PREFIX + record.frame.event_id)
    }
    return this.node.dropOutboxForTarget(peerNodeId)
  }

  async create(
    input: HumanRoomInput,
    hostNodeId?: string,
  ): Promise<RoomView | Record<string, unknown>> {
    const name = input.name.trim()
    if (!name || name.length > 120 || !ROOM_KINDS.has(input.kind))
      throw new RoomError('invalid_params')
    const { kind, room_id, members_visible } = input
    if (hostNodeId && hostNodeId !== this.identity.node_id) {
      const peer = this.peers.peer(hostNodeId)
      if (peer?.enabled === false) throw new RoomError('peer_disabled')
      if (!peer?.identity.capabilities.host) throw new RoomError('host_disabled')
      return project(
        await this.rooms.createOnRemote(
          { kind, name, room_id, actor: HUMAN_ACTOR, host_node_id: hostNodeId },
          WAIT_MS,
        ),
      )
    }
    return project(
      await this.rooms.create({ kind, name, room_id, members_visible, actor: HUMAN_ACTOR }),
    )
  }

  async sync(roomId: string, hostNodeId: string): Promise<Record<string, unknown>> {
    return project(await this.rooms.sync(roomId, hostNodeId, HUMAN_ACTOR, WAIT_MS))
  }

  async action(
    roomId: string,
    hostNodeId: string,
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const leaving = action === 'room.leave' || action === 'space.leave'
    if (leaving) this.noteLocalLeave(roomId, hostNodeId)
    if (leaving && params.force_local === true) {
      // The RoomService decides from its raw view store, so a Space grant whose
      // lease just lapsed stays removable; a `peek` here would block that.
      return project(
        await this.rooms.action(
          { room_id: roomId, host_node_id: hostNodeId, actor: HUMAN_ACTOR, action, params },
          WAIT_MS,
        ),
      )
    }
    const view = this.view(roomId, hostNodeId)
    if (action === 'space.room.create') {
      if (view.kind !== 'space' || view.role === 'member' || hostNodeId !== this.identity.node_id)
        throw new RoomError('forbidden')
      const name = typeof params.name === 'string' ? params.name.trim() : ''
      const kind = params.kind as HumanRoomInput['kind']
      const childId = params.room_id ?? randomUUID()
      if (
        typeof childId !== 'string' ||
        !name ||
        name.length > 120 ||
        kind === 'space' ||
        !ROOM_KINDS.has(kind)
      )
        throw new RoomError('invalid_params')
      if ((await this.rooms.listHosted()).some((room) => room.room_id === childId))
        throw new RoomError('room_exists')
      const result = await this.rooms.action(
        {
          room_id: roomId,
          host_node_id: hostNodeId,
          actor: HUMAN_ACTOR,
          action,
          params: { ...params, kind, name, room_id: childId, host_node_id: hostNodeId },
        },
        WAIT_MS,
      )
      if (result.status === 'accepted')
        await this.rooms.create({
          room_id: childId,
          kind,
          name,
          actor: HUMAN_ACTOR,
          parent_space: { room_id: roomId, host_node_id: hostNodeId },
        })
      return project(result)
    }
    // Invitation tickets and special remote-host creation use the dedicated entry points.
    if (['room.create', 'members.issue_invite', 'space.issue_invite'].includes(action))
      throw new RoomError('invalid_action')
    const result = await this.rooms.action(
      { room_id: roomId, host_node_id: hostNodeId, actor: HUMAN_ACTOR, action, params },
      WAIT_MS,
    )
    // A leave the Host refused (for example transfer_owner_first) leaves the
    // member in the room: a later ack-driven removal must stay reportable.
    if (leaving && ['rejected', 'expired', 'failed', 'revoked'].includes(String(result.status)))
      this.forgetLocalLeave(roomId, hostNodeId)
    return project(result)
  }

  async issueInvite(input: HumanRoomInviteInput): Promise<Record<string, unknown>> {
    const peer = this.peers.peer(input.target_node_id)
    if (peer?.enabled === false) throw new RoomError('peer_disabled')
    if (
      input.target_node_id !== this.identity.node_id &&
      !peer?.actors.includes(input.target_actor)
    )
      throw new RoomError('unknown_target_actor')
    return project(await this.rooms.issueInvite({ ...input, actor: HUMAN_ACTOR }, WAIT_MS))
  }

  async respondInvite(inviteId: string, decision: 'accept' | 'decline') {
    return project(await this.rooms.respondInvite(inviteId, HUMAN_ACTOR, decision, WAIT_MS))
  }

  async post(
    roomId: string,
    hostNodeId: string,
    content: string,
    options: HumanRoomPostOptions = {},
  ): Promise<Record<string, unknown>> {
    const view = this.view(roomId, hostNodeId)
    const ids = [...new Set(options.attachmentIds ?? [])]
    if (ids.length > 8 || Buffer.byteLength(content) > 8192 || (!content.trim() && !ids.length))
      throw new RoomError('invalid_message')
    if (ids.some((id) => this.busyUploads.has(id))) throw new RoomError('operation_pending')
    for (const id of ids) this.busyUploads.add(id)
    try {
      const manifests = await Promise.all(
        ids.map(async (id) => {
          const manifest = await this.storage.get<ImAttachmentManifest>(UPLOAD_PREFIX + id)
          if (
            !isImAttachmentManifest(manifest, MAX_ATTACHMENT) ||
            manifest.room_id !== roomId ||
            manifest.target_node_id !== hostNodeId ||
            manifest.size > view.max_attachment_bytes
          )
            throw new RoomError('invalid_attachment')
          return manifest
        }),
      )
      const result = await this.rooms.post(
        {
          room_id: roomId,
          host_node_id: hostNodeId,
          speaker_actor: HUMAN_ACTOR,
          speaker_name: this.name,
          content,
          thread_root_id: options.thread_root_id,
          reply_to_id: options.reply_to_id,
          mentions: options.mentions,
          mention_all: options.mention_all,
          attachments: manifests,
          extra: { auto_generated: false },
        },
        WAIT_MS,
      )
      if (['accepted', 'duplicate', 'pending'].includes(String(result.status))) {
        for (const id of ids) await this.storage.delete(UPLOAD_PREFIX + id)
        if (
          hostNodeId !== this.identity.node_id &&
          result.status !== 'pending' &&
          this.attachments
        ) {
          const service = this.attachments
          const upload = Promise.allSettled(
            manifests.map((manifest) => service.uploadToTarget(manifest)),
          )
          this.attachmentJobs.add(upload)
          void upload.finally(() => this.attachmentJobs.delete(upload))
        }
      }
      return project(result)
    } finally {
      for (const id of ids) this.busyUploads.delete(id)
    }
  }

  async prepareAttachment(
    roomId: string,
    hostNodeId: string,
    filename: string,
    mime: string,
    bytes: Uint8Array,
  ) {
    const service = this.attachments
    if (!service) throw new RoomError('attachment_unavailable')
    const view = this.view(roomId, hostNodeId)
    const maxBytes = Math.min(MAX_ATTACHMENT, view.max_attachment_bytes)
    if (
      view.kind === 'space' ||
      !filename.trim() ||
      filename.length > 256 ||
      !/^[\w.+-]+\/[\w.+-]+$/.test(mime) ||
      mime.length > 120 ||
      bytes.length > maxBytes
    )
      throw new RoomError('invalid_attachment')
    const dir = await mkdtemp(join(tmpdir(), 'coworker-im-upload-'))
    const file = join(dir, 'input')
    try {
      await writeFile(file, bytes, { mode: 0o600, flag: 'wx' })
      const manifest = await service.prepareFile(file, {
        filename,
        mediaType: mime,
        roomId,
        hostNodeId,
        maxBytes,
      })
      await this.storage.set(UPLOAD_PREFIX + manifest.attachment_id, manifest, this.now() + TTL)
      return publicAttachment(manifest)
    } finally {
      await rm(file, { force: true })
      await rmdir(dir).catch(() => undefined)
    }
  }

  private attachmentManifest(
    roomId: string,
    hostNodeId: string,
    seq: number,
    attachmentId: string,
  ) {
    const view = this.view(roomId, hostNodeId)
    const message = view.messages.find(
      (row) => row.seq === seq && !row.recalled_at && row.seq >= view.history_visible_from_seq,
    )
    const manifest = message?.attachments.find(
      (item) =>
        isImAttachmentManifest(item, MAX_ATTACHMENT) &&
        item.attachment_id === attachmentId &&
        item.room_id === roomId &&
        item.target_node_id === hostNodeId &&
        item.source_node_id === message.speaker_node_id,
    ) as ImAttachmentManifest | undefined
    if (!manifest) throw new RoomError('attachment_not_found')
    return manifest
  }

  attachmentProgress(roomId: string, hostNodeId: string, seq: number, attachmentId: string) {
    const service = this.attachments
    if (!service) throw new RoomError('attachment_unavailable')
    const manifest = this.attachmentManifest(roomId, hostNodeId, seq, attachmentId)
    return { cachedBytes: service.cachedBytes(manifest), size: manifest.size }
  }

  async openAttachment(
    roomId: string,
    hostNodeId: string,
    seq: number,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    const manifest = this.attachmentManifest(roomId, hostNodeId, seq, attachmentId)
    const bytes = await this.readManifest(manifest, signal)
    // A concurrent kick, recall or policy change can invalidate the original permission.
    const current = this.attachmentManifest(roomId, hostNodeId, seq, attachmentId)
    if (current.sha256 !== manifest.sha256) throw new RoomError('attachment_not_found')
    return { ...publicAttachment(manifest), bytes }
  }

  async prepareDmAttachment(peerNodeId: string, filename: string, mime: string, bytes: Uint8Array) {
    const service = this.attachments
    if (!service) throw new RoomError('attachment_unavailable')
    const peer = this.peers.peer(peerNodeId)
    if (!peer) throw new RoomError('unknown_peer')
    if (peer.enabled === false) throw new RoomError('peer_disabled')
    if (
      !filename.trim() ||
      filename.length > 256 ||
      !/^[\w.+-]+\/[\w.+-]+$/.test(mime) ||
      mime.length > 120 ||
      bytes.length < 1 ||
      bytes.length > MAX_ATTACHMENT
    )
      throw new RoomError('invalid_attachment')
    const dir = await mkdtemp(join(tmpdir(), 'coworker-im-dm-upload-'))
    const file = join(dir, 'input')
    try {
      await writeFile(file, bytes, { mode: 0o600, flag: 'wx' })
      const manifest = await service.prepareFile(file, {
        filename,
        mediaType: mime,
        targetNodeId: peerNodeId,
        maxBytes: MAX_ATTACHMENT,
      })
      await this.storage.set(DM_UPLOAD_PREFIX + manifest.attachment_id, manifest, this.now() + TTL)
      return publicAttachment(manifest)
    } finally {
      await rm(file, { force: true })
      await rmdir(dir).catch(() => undefined)
    }
  }

  async withDmAttachments<T>(
    peerNodeId: string,
    attachmentIds: readonly string[],
    run: (manifests: ImAttachmentManifest[]) => Promise<{ commit: boolean; value: T }>,
  ): Promise<T> {
    if (!attachmentIds.length) {
      const result = await run([])
      return result.value
    }
    const ids = [...new Set(attachmentIds)]
    if (ids.length !== attachmentIds.length || ids.length > 8)
      throw new RoomError('invalid_attachment')
    if (ids.some((id) => this.busyUploads.has(id))) throw new RoomError('invalid_attachment')
    for (const id of ids) this.busyUploads.add(id)
    try {
      const manifests = await Promise.all(
        ids.map(async (id) => {
          const manifest = await this.storage.get<ImAttachmentManifest>(DM_UPLOAD_PREFIX + id)
          if (
            !isImAttachmentManifest(manifest, MAX_ATTACHMENT) ||
            manifest.room_id !== undefined ||
            manifest.source_node_id !== this.identity.node_id ||
            manifest.target_node_id !== peerNodeId
          )
            throw new RoomError('invalid_attachment')
          return manifest
        }),
      )
      const result = await run(manifests)
      if (result.commit) {
        for (const id of ids) await this.storage.delete(DM_UPLOAD_PREFIX + id)
      }
      return result.value
    } finally {
      for (const id of ids) this.busyUploads.delete(id)
    }
  }

  registerDmAttachment(manifest: ImAttachmentManifest): void {
    this.attachments?.registerManifest(manifest)
  }

  uploadDmAttachments(manifests: readonly ImAttachmentManifest[]): void {
    const service = this.attachments
    if (!service || this.closed || !manifests.length) return
    const upload = Promise.allSettled(manifests.map((manifest) => service.uploadToTarget(manifest)))
    this.attachmentJobs.add(upload)
    void upload.finally(() => this.attachmentJobs.delete(upload))
  }

  private dmAttachmentManifest(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
  ): ImAttachmentManifest {
    const peer = this.peers.peer(peerNodeId)
    if (!peer || !peer.actors.includes(actorId)) throw new RoomError('attachment_not_found')
    const manifest = this.peers.findDmAttachment(peerNodeId, actorId, messageId, attachmentId)
    const local = this.identity.node_id
    if (
      !manifest ||
      manifest.room_id !== undefined ||
      (manifest.source_node_id !== local && manifest.source_node_id !== peerNodeId) ||
      (manifest.target_node_id !== local && manifest.target_node_id !== peerNodeId)
    )
      throw new RoomError('attachment_not_found')
    return manifest
  }

  dmAttachmentProgress(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
  ) {
    const service = this.attachments
    if (!service) throw new RoomError('attachment_unavailable')
    const manifest = this.dmAttachmentManifest(peerNodeId, actorId, messageId, attachmentId)
    return { cachedBytes: service.cachedBytes(manifest), size: manifest.size }
  }

  async openDmAttachment(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    const manifest = this.dmAttachmentManifest(peerNodeId, actorId, messageId, attachmentId)
    const bytes = await this.readManifest(manifest, signal)
    // A concurrent deleteDm or peer removal invalidates the original authorization.
    const current = this.dmAttachmentManifest(peerNodeId, actorId, messageId, attachmentId)
    if (current.sha256 !== manifest.sha256) throw new RoomError('attachment_not_found')
    return { ...publicAttachment(manifest), bytes }
  }

  private registerViewManifests(roomId: string, hostNodeId: string) {
    const view = this.rooms.peek(roomId, hostNodeId, HUMAN_ACTOR)
    if (!view || !this.attachments) return
    for (const message of view.messages) {
      for (const manifest of message.attachments) {
        if (
          isImAttachmentManifest(manifest, MAX_ATTACHMENT) &&
          manifest.room_id === roomId &&
          manifest.target_node_id === hostNodeId &&
          manifest.source_node_id === message.speaker_node_id
        )
          this.attachments.registerManifest(manifest)
      }
    }
  }

  private async readManifest(
    manifest: ImAttachmentManifest,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const key = JSON.stringify([manifest.attachment_id, manifest.sha256, manifest.blob_token])
    signal?.throwIfAborted()
    let active = this.activeDownloads.get(key)
    if (active?.controller.signal.aborted) {
      await active.transfer.catch(() => undefined)
      return this.readManifest(manifest, signal)
    }
    if (!active) {
      if (!this.attachments || this.closed) throw new RoomError('attachment_unavailable')
      const controller = new AbortController()
      const transfer = this.attachments.read(manifest, controller.signal).finally(() => {
        this.activeDownloads.delete(key)
      })
      active = { controller, transfer, users: 0 }
      this.activeDownloads.set(key, active)
    }
    active.users++
    let onAbort: (() => void) | undefined
    try {
      if (!signal) return await active.transfer
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      return await Promise.race([active.transfer, cancelled])
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      if (--active.users === 0) active.controller.abort()
    }
  }

  private async checkBlobRequester(attachmentId: string, token: string, requester: string) {
    for (const room of await this.rooms.listHosted()) {
      const manifest = this.rooms.hostedAttachment(room.room_id, attachmentId, requester)
      if (!isImAttachmentManifest(manifest, MAX_ATTACHMENT) || manifest.blob_token !== token)
        continue
      this.attachments?.registerManifest(manifest)
      if (manifest.source_node_id !== this.identity.node_id) await this.readManifest(manifest)
      const verified = this.rooms.hostedAttachment(room.room_id, attachmentId, requester)
      if (verified?.sha256 === manifest.sha256 && verified.blob_token === manifest.blob_token)
        return
      throw new RoomError('attachment_not_found')
    }
    for (const room of this.rooms.list(HUMAN_ACTOR)) {
      if (requester !== room.host_node_id) continue
      const authorized = room.messages.some(
        (message) =>
          !message.recalled_at &&
          message.speaker_node_id === this.identity.node_id &&
          message.attachments.some(
            (item) =>
              isImAttachmentManifest(item, MAX_ATTACHMENT) &&
              item.attachment_id === attachmentId &&
              item.blob_token === token &&
              item.room_id === room.room_id &&
              item.target_node_id === requester &&
              item.source_node_id === message.speaker_node_id,
          ),
      )
      if (authorized) return
    }
    if (this.peers.hasAuthorizedDmBlob(attachmentId, token, requester)) return
    throw new RoomError('attachment_not_found')
  }

  private view(roomId: string, hostNodeId: string): RoomView {
    const view = this.rooms.peek(roomId, hostNodeId, HUMAN_ACTOR)
    if (!view) throw new RoomError('not_room_member')
    return view
  }
}
