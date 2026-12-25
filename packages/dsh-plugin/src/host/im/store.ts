import { DatabaseSync } from 'node:sqlite'
import { isImAttachmentManifest, type ImAttachmentManifest } from '@virtualbeings/im-proto/node'
import type {
  A2aAgentCard,
  ImNodeIdentityPublic,
  PeerRelayFrame,
} from '@virtualbeings/im-proto/wire'
import { MAX_DM_FILE_BYTES } from '../../wire.js'
import type { HumanImMessage } from './runtime.js'

export interface DmAttachmentRef {
  attachmentId: string
  filename: string
  size: number
  mime: string
}

export type PeerPairingState = 'paired' | 'pending_outbound'

export interface StoredPeer {
  identity: ImNodeIdentityPublic
  endpoint: string
  /** Remote name from the pairing bundle. */
  name: string
  /** Local custom display name; does not change the remote cryptographic identity. */
  displayName?: string
  actors: string[]
  roomDm?: true
  /** Missing means enabled, for peers stored before this switch existed. */
  enabled?: boolean
  /** The user replaced the pairing-bundle endpoint with an explicit direct endpoint. */
  endpointOverride?: true
  /** Missing means paired (compatible with legacy records). */
  pairingState?: PeerPairingState
  pendingTokenId?: string
  pendingExpiresAt?: string
  pairedAt?: string
  updatedAt?: string
  lastVerifiedAt?: string
  lastError?: PeerDeliveryErrorCode
  lastErrorAt?: string
}

export type HumanInboundMode = 'auto' | 'direct_https' | 'outbound_only'
export type HumanPairInviteMode = 'confirm' | 'auto_accept'
export type HumanPairInviteStatus = 'active' | 'claimed' | 'consumed' | 'revoked' | 'expired'
export type HumanPairRequestStatus = 'pending' | 'accepted' | 'declined' | 'expired'

export interface StoredPairInvite {
  tokenId: string
  hopAuthKey: string
  tokenVerifier: string
  label?: string
  mode: HumanPairInviteMode
  maxUses: number
  usedCount: number
  createdAt: string
  expiresAt: string
  revokedAt?: string
}

export interface StoredPairRequest {
  requestId: string
  tokenId: string
  inviteLabel?: string
  requesterCard: A2aAgentCard
  requesterIdentity: ImNodeIdentityPublic
  requesterName: string
  requesterEndpoint?: string
  requesterReachability?: 'direct' | 'outbound_only'
  requesterActors: string[]
  requesterRoomDm?: true
  note?: string
  loopbackWarning?: true
  createdAt: string
  expiresAt: string
  status: HumanPairRequestStatus
}

export interface StoredOutboundPairAttempt {
  peerNodeId: string
  tokenId: string
  hopAuthKey: string
  requestId: string
  frame: PeerRelayFrame
  expiresAt: string
}

/** Fixed, non-sensitive failure categories for passive connectivity health. */
export type PeerDeliveryErrorCode = 'unreachable' | 'unauthorized' | 'relay_error' | 'rejected'

export interface PendingMessage {
  sequence: number
  peerNodeId: string
  frame: string
  attempts: number
  expiresAt: number
}

export interface PeerDmCounts {
  nodeId: string
  queued: number
  failed: number
  /** Earliest retry time among queued rows, in epoch milliseconds. */
  nextAttemptAt?: number
}

export interface RoomDmScope {
  roomId: string
  hostNodeId: string
  peerNodeId: string
  actorId: string
}

export type HumanRoomDmMessage = HumanImMessage & RoomDmScope

export const DM_HISTORY_LIMIT = 100
const MAX_PENDING_MESSAGES = 256
const ROOM_DM_SCOPE_COLUMNS = 'room_id, host_node_id, peer_node_id, actor_id'
const ROOM_DM_SCOPE_WHERE = 'room_id = ? AND host_node_id = ? AND peer_node_id = ? AND actor_id = ?'
const ROOM_DM_SCOPE_PROJECTION =
  'room_id AS roomId, host_node_id AS hostNodeId, peer_node_id AS peerNodeId, actor_id AS actorId'

function roomDmScopeArgs({ roomId, hostNodeId, peerNodeId, actorId }: RoomDmScope) {
  return [roomId, hostNodeId, peerNodeId, actorId] as const
}

function parseDmManifests(raw: unknown): ImAttachmentManifest[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is ImAttachmentManifest =>
      isImAttachmentManifest(item, MAX_DM_FILE_BYTES),
    )
  } catch {
    return []
  }
}

export function publicDmAttachments(
  manifests: readonly ImAttachmentManifest[],
): DmAttachmentRef[] | undefined {
  if (!manifests.length) return undefined
  return manifests.map((manifest) => ({
    attachmentId: manifest.attachment_id,
    filename: manifest.filename,
    size: manifest.size,
    mime: manifest.media_type,
  }))
}

type StoredDmRow = Omit<HumanImMessage, 'attachments'> & { attachments_json?: string | null }

function projectDmRow(row: StoredDmRow): HumanImMessage {
  const { attachments_json, ...rest } = row
  const attachments = publicDmAttachments(parseDmManifests(attachments_json))
  return attachments ? { ...rest, attachments } : rest
}

/** Queued messages and their encrypted frames share a row for crash-safe writes. */
export class HumanImStore {
  private readonly db: DatabaseSync

  constructor(filename: string) {
    const db = new DatabaseSync(filename)
    try {
      db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS human_identity (
          slot INTEGER PRIMARY KEY CHECK (slot = 1),
          node_id TEXT NOT NULL,
          port INTEGER
        );
        CREATE TABLE IF NOT EXISTS human_peers (
          node_id TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS human_dm (
          sequence INTEGER PRIMARY KEY,
          id TEXT NOT NULL,
          peer_node_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          direction TEXT NOT NULL,
          text TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          status TEXT NOT NULL,
          attachments_json TEXT,
          event_id TEXT,
          frame TEXT,
          expires_at INTEGER,
          next_attempt INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          UNIQUE (peer_node_id, actor_id, direction, id),
          UNIQUE (peer_node_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS human_dm_history
          ON human_dm (peer_node_id, actor_id, timestamp DESC, sequence DESC);
        CREATE INDEX IF NOT EXISTS human_dm_outbox
          ON human_dm (next_attempt) WHERE status = 'queued';
        CREATE TABLE IF NOT EXISTS human_room_dm (
          sequence INTEGER PRIMARY KEY,
          id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          host_node_id TEXT NOT NULL,
          peer_node_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          direction TEXT NOT NULL,
          text TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          status TEXT NOT NULL,
          origin_node_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          UNIQUE (${ROOM_DM_SCOPE_COLUMNS}, origin_node_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS human_room_dm_history
          ON human_room_dm (${ROOM_DM_SCOPE_COLUMNS}, timestamp DESC, sequence DESC);
        CREATE TABLE IF NOT EXISTS human_pair_invites (
          token_id TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS human_pair_requests (
          request_id TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS human_pair_outbound (
          peer_node_id TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `)
      const dmColumns = db.prepare('PRAGMA table_info(human_dm)').all() as Array<{ name?: string }>
      if (!dmColumns.some((column) => column.name === 'attachments_json')) {
        db.exec('ALTER TABLE human_dm ADD COLUMN attachments_json TEXT')
      }
      const identityColumns = db.prepare('PRAGMA table_info(human_identity)').all() as Array<{
        name?: string
      }>
      if (!identityColumns.some((column) => column.name === 'public_endpoint')) {
        db.exec('ALTER TABLE human_identity ADD COLUMN public_endpoint TEXT')
      }
      if (!identityColumns.some((column) => column.name === 'inbound_mode')) {
        db.exec("ALTER TABLE human_identity ADD COLUMN inbound_mode TEXT NOT NULL DEFAULT 'auto'")
      }
    } catch (error) {
      db.close()
      throw error
    }
    this.db = db
  }

  settings():
    | {
        node_id: string
        port: number | null
        public_endpoint: string | null
        inbound_mode: HumanInboundMode
      }
    | undefined {
    const row = this.db
      .prepare(
        'SELECT node_id, port, public_endpoint, inbound_mode FROM human_identity WHERE slot = 1',
      )
      .get() as
      | {
          node_id: string
          port: number | null
          public_endpoint?: string | null
          inbound_mode?: string | null
        }
      | undefined
    if (!row) return undefined
    const mode =
      row.inbound_mode === 'direct_https' || row.inbound_mode === 'outbound_only'
        ? row.inbound_mode
        : 'auto'
    return {
      node_id: row.node_id,
      port: row.port,
      public_endpoint: row.public_endpoint ?? null,
      inbound_mode: mode,
    }
  }

  bindIdentity(nodeId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO human_identity (slot, node_id) VALUES (1, ?)')
      .run(nodeId)
    if (this.settings()?.node_id !== nodeId) throw new Error('human_identity_mismatch')
  }

  retainPort(port: number): void {
    this.db.prepare('UPDATE human_identity SET port = ? WHERE slot = 1 AND port IS NULL').run(port)
    if (this.settings()?.port !== port) throw new Error('human_im_port_changed')
  }

  setPort(port: number): void {
    this.db.prepare('UPDATE human_identity SET port = ? WHERE slot = 1').run(port)
  }

  setNetworkSettings(patch: {
    publicEndpoint?: string | null
    inboundMode?: HumanInboundMode
  }): void {
    if (patch.publicEndpoint !== undefined) {
      this.db
        .prepare('UPDATE human_identity SET public_endpoint = ? WHERE slot = 1')
        .run(patch.publicEndpoint)
    }
    if (patch.inboundMode !== undefined) {
      this.db
        .prepare('UPDATE human_identity SET inbound_mode = ? WHERE slot = 1')
        .run(patch.inboundMode)
    }
  }

  peers(): StoredPeer[] {
    const rows = this.db.prepare('SELECT value FROM human_peers ORDER BY node_id').all()
    return rows.map((row) => JSON.parse(String(row.value)) as StoredPeer)
  }

  peer(nodeId: string): StoredPeer | undefined {
    const row = this.db.prepare('SELECT value FROM human_peers WHERE node_id = ?').get(nodeId)
    return row ? (JSON.parse(String(row.value)) as StoredPeer) : undefined
  }

  savePeer(peer: StoredPeer): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.peer(peer.identity.node_id)
      const old = current?.identity
      const next = peer.identity
      const valid =
        !old ||
        (old.public_key === next.public_key &&
          (next.enc_key_epoch > old.enc_key_epoch ||
            (next.enc_key_epoch === old.enc_key_epoch &&
              next.enc_public_key === old.enc_public_key)))
      if (valid) {
        // Re-pairing refreshes the remote identity, endpoint, and actor list, but
        // must never discard local notes, local enablement, or downgrade an already-paired peer.
        const wasPaired = current !== undefined && current.pairingState !== 'pending_outbound'
        const pairingState: PeerPairingState | undefined =
          peer.pairingState === 'pending_outbound' && !wasPaired ? 'pending_outbound' : undefined
        const value: StoredPeer = current
          ? {
              ...peer,
              ...(current.displayName !== undefined ? { displayName: current.displayName } : {}),
              ...(current.enabled !== undefined ? { enabled: current.enabled } : {}),
              ...(current.endpointOverride === true && current.endpoint
                ? { endpoint: current.endpoint, endpointOverride: true as const }
                : {}),
              ...(current.pairedAt !== undefined ? { pairedAt: current.pairedAt } : {}),
              ...(current.lastVerifiedAt !== undefined
                ? { lastVerifiedAt: current.lastVerifiedAt }
                : {}),
              ...(current.lastError !== undefined ? { lastError: current.lastError } : {}),
              ...(current.lastErrorAt !== undefined ? { lastErrorAt: current.lastErrorAt } : {}),
              updatedAt: peer.updatedAt ?? new Date().toISOString(),
            }
          : { ...peer }
        if (pairingState === 'pending_outbound') {
          value.pairingState = 'pending_outbound'
        } else {
          delete value.pairingState
          delete value.pendingTokenId
          delete value.pendingExpiresAt
        }
        this.db
          .prepare(
            `INSERT INTO human_peers (node_id, value) VALUES (?, ?)
            ON CONFLICT (node_id) DO UPDATE SET value = excluded.value`,
          )
          .run(next.node_id, JSON.stringify(value))
      }
      this.db.exec('COMMIT')
      return valid
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Atomically read, change, and persist one peer. Returns undefined when the peer is gone. */
  updatePeer(nodeId: string, mutate: (peer: StoredPeer) => StoredPeer): StoredPeer | undefined {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const peer = this.peer(nodeId)
      let next: StoredPeer | undefined
      if (peer) {
        next = mutate(peer)
        this.db
          .prepare('UPDATE human_peers SET value = ? WHERE node_id = ?')
          .run(JSON.stringify(next), nodeId)
      }
      this.db.exec('COMMIT')
      return next
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Remove one peer and its local conversation rows. Without a purge, queued
   * outbound frames become failed so they can never leak to a re-paired stranger,
   * while received history and already-sent messages are kept.
   */
  deletePeer(nodeId: string, options: { purgeDmHistory?: boolean } = {}): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const deleted = this.db.prepare('DELETE FROM human_peers WHERE node_id = ?').run(nodeId)
      this.db.prepare('DELETE FROM human_pair_outbound WHERE peer_node_id = ?').run(nodeId)
      if (options.purgeDmHistory === true) {
        this.db.prepare('DELETE FROM human_dm WHERE peer_node_id = ?').run(nodeId)
      } else {
        this.db
          .prepare(
            `UPDATE human_dm SET status = 'failed', frame = NULL, next_attempt = NULL,
              expires_at = NULL
            WHERE peer_node_id = ? AND status = 'queued'`,
          )
          .run(nodeId)
      }
      this.db.exec('COMMIT')
      return Number(deleted.changes) > 0
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Outbound direct-message backlog per peer, without exposing frame contents. */
  dmOutboxCounts(): PeerDmCounts[] {
    const rows = this.db
      .prepare(
        `SELECT peer_node_id AS nodeId,
          sum(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
          sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
          min(CASE WHEN status = 'queued' THEN next_attempt END) AS nextAttemptAt
        FROM human_dm WHERE direction = 'outbound'
        GROUP BY peer_node_id
        ORDER BY peer_node_id`,
      )
      .all() as unknown as PeerDmCounts[]
    return rows.map((row) => ({
      nodeId: row.nodeId,
      queued: Number(row.queued) || 0,
      failed: Number(row.failed) || 0,
      ...(typeof row.nextAttemptAt === 'number' ? { nextAttemptAt: row.nextAttemptAt } : {}),
    }))
  }

  /** Make queued direct messages due for one peer or all peers. */
  flushDueDm(now: number, peerNodeId?: string): number {
    const result =
      peerNodeId === undefined
        ? this.db.prepare(`UPDATE human_dm SET next_attempt = ? WHERE status = 'queued'`).run(now)
        : this.db
            .prepare(
              `UPDATE human_dm SET next_attempt = ? WHERE status = 'queued' AND peer_node_id = ?`,
            )
            .run(now, peerNodeId)
    return Number(result.changes)
  }

  /**
   * Drop failed outbound rows only. Sent and received history is never touched:
   * those rows are the user's conversation record, not queue state.
   */
  dropFailedDm(peerNodeId?: string): number {
    const result =
      peerNodeId === undefined
        ? this.db
            .prepare(`DELETE FROM human_dm WHERE status = 'failed' AND direction = 'outbound'`)
            .run()
        : this.db
            .prepare(
              `DELETE FROM human_dm
              WHERE status = 'failed' AND direction = 'outbound' AND peer_node_id = ?`,
            )
            .run(peerNodeId)
    return Number(result.changes)
  }

  messages(peerNodeId: string, actorId: string, limit: number): HumanImMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, peer_node_id AS peerNodeId, actor_id AS actorId, direction, text,
        timestamp, status, attachments_json FROM human_dm WHERE peer_node_id = ? AND actor_id = ?
        ORDER BY timestamp DESC, sequence DESC LIMIT ?`,
      )
      .all(peerNodeId, actorId, limit) as unknown as StoredDmRow[]
    return rows.map(projectDmRow).reverse()
  }

  /** Locate one persisted DM attachment manifest without exposing it to the renderer. */
  findDmAttachment(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
  ): ImAttachmentManifest | undefined {
    const rows = this.db
      .prepare(
        `SELECT attachments_json FROM human_dm
        WHERE peer_node_id = ? AND actor_id = ? AND id = ? AND attachments_json IS NOT NULL`,
      )
      .all(peerNodeId, actorId, messageId) as Array<{ attachments_json?: string | null }>
    for (const row of rows) {
      const found = parseDmManifests(row.attachments_json).find(
        (manifest) => manifest.attachment_id === attachmentId,
      )
      if (found) return found
    }
    return undefined
  }

  /** Return persisted DM manifests for an outbound sequence so chunks upload upon delivery. */
  dmManifestsForSequence(sequence: number): ImAttachmentManifest[] {
    const row = this.db
      .prepare('SELECT attachments_json FROM human_dm WHERE sequence = ?')
      .get(sequence) as { attachments_json?: string | null } | undefined
    return parseDmManifests(row?.attachments_json)
  }

  /** Authorize a peer's `peer.blob.request` for a persisted 1v1 DM attachment. */
  hasAuthorizedDmBlob(attachmentId: string, blobToken: string, requesterNodeId: string): boolean {
    const peer = this.peer(requesterNodeId)
    if (!peer || peer.enabled === false) return false
    const rows = this.db
      .prepare(
        `SELECT attachments_json FROM human_dm
        WHERE peer_node_id = ? AND attachments_json IS NOT NULL`,
      )
      .all(requesterNodeId) as Array<{ attachments_json?: string | null }>
    return rows.some((row) =>
      parseDmManifests(row.attachments_json).some(
        (manifest) =>
          manifest.attachment_id === attachmentId &&
          manifest.blob_token === blobToken &&
          manifest.room_id === undefined &&
          (manifest.source_node_id === requesterNodeId ||
            manifest.target_node_id === requesterNodeId),
      ),
    )
  }

  /** Delete one direct conversation's local history, including any queued delivery rows. */
  deleteDm(peerNodeId: string, actorId: string): number {
    const result = this.db
      .prepare('DELETE FROM human_dm WHERE peer_node_id = ? AND actor_id = ?')
      .run(peerNodeId, actorId)
    return Number(result.changes)
  }

  chatPreviews(): { latest: HumanImMessage[]; inbound: HumanImMessage[] } {
    const latest = this.db.prepare(`
      SELECT id, peer_node_id AS peerNodeId, actor_id AS actorId, direction, substr(text, 1, 240) AS text,
        timestamp, status, attachments_json FROM human_dm
      WHERE peer_node_id = ? AND actor_id = ?
      ORDER BY timestamp DESC, sequence DESC LIMIT 1
    `)
    const inbound = this.db.prepare(`
      SELECT id, peer_node_id AS peerNodeId, actor_id AS actorId, direction, '' AS text,
        timestamp, status FROM (
          SELECT sequence, id, peer_node_id, actor_id, direction, timestamp, status
          FROM human_dm WHERE peer_node_id = ? AND actor_id = ?
          ORDER BY timestamp DESC, sequence DESC LIMIT ?
        ) WHERE direction = 'inbound'
      ORDER BY sequence DESC LIMIT 1
    `)
    const latestRows: HumanImMessage[] = []
    const inboundRows: HumanImMessage[] = []
    for (const peer of this.peers()) {
      for (const actor of peer.actors) {
        const row = latest.get(peer.identity.node_id, actor)
        if (row) latestRows.push(projectDmRow(row as unknown as StoredDmRow))
        const received = inbound.get(peer.identity.node_id, actor, DM_HISTORY_LIMIT)
        if (received) inboundRows.push(received as unknown as HumanImMessage)
      }
    }
    return { latest: latestRows, inbound: inboundRows }
  }

  roomDmMessages(scope: RoomDmScope, limit: number): HumanRoomDmMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, ${ROOM_DM_SCOPE_PROJECTION}, direction, text, timestamp, status
         FROM human_room_dm WHERE ${ROOM_DM_SCOPE_WHERE}
         ORDER BY timestamp DESC, sequence DESC LIMIT ?`,
      )
      .all(...roomDmScopeArgs(scope), limit)
    return (rows as unknown as HumanRoomDmMessage[]).reverse()
  }

  /** Delete one room-scoped private conversation without touching the room or other threads. */
  deleteRoomDm(scope: RoomDmScope): number {
    const result = this.db
      .prepare(`DELETE FROM human_room_dm WHERE ${ROOM_DM_SCOPE_WHERE}`)
      .run(...roomDmScopeArgs(scope))
    return Number(result.changes)
  }

  roomDmPreviews(): { latest: HumanRoomDmMessage[]; inbound: HumanRoomDmMessage[] } {
    const scopes = this.db
      .prepare(
        `SELECT DISTINCT ${ROOM_DM_SCOPE_PROJECTION} FROM human_room_dm
         ORDER BY ${ROOM_DM_SCOPE_COLUMNS}`,
      )
      .all() as unknown as RoomDmScope[]
    const latest = this.db.prepare(`
      SELECT id, ${ROOM_DM_SCOPE_PROJECTION}, direction, substr(text, 1, 240) AS text,
        timestamp, status FROM human_room_dm WHERE ${ROOM_DM_SCOPE_WHERE}
      ORDER BY timestamp DESC, sequence DESC LIMIT 1
    `)
    const inbound = this.db.prepare(`
      SELECT id, ${ROOM_DM_SCOPE_PROJECTION}, direction, '' AS text, timestamp, status FROM (
        SELECT sequence, id, ${ROOM_DM_SCOPE_COLUMNS}, direction, timestamp, status
        FROM human_room_dm WHERE ${ROOM_DM_SCOPE_WHERE}
        ORDER BY timestamp DESC, sequence DESC LIMIT ?
      ) WHERE direction = 'inbound'
      ORDER BY sequence DESC LIMIT 1
    `)
    const latestRows: HumanRoomDmMessage[] = []
    const inboundRows: HumanRoomDmMessage[] = []
    for (const scope of scopes) {
      const args = roomDmScopeArgs(scope)
      const row = latest.get(...args)
      if (row) latestRows.push(row as unknown as HumanRoomDmMessage)
      const received = inbound.get(...args, DM_HISTORY_LIMIT)
      if (received) inboundRows.push(received as unknown as HumanRoomDmMessage)
    }
    return { latest: latestRows, inbound: inboundRows }
  }

  /** Store endpoint history atomically with the signed event identity used for replay detection. */
  saveRoomDm(message: HumanRoomDmMessage, originNodeId: string, eventId: string): boolean {
    const inserted = this.db
      .prepare(
        `INSERT INTO human_room_dm (id, ${ROOM_DM_SCOPE_COLUMNS}, direction, text, timestamp,
          status, origin_node_id, event_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (${ROOM_DM_SCOPE_COLUMNS}, origin_node_id, event_id) DO NOTHING`,
      )
      .run(
        message.id,
        ...roomDmScopeArgs(message),
        message.direction,
        message.text,
        message.timestamp,
        message.status,
        originNodeId,
        eventId,
      )
    return inserted.changes > 0
  }

  receive(
    message: HumanImMessage,
    eventId: string,
    manifests: readonly ImAttachmentManifest[] = [],
  ): boolean {
    const attachmentsJson = manifests.length ? JSON.stringify(manifests) : null
    const inserted = this.db
      .prepare(
        `INSERT INTO human_dm (id, peer_node_id, actor_id, direction, text, timestamp, status,
        attachments_json, event_id)
        VALUES (?, ?, ?, 'inbound', ?, ?, 'received', ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        message.id,
        message.peerNodeId,
        message.actorId,
        message.text,
        message.timestamp,
        attachmentsJson,
        eventId,
      )
    return inserted.changes > 0
  }

  enqueue(
    message: HumanImMessage,
    frame: string,
    now: number,
    expiresAt: number,
    manifests: readonly ImAttachmentManifest[] = [],
  ): PendingMessage | undefined {
    const attachmentsJson = manifests.length ? JSON.stringify(manifests) : null
    const queued = this.db
      .prepare(
        `INSERT INTO human_dm (id, peer_node_id, actor_id, direction, text, timestamp, status,
        attachments_json, frame, next_attempt, expires_at)
        SELECT ?, ?, ?, 'outbound', ?, ?, 'queued', ?, ?, ?, ?
        WHERE (SELECT count(*) FROM human_dm WHERE status = 'queued') < ?`,
      )
      .run(
        message.id,
        message.peerNodeId,
        message.actorId,
        message.text,
        message.timestamp,
        attachmentsJson,
        frame,
        now,
        expiresAt,
        MAX_PENDING_MESSAGES,
      )
    if (!queued.changes) return undefined
    return {
      sequence: Number(queued.lastInsertRowid),
      peerNodeId: message.peerNodeId,
      frame,
      attempts: 0,
      expiresAt,
    }
  }

  due(now: number, limit: number): PendingMessage[] {
    return this.db
      .prepare(
        `SELECT sequence, peer_node_id AS peerNodeId, frame, attempts, expires_at AS expiresAt
        FROM human_dm WHERE status = 'queued' AND next_attempt <= ?
        ORDER BY next_attempt, sequence LIMIT ?`,
      )
      .all(now, limit) as unknown as PendingMessage[]
  }

  defer(message: PendingMessage, nextAttempt: number): void {
    this.db
      .prepare(
        `UPDATE human_dm SET attempts = attempts + 1, next_attempt = ?
      WHERE sequence = ? AND status = 'queued'`,
      )
      .run(nextAttempt, message.sequence)
  }

  finish(sequence: number, status: 'sent' | 'failed'): void {
    this.db
      .prepare(
        `UPDATE human_dm SET status = ?, frame = NULL, next_attempt = NULL, expires_at = NULL
      WHERE sequence = ? AND status = 'queued'`,
      )
      .run(status, sequence)
  }

  pairInvites(): StoredPairInvite[] {
    const rows = this.db.prepare('SELECT value FROM human_pair_invites').all()
    return rows.map((row) => JSON.parse(String(row.value)) as StoredPairInvite)
  }

  pairInvite(tokenId: string): StoredPairInvite | undefined {
    const row = this.db
      .prepare('SELECT value FROM human_pair_invites WHERE token_id = ?')
      .get(tokenId)
    return row ? (JSON.parse(String(row.value)) as StoredPairInvite) : undefined
  }

  pairRequests(): StoredPairRequest[] {
    const rows = this.db.prepare('SELECT value FROM human_pair_requests').all()
    return rows.map((row) => JSON.parse(String(row.value)) as StoredPairRequest)
  }

  pairRequest(requestId: string): StoredPairRequest | undefined {
    const row = this.db
      .prepare('SELECT value FROM human_pair_requests WHERE request_id = ?')
      .get(requestId)
    return row ? (JSON.parse(String(row.value)) as StoredPairRequest) : undefined
  }

  createPairInvite(invite: StoredPairInvite, maxActive: number, now: number): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.pairInvites()
      const activeCount = existing.filter(
        (item) =>
          !item.revokedAt && item.usedCount < item.maxUses && Date.parse(item.expiresAt) > now,
      ).length
      if (activeCount >= maxActive) {
        this.db.exec('COMMIT')
        return false
      }
      this.db
        .prepare('INSERT INTO human_pair_invites (token_id, value) VALUES (?, ?)')
        .run(invite.tokenId, JSON.stringify(invite))
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  revokePairInvite(tokenId: string, nowIso: string): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const invite = this.pairInvite(tokenId)
      if (!invite) {
        this.db.exec('COMMIT')
        return false
      }
      if (!invite.revokedAt) {
        this.db
          .prepare('UPDATE human_pair_invites SET value = ? WHERE token_id = ?')
          .run(JSON.stringify({ ...invite, revokedAt: nowIso }), tokenId)
      }
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  canAcceptPairInviteHeader(tokenId: string, requesterNodeId: string, now: number): boolean {
    const invite = this.pairInvite(tokenId)
    if (
      !invite ||
      invite.revokedAt ||
      invite.usedCount >= invite.maxUses ||
      Date.parse(invite.expiresAt) <= now
    ) {
      return false
    }
    const requests = this.pairRequests()
    let pendingForToken = 0
    let duplicate = false
    for (const req of requests) {
      if (req.tokenId !== tokenId || req.status !== 'pending' || Date.parse(req.expiresAt) <= now)
        continue
      pendingForToken += 1
      if (req.requesterIdentity.node_id === requesterNodeId) duplicate = true
    }
    return duplicate || invite.usedCount + pendingForToken < invite.maxUses
  }

  acceptInboundPairRequest(input: {
    tokenId: string
    request: Omit<StoredPairRequest, 'inviteLabel' | 'expiresAt' | 'status'>
    peerToSave: StoredPeer
    maxPending: number
    now: number
  }):
    | { outcome: 'paired' }
    | { outcome: 'pending'; requestId: string }
    | { outcome: 'duplicate'; requestId: string }
    | { outcome: 'auth_failed' }
    | { outcome: 'queue_full' } {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const invite = this.pairInvite(input.tokenId)
      if (
        !invite ||
        invite.revokedAt ||
        invite.usedCount >= invite.maxUses ||
        Date.parse(invite.expiresAt) <= input.now
      ) {
        this.db.exec('COMMIT')
        return { outcome: 'auth_failed' }
      }
      const nodeId = input.peerToSave.identity.node_id
      const currentPeer = this.peer(nodeId)
      const oldId = currentPeer?.identity
      const nextId = input.peerToSave.identity
      if (
        oldId &&
        (oldId.public_key !== nextId.public_key ||
          oldId.enc_key_epoch > nextId.enc_key_epoch ||
          (oldId.enc_key_epoch === nextId.enc_key_epoch &&
            oldId.enc_public_key !== nextId.enc_public_key))
      ) {
        this.db.exec('COMMIT')
        return { outcome: 'auth_failed' }
      }
      if (currentPeer?.enabled === false && invite.mode === 'auto_accept') {
        this.db.exec('COMMIT')
        return { outcome: 'auth_failed' }
      }
      if (
        currentPeer &&
        currentPeer.enabled !== false &&
        currentPeer.pairingState !== 'pending_outbound'
      ) {
        const merged: StoredPeer = {
          ...input.peerToSave,
          ...(currentPeer.displayName !== undefined
            ? { displayName: currentPeer.displayName }
            : {}),
          ...(currentPeer.endpointOverride === true && currentPeer.endpoint
            ? { endpoint: currentPeer.endpoint, endpointOverride: true as const }
            : {}),
          ...(currentPeer.pairedAt !== undefined ? { pairedAt: currentPeer.pairedAt } : {}),
          ...(currentPeer.lastVerifiedAt !== undefined
            ? { lastVerifiedAt: currentPeer.lastVerifiedAt }
            : {}),
          updatedAt: new Date(input.now).toISOString(),
        }
        delete merged.pairingState
        delete merged.pendingTokenId
        delete merged.pendingExpiresAt
        this.db
          .prepare(
            `INSERT INTO human_peers (node_id, value) VALUES (?, ?)
             ON CONFLICT (node_id) DO UPDATE SET value = excluded.value`,
          )
          .run(nodeId, JSON.stringify(merged))
        this.db.exec('COMMIT')
        return { outcome: 'paired' }
      }

      const activePending = this.pairRequests().filter(
        (item) => item.status === 'pending' && Date.parse(item.expiresAt) > input.now,
      )
      const duplicate = activePending.find(
        (item) => item.tokenId === input.tokenId && item.requesterIdentity.node_id === nodeId,
      )
      if (duplicate) {
        this.db.exec('COMMIT')
        return { outcome: 'duplicate', requestId: duplicate.requestId }
      }

      const pendingForToken = activePending.filter((item) => item.tokenId === input.tokenId).length
      if (invite.usedCount + pendingForToken >= invite.maxUses) {
        this.db.exec('COMMIT')
        return { outcome: 'auth_failed' }
      }

      if (invite.mode === 'auto_accept') {
        this.db
          .prepare('UPDATE human_pair_invites SET value = ? WHERE token_id = ?')
          .run(JSON.stringify({ ...invite, usedCount: invite.usedCount + 1 }), input.tokenId)
        const savedPeer: StoredPeer = {
          ...input.peerToSave,
          ...(currentPeer?.displayName !== undefined
            ? { displayName: currentPeer.displayName }
            : {}),
          ...(currentPeer?.pairedAt !== undefined ? { pairedAt: currentPeer.pairedAt } : {}),
          updatedAt: new Date(input.now).toISOString(),
        }
        delete savedPeer.pairingState
        delete savedPeer.pendingTokenId
        delete savedPeer.pendingExpiresAt
        this.db
          .prepare(
            `INSERT INTO human_peers (node_id, value) VALUES (?, ?)
             ON CONFLICT (node_id) DO UPDATE SET value = excluded.value`,
          )
          .run(nodeId, JSON.stringify(savedPeer))
        this.db.prepare('DELETE FROM human_pair_outbound WHERE peer_node_id = ?').run(nodeId)
        this.db.exec('COMMIT')
        return { outcome: 'paired' }
      }

      if (activePending.length >= input.maxPending) {
        this.db.exec('COMMIT')
        return { outcome: 'queue_full' }
      }

      const storedReq: StoredPairRequest = {
        ...input.request,
        ...(invite.label ? { inviteLabel: invite.label } : {}),
        expiresAt: invite.expiresAt,
        status: 'pending',
      }
      this.db
        .prepare('INSERT INTO human_pair_requests (request_id, value) VALUES (?, ?)')
        .run(storedReq.requestId, JSON.stringify(storedReq))
      this.db.exec('COMMIT')
      return { outcome: 'pending', requestId: storedReq.requestId }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  approvePairRequest(
    requestId: string,
    now: number,
    options: { reEnable?: boolean; keepLoopbackEndpoint?: boolean } = {},
  ):
    | { ok: true; peer: StoredPeer; request: StoredPairRequest; shouldNotify: boolean }
    | { ok: false; error: 'pair_request_not_found' | 'pair_request_expired' | 'peer_disabled' } {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const req = this.pairRequest(requestId)
      if (!req || req.status !== 'pending') {
        this.db.exec('COMMIT')
        return { ok: false, error: 'pair_request_not_found' }
      }
      if (Date.parse(req.expiresAt) <= now) {
        this.db
          .prepare('UPDATE human_pair_requests SET value = ? WHERE request_id = ?')
          .run(JSON.stringify({ ...req, status: 'expired' }), requestId)
        this.db.exec('COMMIT')
        return { ok: false, error: 'pair_request_expired' }
      }
      const nodeId = req.requesterIdentity.node_id
      const currentPeer = this.peer(nodeId)
      if (currentPeer?.enabled === false && options.reEnable !== true) {
        this.db.exec('COMMIT')
        return { ok: false, error: 'peer_disabled' }
      }
      const keepEndpoint = !req.loopbackWarning || options.keepLoopbackEndpoint === true
      const endpoint = keepEndpoint ? (req.requesterEndpoint ?? '') : ''
      const nowIso = new Date(now).toISOString()
      const nextPeer: StoredPeer = {
        identity: {
          ...req.requesterIdentity,
          actors: [...req.requesterActors],
          endpoints: endpoint ? [endpoint] : [],
        },
        endpoint:
          currentPeer?.endpointOverride === true && currentPeer.endpoint
            ? currentPeer.endpoint
            : endpoint,
        ...(currentPeer?.endpointOverride === true && currentPeer.endpoint
          ? { endpointOverride: true as const }
          : {}),
        name: req.requesterName,
        ...(currentPeer?.displayName !== undefined ? { displayName: currentPeer.displayName } : {}),
        actors: [...req.requesterActors],
        ...(req.requesterRoomDm ? { roomDm: true as const } : {}),
        pairedAt: currentPeer?.pairedAt ?? nowIso,
        updatedAt: nowIso,
        ...(currentPeer?.lastVerifiedAt !== undefined
          ? { lastVerifiedAt: currentPeer.lastVerifiedAt }
          : {}),
      }
      this.db
        .prepare(
          `INSERT INTO human_peers (node_id, value) VALUES (?, ?)
           ON CONFLICT (node_id) DO UPDATE SET value = excluded.value`,
        )
        .run(nodeId, JSON.stringify(nextPeer))
      this.db.prepare('DELETE FROM human_pair_outbound WHERE peer_node_id = ?').run(nodeId)

      const updatedReq: StoredPairRequest = { ...req, status: 'accepted' }
      this.db
        .prepare('UPDATE human_pair_requests SET value = ? WHERE request_id = ?')
        .run(JSON.stringify(updatedReq), requestId)
      const invite = this.pairInvite(req.tokenId)
      if (invite) {
        this.db
          .prepare('UPDATE human_pair_invites SET value = ? WHERE token_id = ?')
          .run(JSON.stringify({ ...invite, usedCount: invite.usedCount + 1 }), req.tokenId)
      }
      this.db.exec('COMMIT')
      return {
        ok: true,
        peer: nextPeer,
        request: updatedReq,
        shouldNotify: keepEndpoint && Boolean(nextPeer.endpoint),
      }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  declinePairRequest(requestId: string, nowIso: string): StoredPairRequest | undefined {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const req = this.pairRequest(requestId)
      if (!req || req.status !== 'pending') {
        this.db.exec('COMMIT')
        return undefined
      }
      const updatedReq: StoredPairRequest = { ...req, status: 'declined' }
      this.db
        .prepare('UPDATE human_pair_requests SET value = ? WHERE request_id = ?')
        .run(JSON.stringify(updatedReq), requestId)
      const invite = this.pairInvite(req.tokenId)
      if (invite && invite.maxUses === 1 && !invite.revokedAt) {
        this.db
          .prepare('UPDATE human_pair_invites SET value = ? WHERE token_id = ?')
          .run(JSON.stringify({ ...invite, revokedAt: nowIso }), req.tokenId)
      }
      this.db.exec('COMMIT')
      return updatedReq
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  saveOutboundPairAttempt(attempt: StoredOutboundPairAttempt): void {
    this.db
      .prepare(
        `INSERT INTO human_pair_outbound (peer_node_id, value) VALUES (?, ?)
         ON CONFLICT (peer_node_id) DO UPDATE SET value = excluded.value`,
      )
      .run(attempt.peerNodeId, JSON.stringify(attempt))
  }

  outboundPairAttempt(peerNodeId: string, now: number): StoredOutboundPairAttempt | undefined {
    const row = this.db
      .prepare('SELECT value FROM human_pair_outbound WHERE peer_node_id = ?')
      .get(peerNodeId)
    if (!row) return undefined
    const parsed = JSON.parse(String(row.value)) as StoredOutboundPairAttempt
    if (Date.parse(parsed.expiresAt) <= now) {
      this.clearOutboundPairAttempt(peerNodeId)
      return undefined
    }
    return parsed
  }

  clearOutboundPairAttempt(peerNodeId: string): void {
    this.db.prepare('DELETE FROM human_pair_outbound WHERE peer_node_id = ?').run(peerNodeId)
  }

  markPeerPaired(nodeId: string, nowIso: string): StoredPeer | undefined {
    const updated = this.updatePeer(nodeId, (peer) => {
      const next: StoredPeer = { ...peer, lastVerifiedAt: nowIso, updatedAt: nowIso }
      delete next.pairingState
      delete next.pendingTokenId
      delete next.pendingExpiresAt
      delete next.lastError
      delete next.lastErrorAt
      return next
    })
    if (updated) this.clearOutboundPairAttempt(nodeId)
    return updated
  }

  close(): void {
    this.db.close()
  }
}
