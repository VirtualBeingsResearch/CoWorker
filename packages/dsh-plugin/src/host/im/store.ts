import { DatabaseSync } from 'node:sqlite'
import { isImAttachmentManifest, type ImAttachmentManifest } from '@virtualbeings/im-proto/node'
import type { ImNodeIdentityPublic } from '@virtualbeings/im-proto/wire'
import { MAX_DM_FILE_BYTES } from '../../wire.js'
import type { HumanImMessage } from './runtime.js'

export interface DmAttachmentRef {
  attachmentId: string
  filename: string
  size: number
  mime: string
}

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
  pairedAt?: string
  updatedAt?: string
  lastVerifiedAt?: string
  lastError?: PeerDeliveryErrorCode
  lastErrorAt?: string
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
      `)
      const dmColumns = db.prepare('PRAGMA table_info(human_dm)').all() as Array<{ name?: string }>
      if (!dmColumns.some((column) => column.name === 'attachments_json')) {
        db.exec('ALTER TABLE human_dm ADD COLUMN attachments_json TEXT')
      }
    } catch (error) {
      db.close()
      throw error
    }
    this.db = db
  }

  settings(): { node_id: string; port: number | null } | undefined {
    return this.db.prepare('SELECT node_id, port FROM human_identity WHERE slot = 1').get() as
      { node_id: string; port: number | null } | undefined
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
        // must never discard local notes or the local enable switch.
        const value = current
          ? {
              ...peer,
              ...(current.displayName !== undefined ? { displayName: current.displayName } : {}),
              ...(current.enabled !== undefined ? { enabled: current.enabled } : {}),
              ...(current.pairedAt !== undefined ? { pairedAt: current.pairedAt } : {}),
              ...(current.lastVerifiedAt !== undefined
                ? { lastVerifiedAt: current.lastVerifiedAt }
                : {}),
              ...(current.lastError !== undefined ? { lastError: current.lastError } : {}),
              ...(current.lastErrorAt !== undefined ? { lastErrorAt: current.lastErrorAt } : {}),
              updatedAt: peer.updatedAt ?? new Date().toISOString(),
            }
          : peer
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

  close(): void {
    this.db.close()
  }
}
