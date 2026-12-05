import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync, readJsonFileSync } from '../jsonPersistence.js'
import { getLogger } from '../logger.js'
import type { MailboxMessage, MailboxStore } from '../attention/mailbox.js'
import type { AttentionMode } from '../attention/types.js'
import type { AttentionRouter } from '../attention/router.js'
import type { AnalyticsStore } from '../analytics/analyticsStore.js'
import {
  isMentionAll,
  ROOM_ID_PATTERN,
  type RoomManager,
  type RoomMember,
  type RoomMessageEvent,
  type RoomPostResult,
  type RoomRecord,
} from '../rooms/roomManager.js'
import type { ConnectionSummary } from '../tools/communicateTools.js'
import { coworkerVersion } from '../version.js'
import {
  buildCoworkerAgentCard,
  decodePairingBundle,
  encodePairingBundle,
  extractPeerExtension,
  COWORKER_A2A_PEER_EXTENSION_URI,
  type A2aAgentCard,
  type CoworkerPeerActor,
} from './a2aCard.js'
import {
  deriveNodeIdFromPublicKey,
  signPeerEnvelope,
  signPeerRequestHeaders,
  verifyPeerEnvelope,
  type NodeIdentity,
  type SignedPeerEnvelope,
} from './nodeIdentity.js'

const log = getLogger('core.peers')

export const PEER_NODE_ID_PATTERN = /^cw_[A-Za-z0-9_-]{16}$/
const EXTERNAL_A2A_NODE_ID_PATTERN = /^a2a_[A-Za-z0-9_-]{16}$/
const PEER_KINDS: ReadonlySet<string> = new Set(['coworker', 'external_a2a'])
const SEEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_OUTBOX_ATTEMPTS = 20
const OUTBOX_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000]
const DEFAULT_PEER_SEND_TIMEOUT_MS = 15_000

export type PeerKind = 'coworker' | 'external_a2a'
export type ExposedSpritesPolicy = 'all' | 'none' | string[]

export interface PeerRecord {
  /** Ed25519-derived id for coworker peers, `a2a_<hash>` for external A2A. */
  node_id: string
  kind: PeerKind
  display_name: string
  /** Raw base64url Ed25519 public key; required for `kind === 'coworker'`. */
  public_key?: string
  card: A2aAgentCard
  endpoints: {
    direct_urls: string[]
    relay_url?: string
  }
  auth_token?: string
  enabled: boolean
  allow_auto_join_rooms: boolean
  exposed_sprites: ExposedSpritesPolicy
  created_at: string
  updated_at: string
}

export interface PeerSettings {
  public_card_enabled: boolean
  default_exposed_sprites: ExposedSpritesPolicy
}

export interface PendingRoomInvite {
  invite_id: string
  room_id: string
  room_name: string
  room_kind: RoomRecord['kind']
  host_node_id: string
  host_endpoints: string[]
  inviter_node_id: string
  inviter_name: string
  target_actor: string
  history_visible_from_seq: number
  status: 'pending' | 'accepted' | 'declined'
  created_at: string
  updated_at: string
  /** The host room snapshot used by an invitee to display/join the room. */
  room_snapshot?: RoomRecord
}

export interface JoinedRemoteRoom {
  room_id: string
  room_name: string
  room_kind: RoomRecord['kind']
  host_node_id: string
  host_endpoints: string[]
  history_visible_from_seq: number
  joined_at: string
}

export interface PeerSendResult {
  delivered: boolean
  queued: boolean
  event_id: string
  status?: number
  response?: string
}

export interface PeerManagerOptions {
  dataDir: string
  identity: NodeIdentity
  mailbox: MailboxStore
  router: AttentionRouter
  rooms?: () => RoomManager | null
  analytics?: AnalyticsStore | null
  getMainDisplayName?: () => string
  listSprites?: () => Array<{ id: string; name: string; role?: string; status?: string }>
  getLocalEndpoints?: () => { direct_urls: string[]; relay_url?: string }
  /** Pluggable HTTP/Relay sender (Direct HTTPS first, Relay E2EE fallback). */
  sendHttp?: (
    peer: PeerRecord,
    path: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ) => Promise<{ status: number; text: string }>
  /** Notify local SSE listeners (e.g. DSH/StreamHub) of peer events / pending invites. */
  onPeerEvent?: (event: Record<string, unknown>) => void | Promise<void>
  now?: () => Date
  /** Overridable for tests; defaults to the running Coworker version. */
  version?: string
}

export interface InboundPeerRoomMessageResult {
  duplicate: boolean
  peer: PeerRecord
  room?: RoomRecord
  message?: MailboxMessage
  deliveries?: Array<{ member_id: string; owner_id: string; route: string }>
}

export interface InboundPeerDmResult {
  duplicate: boolean
  peer: PeerRecord
  message?: MailboxMessage
}

export interface InboundPeerRoomPostResult {
  duplicate: boolean
  peer: PeerRecord
  result?: RoomPostResult
}

export interface InboundPeerInviteResult {
  duplicate: boolean
  peer: PeerRecord
  invite: PendingRoomInvite
}

export interface PeerStreamEvent {
  type: string
  data: Record<string, unknown>
}

interface PersistedPeers {
  settings: PeerSettings
  peers: PeerRecord[]
}

interface PersistedInvites {
  invites: PendingRoomInvite[]
}

interface PersistedJoinedRooms {
  rooms: JoinedRemoteRoom[]
}

interface OutboxRow {
  event_id: string
  target_node_id: string
  envelope_json: string
  attempts: number
  next_retry_at: string
  last_error: string | null
  created_at: string
}

interface DeliveryAttempt {
  delivered: boolean
  status?: number
  text?: string
  error?: string
}

function nowIso(now: () => Date): string {
  return now().toISOString()
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = cleanString(item)
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Normalize the per-peer (or node-default) sprite exposure policy. */
export function normalizeExposedSpritesPolicy(
  raw: unknown,
  fallback: ExposedSpritesPolicy = 'none',
): ExposedSpritesPolicy {
  if (raw === undefined || raw === null) return fallback
  if (raw === 'all' || raw === 'none') return raw
  if (Array.isArray(raw)) {
    const ids: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw new Error(tr('peer.sprite_policy_invalid'))
      }
      const id = item.trim().replace(/^sprite:/, '')
      if (id && !ids.includes(id)) ids.push(id)
    }
    return ids
  }
  throw new Error(tr('peer.sprite_policy_invalid'))
}

export function defaultPeerSettings(): PeerSettings {
  return { public_card_enabled: false, default_exposed_sprites: 'none' }
}

/** Stable non-cryptographic id for an external A2A card. */
export function externalA2aNodeId(card: A2aAgentCard): string {
  const digest = createHash('sha256')
    .update(`${cleanString(card.url)}\u0000${cleanString(card.name)}`, 'utf8')
    .digest()
    .subarray(0, 12)
  return `a2a_${digest.toString('base64url')}`
}

function normalizeEndpoints(raw: unknown, fallbackDirect: string[] = []): PeerRecord['endpoints'] {
  const record = asRecord(raw) ?? {}
  const direct = stringArray(record['direct_urls'])
  const relay = cleanString(record['relay_url'])
  return {
    direct_urls: direct.length > 0 ? direct : [...fallbackDirect],
    ...(relay ? { relay_url: relay } : {}),
  }
}

function normalizePeerRecord(raw: unknown): PeerRecord | null {
  const record = asRecord(raw)
  if (!record) return null
  const nodeId = cleanString(record['node_id'])
  const kind = cleanString(record['kind'])
  if (!nodeId || !PEER_KINDS.has(kind)) return null
  const card = asRecord(record['card']) as unknown as A2aAgentCard | null
  if (!card || typeof card !== 'object') return null
  if (kind === 'coworker') {
    if (!PEER_NODE_ID_PATTERN.test(nodeId)) return null
    const publicKey = cleanString(record['public_key'])
    if (!publicKey) return null
    try {
      if (deriveNodeIdFromPublicKey(publicKey) !== nodeId) return null
    } catch {
      return null
    }
    // A coworker card must still carry a matching peer extension.
    try {
      const extension = extractPeerExtension(card)
      if (!extension || extension.node_id !== nodeId || extension.public_key !== publicKey) {
        return null
      }
    } catch {
      return null
    }
  } else if (!EXTERNAL_A2A_NODE_ID_PATTERN.test(nodeId)) {
    return null
  }
  const createdAt = cleanString(record['created_at']) || new Date().toISOString()
  let exposed: ExposedSpritesPolicy
  try {
    exposed = normalizeExposedSpritesPolicy(record['exposed_sprites'], 'none')
  } catch {
    exposed = 'none'
  }
  return {
    node_id: nodeId,
    kind: kind as PeerKind,
    display_name: cleanString(record['display_name']) || cleanString(card.name) || nodeId,
    ...(cleanString(record['public_key']) ? { public_key: cleanString(record['public_key']) } : {}),
    card,
    endpoints: normalizeEndpoints(record['endpoints']),
    ...(cleanString(record['auth_token']) ? { auth_token: cleanString(record['auth_token']) } : {}),
    enabled: record['enabled'] === undefined ? true : Boolean(record['enabled']),
    allow_auto_join_rooms: Boolean(record['allow_auto_join_rooms']),
    exposed_sprites: exposed,
    created_at: createdAt,
    updated_at: cleanString(record['updated_at']) || createdAt,
  }
}

function normalizeInvite(raw: unknown): PendingRoomInvite | null {
  const record = asRecord(raw)
  if (!record) return null
  const inviteId = cleanString(record['invite_id'])
  const roomId = cleanString(record['room_id'])
  const hostNodeId = cleanString(record['host_node_id'])
  const targetActor = cleanString(record['target_actor'])
  const status = cleanString(record['status'])
  if (!inviteId || !roomId || !hostNodeId || !targetActor) return null
  if (status !== 'pending' && status !== 'accepted' && status !== 'declined') return null
  const createdAt = cleanString(record['created_at']) || new Date().toISOString()
  const snapshot = asRecord(record['room_snapshot'])
  return {
    invite_id: inviteId,
    room_id: roomId,
    room_name: cleanString(record['room_name']) || roomId,
    room_kind:
      record['room_kind'] === 'channel' || record['room_kind'] === 'space'
        ? (record['room_kind'] as RoomRecord['kind'])
        : 'group',
    host_node_id: hostNodeId,
    host_endpoints: stringArray(record['host_endpoints']),
    inviter_node_id: cleanString(record['inviter_node_id']) || hostNodeId,
    inviter_name: cleanString(record['inviter_name']) || cleanString(record['inviter_node_id']),
    target_actor: targetActor,
    history_visible_from_seq: Math.max(
      0,
      Math.trunc(Number(record['history_visible_from_seq']) || 0),
    ),
    status,
    created_at: createdAt,
    updated_at: cleanString(record['updated_at']) || createdAt,
    ...(snapshot ? { room_snapshot: snapshot as unknown as RoomRecord } : {}),
  }
}

function normalizeJoinedRoom(raw: unknown): JoinedRemoteRoom | null {
  const record = asRecord(raw)
  if (!record) return null
  const roomId = cleanString(record['room_id'])
  const hostNodeId = cleanString(record['host_node_id'])
  if (!roomId || !hostNodeId) return null
  return {
    room_id: roomId,
    room_name: cleanString(record['room_name']) || roomId,
    room_kind:
      record['room_kind'] === 'channel' || record['room_kind'] === 'space'
        ? (record['room_kind'] as RoomRecord['kind'])
        : 'group',
    host_node_id: hostNodeId,
    host_endpoints: stringArray(record['host_endpoints']),
    history_visible_from_seq: Math.max(
      0,
      Math.trunc(Number(record['history_visible_from_seq']) || 0),
    ),
    joined_at: cleanString(record['joined_at']) || new Date().toISOString(),
  }
}

/** Canonical mailbox channel key for a room hosted by a remote node. */
export function remoteRoomChannelKey(roomId: string, hostNodeId: string): string {
  return `room:${roomId.trim()}@${hostNodeId.trim()}`
}

/** Canonical mailbox channel key for one remote actor's 1v1 peer conversation. */
export function peerDmChannelKey(nodeId: string, actor: string): string {
  return `peer:${nodeId.trim()}:${actor.trim()}`
}

function memberRemoteActor(member: RoomMember): string {
  return cleanString(member.remote_actor) || cleanString(member.id)
}

function memberNodeId(member: RoomMember): string {
  const explicit = cleanString(member.node_id)
  if (explicit) return explicit
  const index = member.id.lastIndexOf('@')
  return index > 0 ? member.id.slice(index + 1) : ''
}

function memberOwnerForRemoteActor(member: RoomMember): string | null {
  const actor = memberRemoteActor(member)
  if (member.kind === 'main' || actor === 'main') return 'main'
  if (member.kind === 'sprite' || actor.startsWith('sprite:')) {
    return actor.startsWith('sprite:') ? actor : `sprite:${actor}`
  }
  return null
}

function mentionMatches(
  member: RoomMember,
  mentions: readonly string[],
  mentionAll: boolean,
): boolean {
  if (mentionAll) return true
  const tokens = new Set<string>()
  for (const value of [
    member.id,
    member.remote_actor,
    member.display_name,
    member.participant_id,
    member.id.includes('@') ? member.id.split('@')[0] : '',
    member.remote_actor?.includes(':') ? member.remote_actor.split(':').slice(1).join(':') : '',
  ]) {
    const token = cleanString(value).replace(/^@/, '').toLowerCase()
    if (token) tokens.add(token)
  }
  return mentions.some((mention) => {
    const value = cleanString(mention).replace(/^@/, '').toLowerCase()
    return value === 'all' || value === 'everyone' || tokens.has(value)
  })
}

/**
 * Persistent, privacy-first F2F peer manager.
 *
 * The node keeps one Ed25519 identity, a human-controlled roster, a SQLite
 * outbox, and a dedup ledger. Rooms are broadcast with one link per peer and
 * fanned out locally to every local participant of that node.
 */
export class PeerManager {
  readonly dataDir: string
  readonly identity: NodeIdentity
  private readonly mailbox: MailboxStore
  private readonly router: AttentionRouter
  private readonly getRooms: () => RoomManager | null
  private readonly analytics: AnalyticsStore | null
  private readonly getMainDisplayName: () => string
  private readonly listSprites: () => Array<{
    id: string
    name: string
    role?: string
    status?: string
  }>
  private readonly getLocalEndpoints: () => { direct_urls: string[]; relay_url?: string }
  private readonly customSendHttp: PeerManagerOptions['sendHttp'] | null
  private readonly onPeerEvent: ((event: Record<string, unknown>) => void | Promise<void>) | null
  private readonly now: () => Date
  private readonly version: string
  private readonly peersPath: string
  private readonly invitesPath: string
  private readonly joinedRoomsPath: string
  private readonly db: DatabaseSync
  private settings: PeerSettings = defaultPeerSettings()
  private peers = new Map<string, PeerRecord>()
  private invites = new Map<string, PendingRoomInvite>()
  private joinedRooms = new Map<string, JoinedRemoteRoom>()
  private streamListeners = new Map<string, Set<(event: PeerStreamEvent) => void>>()

  constructor(options: PeerManagerOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.identity = options.identity
    this.mailbox = options.mailbox
    this.router = options.router
    this.getRooms = options.rooms ?? (() => null)
    this.analytics = options.analytics ?? null
    this.getMainDisplayName = options.getMainDisplayName ?? (() => 'main')
    this.listSprites = options.listSprites ?? (() => [])
    this.getLocalEndpoints = options.getLocalEndpoints ?? (() => ({ direct_urls: [] }))
    this.customSendHttp = options.sendHttp ?? null
    this.onPeerEvent = options.onPeerEvent ?? null
    this.now = options.now ?? (() => new Date())
    this.version = options.version?.trim() || coworkerVersion()
    const peersDir = path.join(this.dataDir, 'peers')
    mkdirSync(peersDir, { recursive: true })
    this.peersPath = path.join(peersDir, 'peers.json')
    this.invitesPath = path.join(peersDir, 'invites.json')
    this.joinedRoomsPath = path.join(peersDir, 'joined-rooms.json')
    this.db = new DatabaseSync(path.join(peersDir, 'outbox.sqlite'))
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS peer_seen_events (
        event_id TEXT PRIMARY KEY,
        from_node_id TEXT NOT NULL,
        seen_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS peer_outbox (
        event_id TEXT PRIMARY KEY,
        target_node_id TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_peer_outbox_due
        ON peer_outbox(next_retry_at);
    `)
    this.load()
    this.pruneSeenEvents()
  }

  private load(): void {
    const rawPeers = readJsonFileSync<PersistedPeers>(this.peersPath)
    if (rawPeers) {
      try {
        this.settings = {
          public_card_enabled: Boolean(rawPeers.settings?.public_card_enabled),
          default_exposed_sprites: normalizeExposedSpritesPolicy(
            rawPeers.settings?.default_exposed_sprites,
            'none',
          ),
        }
      } catch {
        this.settings = defaultPeerSettings()
      }
      for (const item of Array.isArray(rawPeers.peers) ? rawPeers.peers : []) {
        const peer = normalizePeerRecord(item)
        if (peer) this.peers.set(peer.node_id, peer)
      }
    }
    const rawInvites = readJsonFileSync<PersistedInvites>(this.invitesPath)
    for (const item of Array.isArray(rawInvites?.invites) ? rawInvites!.invites : []) {
      const invite = normalizeInvite(item)
      if (invite) this.invites.set(invite.invite_id, invite)
    }
    const rawJoined = readJsonFileSync<PersistedJoinedRooms>(this.joinedRoomsPath)
    for (const item of Array.isArray(rawJoined?.rooms) ? rawJoined!.rooms : []) {
      const room = normalizeJoinedRoom(item)
      if (room) this.joinedRooms.set(`${room.host_node_id}\u0000${room.room_id}`, room)
    }
  }

  private persistPeers(): void {
    atomicWriteJsonSync(this.peersPath, {
      settings: this.settings,
      peers: [...this.peers.values()].sort((a, b) => a.node_id.localeCompare(b.node_id)),
    })
  }

  private persistInvites(): void {
    atomicWriteJsonSync(this.invitesPath, {
      invites: [...this.invites.values()].sort((a, b) => a.created_at.localeCompare(b.created_at)),
    })
  }

  private persistJoinedRooms(): void {
    atomicWriteJsonSync(this.joinedRoomsPath, {
      rooms: [...this.joinedRooms.values()].sort((a, b) =>
        `${a.host_node_id}:${a.room_id}`.localeCompare(`${b.host_node_id}:${b.room_id}`),
      ),
    })
  }

  getSettings(): PeerSettings {
    return deepClone(this.settings)
  }

  updateSettings(patch: Partial<PeerSettings>): PeerSettings {
    const next: PeerSettings = { ...this.settings }
    if (patch.public_card_enabled !== undefined) {
      next.public_card_enabled = Boolean(patch.public_card_enabled)
    }
    if (patch.default_exposed_sprites !== undefined) {
      next.default_exposed_sprites = normalizeExposedSpritesPolicy(
        patch.default_exposed_sprites,
        this.settings.default_exposed_sprites,
      )
    }
    this.settings = next
    this.persistPeers()
    return this.getSettings()
  }

  private exposedSpritesForPolicy(policy: ExposedSpritesPolicy): Array<{
    id: string
    name: string
    role?: string
    status?: string
  }> {
    if (policy === 'none') return []
    const all = this.listSprites()
      .filter((sprite) => sprite.status !== 'archived')
      .map((sprite) => ({
        id: sprite.id,
        name: sprite.name,
        ...(sprite.role ? { role: sprite.role } : {}),
        ...(sprite.status ? { status: sprite.status } : {}),
      }))
    if (policy === 'all') return all
    const wanted = new Set(policy.map((id) => id.replace(/^sprite:/, '')))
    return all.filter((sprite) => wanted.has(sprite.id))
  }

  listExposedSpritesForPeer(peerNodeId?: string): Array<{
    id: string
    name: string
    role?: string
    status?: string
  }> {
    const peer = peerNodeId ? this.peers.get(peerNodeId.trim()) : undefined
    const policy = peer?.exposed_sprites ?? this.settings.default_exposed_sprites
    return this.exposedSpritesForPolicy(policy)
  }

  buildCard(options: {
    includeActors: boolean
    baseUrl?: string
    peerNodeId?: string
  }): A2aAgentCard {
    const endpoints = this.getLocalEndpoints()
    const mainName = this.getMainDisplayName() || 'main'
    return buildCoworkerAgentCard({
      identity: this.identity,
      displayName: mainName,
      version: this.version,
      ...(options.baseUrl?.trim() ? { baseUrl: options.baseUrl.trim() } : {}),
      directUrls: endpoints.direct_urls,
      ...(endpoints.relay_url ? { relayUrl: endpoints.relay_url } : {}),
      includePeerActors: options.includeActors,
      mainName,
      exposedSprites: this.listExposedSpritesForPeer(options.peerNodeId),
    })
  }

  encodeCardBundle(options: { includeActors?: boolean; baseUrl?: string; note?: string } = {}): {
    card: A2aAgentCard
    pairing_bundle: string
  } {
    const card = this.buildCard({
      includeActors: options.includeActors ?? true,
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    })
    return {
      card,
      pairing_bundle: encodePairingBundle(card, options.note ? { note: options.note } : {}),
    }
  }

  listPeers(): PeerRecord[] {
    return [...this.peers.values()]
      .sort(
        (a, b) =>
          a.display_name.localeCompare(b.display_name) || a.node_id.localeCompare(b.node_id),
      )
      .map((peer) => deepClone(peer))
  }

  getPeer(nodeId: string): PeerRecord | null {
    const peer = this.peers.get(cleanString(nodeId))
    return peer ? deepClone(peer) : null
  }

  upsertPeerFromCard(input: {
    cardOrBundle: string | A2aAgentCard
    displayName?: string
    authToken?: string
    exposedSprites?: ExposedSpritesPolicy
    allowAutoJoinRooms?: boolean
  }): PeerRecord {
    let card: A2aAgentCard
    if (typeof input.cardOrBundle === 'string') {
      card = decodePairingBundle(input.cardOrBundle).card
    } else {
      card = decodePairingBundle(JSON.stringify(input.cardOrBundle)).card
    }
    const extension = extractPeerExtension(card)
    let kind: PeerKind
    let nodeId: string
    let publicKey: string | undefined
    let endpoints: PeerRecord['endpoints']
    if (extension) {
      kind = 'coworker'
      nodeId = extension.node_id
      publicKey = extension.public_key
      if (deriveNodeIdFromPublicKey(publicKey) !== nodeId) {
        throw new Error(tr('peer.node_id_mismatch', { node_id: nodeId }))
      }
      endpoints = normalizeEndpoints(
        extension.endpoints,
        cleanString(card.url) ? [cleanString(card.url)] : [],
      )
    } else {
      kind = 'external_a2a'
      nodeId = externalA2aNodeId(card)
      endpoints = normalizeEndpoints(
        undefined,
        cleanString(card.url) ? [cleanString(card.url)] : [],
      )
    }
    const existing = this.peers.get(nodeId)
    const timestamp = nowIso(this.now)
    const displayName =
      cleanString(input.displayName) ||
      cleanString(existing?.display_name) ||
      cleanString(card.name) ||
      nodeId
    const authToken =
      input.authToken !== undefined
        ? cleanString(input.authToken)
        : cleanString(existing?.auth_token)
    let exposed: ExposedSpritesPolicy
    if (input.exposedSprites !== undefined) {
      exposed = normalizeExposedSpritesPolicy(input.exposedSprites, 'none')
    } else if (existing) {
      exposed = existing.exposed_sprites
    } else {
      exposed = normalizeExposedSpritesPolicy(this.settings.default_exposed_sprites, 'none')
    }
    const record: PeerRecord = {
      node_id: nodeId,
      kind,
      display_name: displayName,
      ...(publicKey ? { public_key: publicKey } : {}),
      card,
      endpoints,
      ...(authToken ? { auth_token: authToken } : {}),
      enabled: existing?.enabled ?? true,
      allow_auto_join_rooms: input.allowAutoJoinRooms ?? existing?.allow_auto_join_rooms ?? false,
      exposed_sprites: exposed,
      created_at: existing?.created_at ?? timestamp,
      updated_at: timestamp,
    }
    this.peers.set(nodeId, record)
    this.persistPeers()
    return deepClone(record)
  }

  updatePeer(
    nodeId: string,
    patch: {
      enabled?: boolean
      display_name?: string
      exposed_sprites?: ExposedSpritesPolicy
      allow_auto_join_rooms?: boolean
      auth_token?: string | null
    },
  ): PeerRecord {
    const id = cleanString(nodeId)
    const existing = this.peers.get(id)
    if (!existing) throw new Error(tr('peer.peer_missing', { node_id: id }))
    const next: PeerRecord = { ...existing, updated_at: nowIso(this.now) }
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled)
    if (patch.display_name !== undefined) {
      const name = cleanString(patch.display_name)
      if (name) next.display_name = name
    }
    if (patch.exposed_sprites !== undefined) {
      next.exposed_sprites = normalizeExposedSpritesPolicy(patch.exposed_sprites, 'none')
    }
    if (patch.allow_auto_join_rooms !== undefined) {
      next.allow_auto_join_rooms = Boolean(patch.allow_auto_join_rooms)
    }
    if (patch.auth_token !== undefined) {
      const token = cleanString(patch.auth_token)
      if (token) next.auth_token = token
      else delete next.auth_token
    }
    this.peers.set(id, next)
    this.persistPeers()
    return deepClone(next)
  }

  removePeer(nodeId: string): boolean {
    const removed = this.peers.delete(cleanString(nodeId))
    if (removed) this.persistPeers()
    return removed
  }

  // -------------------------------------------------------------------------
  // Inbound verification and dedup
  // -------------------------------------------------------------------------

  private recordMetric(
    peerNodeId: string,
    patch: {
      requests?: number
      latencyMs?: number
      bytesSent?: number
      bytesReceived?: number
      dedupHits?: number
      outboxRetries?: number
    },
  ): void {
    if (!this.analytics) return
    try {
      this.analytics.recordPeerMetric({
        peerNodeId,
        transport: 'direct',
        ...patch,
        createdAt: nowIso(this.now),
      })
    } catch (err) {
      log.warn('peer analytics recording failed:', err)
    }
  }

  private pruneSeenEvents(): void {
    const cutoff = new Date(this.now().getTime() - SEEN_RETENTION_MS).toISOString()
    try {
      this.db.prepare('DELETE FROM peer_seen_events WHERE seen_at < ?').run(cutoff)
    } catch (err) {
      log.warn('peer dedup prune failed:', err)
    }
  }

  private hasSeenEvent(eventId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS present FROM peer_seen_events WHERE event_id = ?')
      .get(eventId) as Record<string, unknown> | undefined
    return Boolean(row)
  }

  private noteSeenEvent(eventId: string, fromNodeId: string): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO peer_seen_events (event_id, from_node_id, seen_at)
         VALUES (?, ?, ?)`,
      )
      .run(eventId, fromNodeId, nowIso(this.now))
    return Number(result.changes ?? 0) > 0
  }

  /**
   * Verify a signed inbound envelope against the roster, then record its
   * event id. A duplicate returns `{ duplicate: true }` and never reaches a
   * mailbox or attention pipeline.
   */
  verifyInboundEnvelope(envelope: SignedPeerEnvelope): {
    duplicate: boolean
    peer: PeerRecord
  } {
    if (
      !envelope ||
      typeof envelope.event_id !== 'string' ||
      !envelope.event_id ||
      typeof envelope.from_node_id !== 'string' ||
      typeof envelope.type !== 'string' ||
      typeof envelope.timestamp !== 'string' ||
      typeof envelope.signature !== 'string'
    ) {
      throw new Error(tr('peer.envelope_invalid'))
    }
    const peer = this.peers.get(envelope.from_node_id)
    if (!peer) throw new Error(tr('peer.envelope_untrusted', { node_id: envelope.from_node_id }))
    if (!peer.enabled) {
      throw new Error(tr('peer.envelope_disabled', { node_id: envelope.from_node_id }))
    }
    if (peer.kind !== 'coworker' || !peer.public_key) {
      throw new Error(tr('peer.envelope_untrusted', { node_id: envelope.from_node_id }))
    }
    const nowMs = this.now().getTime()
    const valid = verifyPeerEnvelope(envelope, peer.public_key, { nowMs })
    if (!valid) {
      const timestamp = Date.parse(envelope.timestamp)
      if (Number.isFinite(timestamp) && Math.abs(nowMs - timestamp) > 5 * 60 * 1000) {
        throw new Error(tr('peer.envelope_expired'))
      }
      throw new Error(tr('peer.envelope_signature_invalid'))
    }
    this.recordMetric(peer.node_id, { requests: 1 })
    if (this.hasSeenEvent(envelope.event_id)) {
      this.recordMetric(peer.node_id, { dedupHits: 1 })
      return { duplicate: true, peer: deepClone(peer) }
    }
    this.noteSeenEvent(envelope.event_id, peer.node_id)
    this.pruneSeenEvents()
    return { duplicate: false, peer: deepClone(peer) }
  }

  private async emitPeerEvent(event: Record<string, unknown>): Promise<void> {
    if (this.onPeerEvent) {
      try {
        await this.onPeerEvent(event)
      } catch (err) {
        log.warn('peer event listener failed:', err)
      }
    }
  }

  /**
   * Dispatch an already-authenticated envelope. Inbound handlers call
   * `verifyInboundEnvelope` themselves, so this entry point is for HTTP/A2A
   * adapters that carry a signed envelope in message metadata.
   */
  async handleInboundEnvelope(
    envelope: SignedPeerEnvelope,
  ): Promise<{ type: string; duplicate: boolean; peer: PeerRecord }> {
    const verified = this.verifyInboundEnvelope(envelope)
    if (verified.duplicate) {
      return { type: envelope.type, duplicate: true, peer: verified.peer }
    }
    switch (envelope.type) {
      case 'peer.room.message':
        await this.processPeerRoomMessage(envelope, verified.peer)
        break
      case 'peer.room.post':
        await this.processPeerRoomPost(envelope, verified.peer)
        break
      case 'peer.dm':
        await this.processPeerDm(envelope, verified.peer)
        break
      case 'peer.room.invite':
        await this.processPeerInvite(envelope, verified.peer)
        break
      default:
        throw new Error(tr('peer.event_type_unsupported', { type: envelope.type }))
    }
    return { type: envelope.type, duplicate: false, peer: verified.peer }
  }

  // -------------------------------------------------------------------------
  // Single-link multi-sprite room fan-out
  // -------------------------------------------------------------------------

  /**
   * Receive one standard `{ room, message, mentions }` room broadcast from the
   * room host. The message is written exactly once and routed independently to
   * every local actor of this node, excluding ONLY the exact remote speaker on
   * an echo round-trip.
   */
  async handleInboundPeerRoomMessage(
    envelope: SignedPeerEnvelope,
  ): Promise<InboundPeerRoomMessageResult> {
    const verified = this.verifyInboundEnvelope(envelope)
    if (verified.duplicate) return { duplicate: true, peer: verified.peer }
    return await this.processPeerRoomMessage(envelope, verified.peer)
  }

  private async processPeerRoomMessage(
    envelope: SignedPeerEnvelope,
    peer: PeerRecord,
  ): Promise<InboundPeerRoomMessageResult> {
    if (envelope.type !== 'peer.room.message') {
      throw new Error(tr('peer.event_type_unsupported', { type: envelope.type }))
    }
    const payload = asRecord(envelope.payload)
    const roomValue = asRecord(payload?.['room'])
    const messageValue = asRecord(payload?.['message'])
    if (!payload || !roomValue || !messageValue) {
      throw new Error(tr('peer.envelope_invalid'))
    }
    const roomId = cleanString(roomValue['id'])
    if (!roomId || !ROOM_ID_PATTERN.test(roomId)) {
      throw new Error(tr('room.invalid_id', { id: roomId }))
    }
    const roomRecord = roomValue as unknown as RoomRecord
    const hostNodeId = cleanString(roomRecord.host_node_id) || peer.node_id
    if (hostNodeId !== peer.node_id) throw new Error(tr('peer.host_mismatch'))
    roomRecord.host_node_id = hostNodeId
    const localMembers = (Array.isArray(roomRecord.members) ? roomRecord.members : []).filter(
      (member) => member && member.status !== 'left' && member.status !== 'kicked',
    )
    const participating = localMembers.filter(
      (member) => memberNodeId(member) === this.identity.node_id,
    )
    if (participating.length === 0) {
      throw new Error(
        tr('peer.not_room_member', {
          node_id: this.identity.node_id,
          room: roomRecord.name ?? roomId,
        }),
      )
    }
    const content = typeof messageValue['content'] === 'string' ? messageValue['content'] : ''
    const channelKey = remoteRoomChannelKey(roomId, hostNodeId)
    const messageId = cleanString(messageValue['message_id'])
    if (
      (messageId && this.mailbox.getMessage(messageId)) ||
      this.mailbox.getMessageByEventId(envelope.event_id)
    ) {
      this.recordMetric(peer.node_id, { dedupHits: 1 })
      return { duplicate: true, peer }
    }
    const rawMentions = Array.isArray(payload['mentions'])
      ? stringArray(payload['mentions'])
      : stringArray(messageValue['mentions'])
    const messageMentions = stringArray(messageValue['mentions'])
    const mentionTokens = [...new Set([...rawMentions, ...messageMentions])]
    const extra = asRecord(messageValue['extra']) ?? {}
    const speakerNodeId = cleanString(extra['speaker_node_id']) || peer.node_id
    const speakerActor =
      cleanString(extra['speaker_actor']) ||
      cleanString(messageValue['speaker_id']) ||
      cleanString(extra['member_id'])
    const message = this.mailbox.appendMessage({
      channel_key: channelKey,
      channel_label: cleanString(roomRecord.name) || roomId,
      speaker_kind: 'peer',
      speaker_id: cleanString(messageValue['speaker_id']) || peer.node_id,
      speaker_name: cleanString(messageValue['speaker_name']) || peer.display_name,
      content,
      attachments: Array.isArray(messageValue['attachments'])
        ? (messageValue['attachments'] as unknown[])
        : [],
      mentions: mentionTokens,
      ...(messageId ? { message_id: messageId } : {}),
      event_id: envelope.event_id,
      ...(cleanString(messageValue['created_at'])
        ? { created_at: cleanString(messageValue['created_at']) }
        : {}),
      ...(cleanString(messageValue['reply_to_id'])
        ? { reply_to_id: cleanString(messageValue['reply_to_id']) }
        : {}),
      ...(cleanString(messageValue['thread_root_id'])
        ? { thread_root_id: cleanString(messageValue['thread_root_id']) }
        : {}),
      extra: {
        ...extra,
        peer_node_id: peer.node_id,
        peer_host_node_id: hostNodeId,
        speaker_node_id: speakerNodeId,
        speaker_actor: speakerActor,
        room_id: roomId,
      },
    })
    const mentionAll = isMentionAll(content, rawMentions)
    const deliveries: Array<{ member_id: string; owner_id: string; route: string }> = []
    for (const member of participating) {
      const memberActor = memberRemoteActor(member)
      const echo = speakerNodeId === this.identity.node_id && speakerActor === memberActor
      if (echo) continue
      const ownerId = memberOwnerForRemoteActor(member)
      if (!ownerId) continue
      const isMention = mentionMatches(member, rawMentions, mentionAll)
      const rendered = this.renderRemoteRoomInbound(roomRecord, member, message)
      if (!this.router.getOwner(ownerId)) {
        log.warn(`peer room ${roomId}: no attention target for ${ownerId}`)
        continue
      }
      let attentionMode: AttentionMode | 'mention_only' =
        member.attention_mode ?? (member.kind === 'main' ? 'immediate' : 'mention_or_badge')
      if (mentionAll) attentionMode = 'badge'
      try {
        const result = await this.router.routeInbound(ownerId, message, {
          is_mention: isMention,
          is_direct: false,
          is_system_alert: false,
          attention_mode: attentionMode,
          render_content: rendered,
          source: 'room',
          room_id: roomId,
        })
        deliveries.push({
          member_id: member.id,
          owner_id: ownerId,
          route: result.delivery,
        })
      } catch (err) {
        log.warn(`peer room ${roomId}: delivery to ${ownerId} failed:`, err)
      }
    }
    await this.emitPeerEvent({
      type: 'room.message',
      node_id: peer.node_id,
      data: {
        room: roomRecord,
        message,
        mentions: mentionTokens,
        deliveries,
      },
    })
    this.emitStream(peer.node_id, {
      type: 'room.message',
      data: { room: roomRecord, message, mentions: rawMentions },
    })
    return { duplicate: false, peer, room: roomRecord, message, deliveries }
  }

  private renderRemoteRoomInbound(
    room: RoomRecord,
    member: RoomMember,
    message: MailboxMessage,
  ): string {
    const lines: string[] = []
    if (room.announcement?.content) {
      lines.push(
        tr('room.inbound_announcement', {
          version: room.announcement.version,
          content: room.announcement.content,
        }),
      )
    }
    if (message.thread_root_id) {
      const target = this.mailbox.getMessage(message.thread_root_id)
      if (target) {
        lines.push(
          tr('room.inbound_thread_context', {
            seq: target.seq,
            speaker: target.speaker_name,
            excerpt: target.content.replace(/\s+/gu, ' ').slice(0, 120),
          }),
        )
      }
    }
    if (member.role) lines.push(tr('room.inbound_role_hint', { role: member.role }))
    lines.push(
      tr('room.inbound_message', {
        room: room.name,
        speaker: message.speaker_name,
        content: message.content,
      }),
    )
    return lines.join('\n')
  }

  /**
   * Post a message on behalf of a local actor into a room hosted on another
   * node, using one signed `peer.room.post` envelope on the single peer link.
   */
  async sendRemoteRoomMessage(input: {
    hostNodeId: string
    roomId: string
    speakerActor: string
    speakerName: string
    content: string
    mentions?: string[]
    replyToId?: string | null
    threadRootId?: string | null
    extra?: Record<string, unknown>
  }): Promise<PeerSendResult> {
    const peer = this.peers.get(cleanString(input.hostNodeId))
    if (!peer) throw new Error(tr('peer.peer_missing', { node_id: input.hostNodeId }))
    if (peer.kind !== 'coworker') {
      throw new Error(
        tr('peer.dm_target_invalid', { node_id: peer.node_id, actor: input.speakerActor }),
      )
    }
    if (!peer.enabled) throw new Error(tr('peer.envelope_disabled', { node_id: peer.node_id }))
    const envelope = this.signEnvelope('peer.room.post', {
      room_id: cleanString(input.roomId),
      host_node_id: cleanString(input.hostNodeId),
      speaker_node_id: this.identity.node_id,
      speaker_actor: cleanString(input.speakerActor) || 'main',
      speaker_name: cleanString(input.speakerName) || cleanString(input.speakerActor) || 'main',
      content: input.content,
      mentions: stringArray(input.mentions),
      ...(input.replyToId ? { reply_to_id: input.replyToId } : {}),
      ...(input.threadRootId ? { thread_root_id: input.threadRootId } : {}),
      ...(input.extra ? { extra: input.extra } : {}),
    })
    return await this.sendOrQueue(peer, envelope, `room:${input.roomId}`)
  }

  /** Host-side handler for a remote actor posting into a locally hosted room. */
  async handleInboundPeerRoomPost(
    envelope: SignedPeerEnvelope,
  ): Promise<InboundPeerRoomPostResult> {
    const verified = this.verifyInboundEnvelope(envelope)
    if (verified.duplicate) return { duplicate: true, peer: verified.peer }
    return await this.processPeerRoomPost(envelope, verified.peer)
  }

  private async processPeerRoomPost(
    envelope: SignedPeerEnvelope,
    peer: PeerRecord,
  ): Promise<InboundPeerRoomPostResult> {
    if (envelope.type !== 'peer.room.post') {
      throw new Error(tr('peer.event_type_unsupported', { type: envelope.type }))
    }
    const rooms = this.getRooms()
    if (!rooms) throw new Error(tr('room.unavailable'))
    const payload = asRecord(envelope.payload)
    if (!payload) throw new Error(tr('peer.envelope_invalid'))
    const roomId = cleanString(payload['room_id'])
    const room = rooms.getRoom(roomId)
    if (!room) throw new Error(tr('room.missing', { id: roomId }))
    if (room.host_node_id && room.host_node_id !== this.identity.node_id) {
      throw new Error(tr('peer.host_mismatch'))
    }
    if (cleanString(payload['host_node_id']) !== this.identity.node_id) {
      throw new Error(tr('peer.host_mismatch'))
    }
    const speakerActor = cleanString(payload['speaker_actor']) || 'main'
    const peerMember = room.members.find(
      (member) =>
        member.status === 'active' &&
        member.kind === 'peer' &&
        memberNodeId(member) === peer.node_id &&
        memberRemoteActor(member) === speakerActor,
    )
    if (!peerMember) {
      throw new Error(tr('peer.not_room_member', { node_id: peer.node_id, room: room.name }))
    }
    const mentions = stringArray(payload['mentions'])
    const result = await rooms.postMessage(room.id, {
      speaker_kind: 'peer',
      speaker_id: peerMember.id,
      speaker_name: cleanString(payload['speaker_name']) || peerMember.display_name,
      content: typeof payload['content'] === 'string' ? payload['content'] : '',
      mentions,
      speaker_node_id: peer.node_id,
      speaker_actor: speakerActor,
      ...(cleanString(payload['reply_to_id'])
        ? { reply_to_id: cleanString(payload['reply_to_id']) }
        : {}),
      ...(cleanString(payload['thread_root_id'])
        ? { thread_root_id: cleanString(payload['thread_root_id']) }
        : {}),
      extra: {
        ...(asRecord(payload['extra']) ?? {}),
        peer_node_id: peer.node_id,
        speaker_node_id: peer.node_id,
        speaker_actor: speakerActor,
      },
    })
    this.emitStream(peer.node_id, {
      type: 'room.message',
      data: { room: result.room, message: result.message, mentions },
    })
    return { duplicate: false, peer, result }
  }

  // -------------------------------------------------------------------------
  // Cross-node 1v1 DMs
  // -------------------------------------------------------------------------

  async sendPeerDm(input: {
    fromActor: string
    fromName: string
    targetNodeId: string
    targetActor: string
    content: string
    attachments?: unknown[]
    extra?: Record<string, unknown>
  }): Promise<PeerSendResult> {
    const peer = this.peers.get(cleanString(input.targetNodeId))
    if (!peer) throw new Error(tr('peer.peer_missing', { node_id: input.targetNodeId }))
    if (!peer.enabled) throw new Error(tr('peer.envelope_disabled', { node_id: peer.node_id }))
    const targetActor = cleanString(input.targetActor) || 'main'
    if (targetActor !== 'main' && !targetActor.startsWith('sprite:') && targetActor !== 'user') {
      throw new Error(tr('peer.dm_target_invalid', { node_id: peer.node_id, actor: targetActor }))
    }
    const envelope = this.signEnvelope('peer.dm', {
      from_actor: cleanString(input.fromActor) || 'main',
      from_name: cleanString(input.fromName) || cleanString(input.fromActor) || 'main',
      to_actor: targetActor,
      content: input.content,
      attachments: Array.isArray(input.attachments) ? input.attachments : [],
      ...(input.extra ? { extra: input.extra } : {}),
    })
    return await this.sendOrQueue(peer, envelope, `peer:${peer.node_id}:${targetActor}`)
  }

  async handleInboundPeerDm(envelope: SignedPeerEnvelope): Promise<InboundPeerDmResult> {
    const verified = this.verifyInboundEnvelope(envelope)
    if (verified.duplicate) return { duplicate: true, peer: verified.peer }
    return await this.processPeerDm(envelope, verified.peer)
  }

  private async processPeerDm(
    envelope: SignedPeerEnvelope,
    peer: PeerRecord,
  ): Promise<InboundPeerDmResult> {
    if (envelope.type !== 'peer.dm') {
      throw new Error(tr('peer.event_type_unsupported', { type: envelope.type }))
    }
    const payload = asRecord(envelope.payload)
    if (!payload) throw new Error(tr('peer.envelope_invalid'))
    const toActor = cleanString(payload['to_actor']) || 'main'
    const fromActor = cleanString(payload['from_actor']) || 'main'
    const fromName = cleanString(payload['from_name']) || fromActor
    const content = typeof payload['content'] === 'string' ? payload['content'] : ''
    let ownerId: string
    if (toActor === 'main') {
      ownerId = 'main'
    } else if (toActor.startsWith('sprite:')) {
      const spriteId = toActor.slice('sprite:'.length)
      const sprite = this.listSprites().find((item) => item.id === spriteId)
      const exposed = this.listExposedSpritesForPeer(peer.node_id).some(
        (item) => item.id === spriteId,
      )
      if (!sprite || sprite.status === 'archived' || !exposed) {
        throw new Error(tr('peer.dm_target_invalid', { node_id: peer.node_id, actor: toActor }))
      }
      ownerId = toActor
    } else {
      throw new Error(tr('peer.dm_target_invalid', { node_id: peer.node_id, actor: toActor }))
    }
    if (!this.router.getOwner(ownerId)) {
      throw new Error(tr('peer.dm_target_unknown', { actor: toActor }))
    }
    if (this.mailbox.getMessageByEventId(envelope.event_id)) {
      this.recordMetric(peer.node_id, { dedupHits: 1 })
      return { duplicate: true, peer }
    }
    const channelKey = peerDmChannelKey(peer.node_id, fromActor)
    const extra = asRecord(payload['extra']) ?? {}
    const roomName = cleanString(extra['room_name'])
    const roomChannelKey = cleanString(extra['room_channel_key'])
    const message = this.mailbox.appendMessage({
      channel_key: roomChannelKey || channelKey,
      channel_label: roomName || peer.display_name,
      speaker_kind: 'peer',
      speaker_id: fromActor,
      speaker_name: fromName,
      content,
      attachments: Array.isArray(payload['attachments'])
        ? (payload['attachments'] as unknown[])
        : [],
      event_id: envelope.event_id,
      created_at: envelope.timestamp,
      extra: {
        peer_node_id: peer.node_id,
        from_actor: fromActor,
        to_actor: toActor,
        ...(roomName ? { room_id: cleanString(extra['room_id']), room_dm: true } : {}),
      },
    })
    try {
      await this.router.routeInbound(ownerId, message, {
        is_mention: true,
        is_direct: true,
        is_system_alert: false,
        attention_mode: 'immediate',
        render_content: roomName
          ? tr('room.member_dm_inbound', {
              room: roomName,
              speaker: fromName,
              content,
            })
          : tr('peer.dm_inbound', {
              node: peer.display_name,
              actor: fromName,
              content,
            }),
        source: 'peer',
      })
    } catch (err) {
      log.warn(`peer dm from ${peer.node_id} was not delivered:`, err)
    }
    await this.emitPeerEvent({
      type: 'peer.dm',
      node_id: peer.node_id,
      data: { peer: peer.node_id, message },
    })
    this.emitStream(peer.node_id, {
      type: 'peer.dm',
      data: { peer: peer.node_id, message },
    })
    return { duplicate: false, peer, message }
  }

  // -------------------------------------------------------------------------
  // Cross-node room forwarding (host side) and external A2A rooms
  // -------------------------------------------------------------------------

  /**
   * Forward one room broadcast to a peer node. CoWorker peers receive the
   * standard `{ room, message, mentions }` payload exactly; external A2A
   * agents receive a standard JSON-RPC `message/send` and their synchronous
   * text reply is posted back into the room as a `peer` speaker.
   */
  async forwardRoomMessageToPeer(
    targetNodeId: string,
    event: RoomMessageEvent,
  ): Promise<PeerSendResult & { replyPosted?: boolean }> {
    const peer = this.peers.get(cleanString(targetNodeId))
    if (!peer) throw new Error(tr('peer.peer_missing', { node_id: targetNodeId }))
    if (!peer.enabled) throw new Error(tr('peer.envelope_disabled', { node_id: peer.node_id }))
    const room: RoomRecord = {
      ...event.room,
      host_node_id: event.room.host_node_id || this.identity.node_id,
    }
    const envelope = this.signEnvelope(
      'peer.room.message',
      {
        room,
        message: event.message,
        mentions: event.mentions,
      },
      { signed: peer.kind === 'coworker' },
    )
    const result = await this.sendOrQueue(peer, envelope, `room:${room.id}`)
    if (peer.kind !== 'external_a2a') return result
    const reply = cleanString(result.response)
    if (!reply) return result
    const rooms = this.getRooms()
    const localRoom = rooms?.getRoom(room.id) ?? null
    if (!rooms || !localRoom) return result
    try {
      await rooms.postMessage(localRoom.id, {
        speaker_kind: 'peer',
        speaker_id: peer.node_id,
        speaker_name: peer.display_name,
        content: reply,
        speaker_node_id: peer.node_id,
        speaker_actor: 'main',
        extra: {
          peer_node_id: peer.node_id,
          a2a_reply: true,
          context_id: `room:${room.id}`,
        },
      })
      return { ...result, replyPosted: true }
    } catch (err) {
      log.warn(`external A2A reply for room ${room.id} was not posted:`, err)
      return result
    }
  }

  // -------------------------------------------------------------------------
  // Room invites
  // -------------------------------------------------------------------------

  async sendRoomInvite(input: {
    targetNodeId: string
    targetActor: string
    room: RoomRecord
    inviterName?: string
    historyVisibleFromSeq?: number
  }): Promise<{ invite: PendingRoomInvite; result: PeerSendResult }> {
    const peer = this.peers.get(cleanString(input.targetNodeId))
    if (!peer) throw new Error(tr('peer.peer_missing', { node_id: input.targetNodeId }))
    if (peer.kind !== 'coworker') {
      throw new Error(
        tr('peer.dm_target_invalid', { node_id: peer.node_id, actor: input.targetActor }),
      )
    }
    if (!peer.enabled) throw new Error(tr('peer.envelope_disabled', { node_id: peer.node_id }))
    const timestamp = nowIso(this.now)
    const endpoints = this.getLocalEndpoints()
    const hostEndpoints = [
      ...stringArray(endpoints.direct_urls),
      ...(endpoints.relay_url ? [endpoints.relay_url] : []),
    ]
    const targetActor = cleanString(input.targetActor) || 'main'
    const invite: PendingRoomInvite = {
      invite_id: `inv_${randomBytes(9).toString('base64url')}`,
      room_id: input.room.id,
      room_name: input.room.name,
      room_kind: input.room.kind,
      host_node_id: this.identity.node_id,
      host_endpoints: hostEndpoints,
      inviter_node_id: this.identity.node_id,
      inviter_name: cleanString(input.inviterName) || this.getMainDisplayName() || 'main',
      target_actor: targetActor,
      history_visible_from_seq: Math.max(
        0,
        Math.trunc(input.historyVisibleFromSeq ?? this.getRooms()?.latestSeq(input.room.id) ?? 0),
      ),
      status: 'pending',
      created_at: timestamp,
      updated_at: timestamp,
      room_snapshot: deepClone(input.room),
    }
    const envelope = this.signEnvelope('peer.room.invite', {
      ...invite,
      room_snapshot: invite.room_snapshot,
    })
    const result = await this.sendOrQueue(peer, envelope, `peer:${peer.node_id}:${targetActor}`)
    this.emitStream(peer.node_id, { type: 'room.invite', data: { invite } })
    return { invite, result }
  }

  async handleInboundRoomInvite(envelope: SignedPeerEnvelope): Promise<InboundPeerInviteResult> {
    const verified = this.verifyInboundEnvelope(envelope)
    if (verified.duplicate) {
      const existing = this.invites.get(cleanString(asRecord(envelope.payload)?.['invite_id']))
      if (!existing) throw new Error(tr('peer.invite_invalid', { detail: 'missing invite_id' }))
      return { duplicate: true, peer: verified.peer, invite: deepClone(existing) }
    }
    return await this.processPeerInvite(envelope, verified.peer)
  }

  private async processPeerInvite(
    envelope: SignedPeerEnvelope,
    peer: PeerRecord,
  ): Promise<InboundPeerInviteResult> {
    if (envelope.type !== 'peer.room.invite') {
      throw new Error(tr('peer.event_type_unsupported', { type: envelope.type }))
    }
    const payload = asRecord(envelope.payload)
    if (!payload) throw new Error(tr('peer.invite_invalid', { detail: 'not an object' }))
    const inviteId = cleanString(payload['invite_id'])
    const roomId = cleanString(payload['room_id'])
    const hostNodeId = cleanString(payload['host_node_id'])
    const targetActor = cleanString(payload['target_actor'])
    if (!inviteId || !roomId || !ROOM_ID_PATTERN.test(roomId) || !targetActor) {
      throw new Error(tr('peer.invite_invalid', { detail: 'missing required fields' }))
    }
    if (hostNodeId !== peer.node_id) throw new Error(tr('peer.host_mismatch'))
    if (targetActor !== 'user' && targetActor !== 'main' && !targetActor.startsWith('sprite:')) {
      throw new Error(tr('peer.invite_invalid', { detail: 'invalid target_actor' }))
    }
    if (targetActor.startsWith('sprite:')) {
      const spriteId = targetActor.slice('sprite:'.length)
      if (!this.listSprites().some((sprite) => sprite.id === spriteId)) {
        throw new Error(tr('peer.dm_target_invalid', { node_id: peer.node_id, actor: targetActor }))
      }
    }
    const existing = this.invites.get(inviteId)
    if (existing) return { duplicate: true, peer, invite: deepClone(existing) }
    const timestamp = nowIso(this.now)
    const snapshot = asRecord(payload['room_snapshot'])
    const invite = normalizeInvite({
      ...payload,
      invite_id: inviteId,
      room_id: roomId,
      room_name: cleanString(payload['room_name']) || roomId,
      host_node_id: hostNodeId,
      host_endpoints: stringArray(payload['host_endpoints']).length
        ? stringArray(payload['host_endpoints'])
        : [
            ...peer.endpoints.direct_urls,
            ...(peer.endpoints.relay_url ? [peer.endpoints.relay_url] : []),
          ],
      inviter_node_id: cleanString(payload['inviter_node_id']) || peer.node_id,
      inviter_name: cleanString(payload['inviter_name']) || peer.display_name,
      target_actor: targetActor,
      status: 'pending',
      created_at: cleanString(payload['created_at']) || timestamp,
      updated_at: timestamp,
      ...(snapshot
        ? { room_snapshot: { ...(snapshot as unknown as RoomRecord), host_node_id: hostNodeId } }
        : {}),
    })
    if (!invite) throw new Error(tr('peer.invite_invalid', { detail: 'invalid invite' }))
    let stored = invite
    if (targetActor !== 'user' && peer.allow_auto_join_rooms) {
      stored = {
        ...invite,
        status: 'accepted',
        updated_at: timestamp,
      }
      this.addJoinedRoom(stored)
    }
    this.invites.set(stored.invite_id, stored)
    this.persistInvites()
    await this.emitPeerEvent({
      type: 'room.invite',
      node_id: peer.node_id,
      data: { invite: stored },
    })
    this.emitStream(peer.node_id, { type: 'room.invite', data: { invite: stored } })
    return { duplicate: false, peer, invite: deepClone(stored) }
  }

  listInvites(): PendingRoomInvite[] {
    return [...this.invites.values()]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((invite) => deepClone(invite))
  }

  acceptInvite(inviteId: string): PendingRoomInvite {
    const id = cleanString(inviteId)
    const invite = this.invites.get(id)
    if (!invite) throw new Error(tr('peer.invite_missing', { id }))
    if (invite.status === 'declined') throw new Error(tr('peer.invite_not_pending', { id }))
    if (invite.status === 'accepted') return deepClone(invite)
    const updated: PendingRoomInvite = {
      ...invite,
      status: 'accepted',
      updated_at: nowIso(this.now),
    }
    this.invites.set(id, updated)
    this.addJoinedRoom(updated)
    this.persistInvites()
    void this.emitPeerEvent({
      type: 'room.invite',
      node_id: invite.host_node_id,
      data: { invite: updated },
    })
    return deepClone(updated)
  }

  declineInvite(inviteId: string): PendingRoomInvite {
    const id = cleanString(inviteId)
    const invite = this.invites.get(id)
    if (!invite) throw new Error(tr('peer.invite_missing', { id }))
    if (invite.status === 'accepted') throw new Error(tr('peer.invite_not_pending', { id }))
    if (invite.status === 'declined') return deepClone(invite)
    const updated: PendingRoomInvite = {
      ...invite,
      status: 'declined',
      updated_at: nowIso(this.now),
    }
    this.invites.set(id, updated)
    this.persistInvites()
    void this.emitPeerEvent({
      type: 'room.invite',
      node_id: invite.host_node_id,
      data: { invite: updated },
    })
    return deepClone(updated)
  }

  private addJoinedRoom(invite: PendingRoomInvite): void {
    const room: JoinedRemoteRoom = {
      room_id: invite.room_id,
      room_name: invite.room_name,
      room_kind: invite.room_kind,
      host_node_id: invite.host_node_id,
      host_endpoints: [...invite.host_endpoints],
      history_visible_from_seq: invite.history_visible_from_seq,
      joined_at: nowIso(this.now),
    }
    this.joinedRooms.set(`${room.host_node_id}\u0000${room.room_id}`, room)
    this.persistJoinedRooms()
  }

  listJoinedRemoteRooms(): JoinedRemoteRoom[] {
    return [...this.joinedRooms.values()].map((room) => deepClone(room))
  }

  isJoinedRemoteRoom(roomId: string, hostNodeId: string): boolean {
    return this.joinedRooms.has(`${cleanString(hostNodeId)}\u0000${cleanString(roomId)}`)
  }

  // -------------------------------------------------------------------------
  // Connections and event stream
  // -------------------------------------------------------------------------

  /** `peer:` and joined remote `room:` connection rows for `list_connections`. */
  listConnectionSummaries(): ConnectionSummary[] {
    const out: ConnectionSummary[] = []
    const seen = new Set<string>()
    const push = (row: ConnectionSummary): void => {
      if (!row.participant_id || seen.has(row.participant_id)) return
      seen.add(row.participant_id)
      out.push(row)
    }
    for (const peer of [...this.peers.values()].sort((a, b) =>
      a.display_name.localeCompare(b.display_name),
    )) {
      if (!peer.enabled) continue
      const detail = tr('peer.connection_detail_active')
      push({
        participant_id: `peer:${peer.node_id}:main`,
        channel: 'peer',
        kind: 'peer',
        display_name: tr('peer.connection_line', {
          name: peer.display_name,
          node: peer.node_id,
          detail,
        }),
        active: true,
        last_sent_at: null,
        last_received_at: null,
      })
      let actors: CoworkerPeerActor[]
      try {
        actors = extractPeerExtension(peer.card)?.actors ?? []
      } catch {
        actors = []
      }
      for (const actor of actors) {
        if (actor.kind !== 'sprite' || !actor.id.startsWith('sprite:')) continue
        push({
          participant_id: `peer:${peer.node_id}:${actor.id}`,
          channel: 'peer',
          kind: 'peer_sprite',
          display_name: actor.name,
          active: true,
          last_sent_at: null,
          last_received_at: null,
        })
      }
    }
    for (const room of this.listJoinedRemoteRooms()) {
      push({
        participant_id: `room:${room.room_id}@${room.host_node_id}`,
        channel: 'room',
        kind: 'remote_room',
        display_name: tr('peer.connection_room_line', {
          room: room.room_name,
          host: room.host_node_id,
        }),
        active: true,
        last_sent_at: null,
        last_received_at: null,
      })
    }
    return out
  }

  subscribePeerStream(
    nodeId: string | null,
    listener: (event: PeerStreamEvent) => void,
  ): () => void {
    const key = cleanString(nodeId) || '*'
    const set = this.streamListeners.get(key) ?? new Set()
    set.add(listener)
    this.streamListeners.set(key, set)
    return () => {
      const current = this.streamListeners.get(key)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.streamListeners.delete(key)
    }
  }

  private emitStream(nodeId: string | null, event: PeerStreamEvent): void {
    const keys = cleanString(nodeId) ? ['*', cleanString(nodeId)] : ['*']
    for (const key of keys) {
      const set = this.streamListeners.get(key)
      if (!set) continue
      for (const listener of [...set]) {
        try {
          listener(event)
        } catch (err) {
          log.warn('peer stream listener failed:', err)
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // HTTP transport, outbox, and retries
  // -------------------------------------------------------------------------

  private signEnvelope(
    type: string,
    payload: unknown,
    options: { signed?: boolean } = {},
  ): SignedPeerEnvelope {
    const draft = {
      event_id: `evt_${randomBytes(12).toString('base64url')}`,
      from_node_id: this.identity.node_id,
      timestamp: nowIso(this.now),
      type,
      payload,
    }
    if (options.signed === false) return { ...draft, signature: '' }
    return signPeerEnvelope(draft, this.identity.private_key_pem)
  }

  private envelopeText(envelope: SignedPeerEnvelope): string {
    const payload = asRecord(envelope.payload) ?? {}
    if (typeof payload['content'] === 'string') return payload['content']
    const message = asRecord(payload['message'])
    if (message && typeof message['content'] === 'string') return message['content']
    if (typeof payload['room_name'] === 'string') {
      return tr('peer.invite_inbound', {
        inviter: cleanString(payload['inviter_name']) || envelope.from_node_id,
        actor: cleanString(payload['target_actor']) || 'main',
        room: cleanString(payload['room_name']),
        host: cleanString(payload['host_node_id']) || envelope.from_node_id,
      })
    }
    return envelope.type
  }

  private contextIdFor(envelope: SignedPeerEnvelope, fallback: string): string {
    const payload = asRecord(envelope.payload) ?? {}
    const room = asRecord(payload['room'])
    const roomId = cleanString(room?.['id']) || cleanString(payload['room_id'])
    return roomId ? `room:${roomId}` : fallback
  }

  private externalRoomText(envelope: SignedPeerEnvelope): string {
    const payload = asRecord(envelope.payload) ?? {}
    const room = asRecord(payload['room'])
    const message = asRecord(payload['message'])
    if (!room || !message) return this.envelopeText(envelope)
    const announcement = asRecord(room['announcement'])
    const announcementText =
      announcement && cleanString(announcement['content'])
        ? tr('peer.external_room_announcement', {
            version: Number(announcement['version']) || 1,
            content: cleanString(announcement['content']),
          })
        : ''
    return tr('peer.external_room_frame', {
      room: cleanString(room['name']) || cleanString(room['id']),
      announcement: announcementText,
      speaker: cleanString(message['speaker_name']) || 'peer',
      content: typeof message['content'] === 'string' ? message['content'] : '',
    })
  }

  private buildA2aRequest(
    peer: PeerRecord,
    envelope: SignedPeerEnvelope,
    contextFallback: string,
  ): string {
    const isCoworker = peer.kind === 'coworker'
    const text = isCoworker ? this.envelopeText(envelope) : this.externalRoomText(envelope)
    const metadata = isCoworker ? { [COWORKER_A2A_PEER_EXTENSION_URI]: envelope } : undefined
    return JSON.stringify({
      jsonrpc: '2.0',
      id: envelope.event_id,
      method: 'message/send',
      params: {
        message: {
          role: 'user',
          parts: [{ kind: 'text', text }],
          messageId: envelope.event_id,
          contextId: this.contextIdFor(envelope, contextFallback),
          ...(metadata ? { metadata } : {}),
        },
      },
    })
  }

  private pathForPeer(peer: PeerRecord): string {
    return peer.kind === 'coworker' ? '/a2a' : ''
  }

  private async defaultSendHttp(
    peer: PeerRecord,
    requestPath: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ): Promise<{ status: number; text: string }> {
    const bases = [
      ...peer.endpoints.direct_urls,
      ...(peer.endpoints.relay_url ? [peer.endpoints.relay_url] : []),
    ]
      .map((value) => value.trim().replace(/\/+$/, ''))
      .filter(Boolean)
    if (bases.length === 0) throw new Error(tr('peer.http_unavailable', { node_id: peer.node_id }))
    let lastError: unknown = null
    for (const base of bases) {
      try {
        const response = await fetch(`${base}${requestPath}`, {
          method: init.method,
          headers: init.headers,
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: AbortSignal.timeout(DEFAULT_PEER_SEND_TIMEOUT_MS),
        })
        return { status: response.status, text: await response.text() }
      } catch (err) {
        lastError = err
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(tr('peer.http_unavailable', { node_id: peer.node_id }))
  }

  private async deliverEnvelope(
    peer: PeerRecord,
    envelope: SignedPeerEnvelope,
    contextFallback: string,
  ): Promise<DeliveryAttempt> {
    const body = this.buildA2aRequest(peer, envelope, contextFallback)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    }
    if (peer.kind === 'coworker') {
      Object.assign(
        headers,
        signPeerRequestHeaders({
          nodeId: this.identity.node_id,
          body,
          privateKeyPem: this.identity.private_key_pem,
          timestamp: nowIso(this.now),
        }),
      )
    } else if (peer.auth_token) {
      headers['authorization'] = `Bearer ${peer.auth_token}`
    }
    const started = Date.now()
    try {
      const result = await (this.customSendHttp ?? this.defaultSendHttp.bind(this))(
        peer,
        this.pathForPeer(peer),
        { method: 'POST', headers, body },
      )
      const latency = Math.max(0, Date.now() - started)
      this.recordMetric(peer.node_id, {
        requests: 1,
        latencyMs: latency,
        bytesSent: Buffer.byteLength(body, 'utf8'),
        bytesReceived: Buffer.byteLength(result.text ?? '', 'utf8'),
      })
      if (result.status >= 200 && result.status < 300) {
        return { delivered: true, status: result.status, text: result.text }
      }
      return { delivered: false, status: result.status, text: result.text }
    } catch (err) {
      this.recordMetric(peer.node_id, {
        requests: 1,
        latencyMs: Math.max(0, Date.now() - started),
        bytesSent: Buffer.byteLength(body, 'utf8'),
      })
      return {
        delivered: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private enqueueOutbox(peer: PeerRecord, envelope: SignedPeerEnvelope, error: string): void {
    const now = this.now()
    const nextRetry = new Date(now.getTime() + OUTBOX_BACKOFF_MS[0]!).toISOString()
    try {
      this.db
        .prepare(
          `INSERT INTO peer_outbox
             (event_id, target_node_id, envelope_json, attempts, next_retry_at, last_error, created_at)
           VALUES (?, ?, ?, 0, ?, ?, ?)
           ON CONFLICT(event_id) DO UPDATE SET
             target_node_id = excluded.target_node_id,
             envelope_json = excluded.envelope_json,
             next_retry_at = excluded.next_retry_at,
             last_error = excluded.last_error`,
        )
        .run(
          envelope.event_id,
          peer.node_id,
          JSON.stringify(envelope),
          nextRetry,
          error,
          now.toISOString(),
        )
    } catch (err) {
      log.warn(`peer outbox enqueue for ${peer.node_id} failed:`, err)
    }
  }

  private async sendOrQueue(
    peer: PeerRecord,
    envelope: SignedPeerEnvelope,
    contextFallback: string,
  ): Promise<PeerSendResult> {
    const attempt = await this.deliverEnvelope(peer, envelope, contextFallback)
    if (attempt.delivered) {
      return {
        delivered: true,
        queued: false,
        event_id: envelope.event_id,
        ...(attempt.status !== undefined ? { status: attempt.status } : {}),
        ...(attempt.text !== undefined ? { response: this.extractA2aReply(attempt.text) } : {}),
      }
    }
    const transient =
      attempt.error !== undefined ||
      attempt.status === undefined ||
      attempt.status >= 500 ||
      attempt.status === 408 ||
      attempt.status === 429
    if (transient) {
      this.enqueueOutbox(peer, envelope, attempt.error ?? `HTTP ${attempt.status}`)
      this.recordMetric(peer.node_id, { outboxRetries: 1 })
      return {
        delivered: false,
        queued: true,
        event_id: envelope.event_id,
        ...(attempt.status !== undefined ? { status: attempt.status } : {}),
      }
    }
    return {
      delivered: false,
      queued: false,
      event_id: envelope.event_id,
      ...(attempt.status !== undefined ? { status: attempt.status } : {}),
      ...(attempt.text !== undefined ? { response: attempt.text } : {}),
    }
  }

  private extractA2aReply(raw: string | undefined): string {
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (!text) return ''
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return text
    }
    const root = asRecord(parsed)
    if (!root) return ''
    if (root['error']) return ''
    const result = asRecord(root['result'])
    if (!result) return ''
    const collectParts = (value: unknown): string => {
      if (!Array.isArray(value)) return ''
      const out: string[] = []
      for (const item of value) {
        const part = asRecord(item)
        if (!part) continue
        if (typeof part['text'] === 'string') out.push(part['text'])
      }
      return out.join('\n')
    }
    const direct = collectParts(result['parts'])
    if (direct) return direct
    if (Array.isArray(result['artifacts'])) {
      const parts: string[] = []
      for (const artifact of result['artifacts']) {
        const record = asRecord(artifact)
        if (!record) continue
        const textParts = collectParts(record['parts'])
        if (textParts) parts.push(textParts)
      }
      if (parts.length > 0) return parts.join('\n')
    }
    const status = asRecord(result['status'])
    const statusMessage = asRecord(status?.['message'])
    const statusText = collectParts(statusMessage?.['parts'])
    if (statusText) return statusText
    if (typeof result['text'] === 'string') return result['text']
    return ''
  }

  listOutboxEntries(): Array<{
    event_id: string
    target_node_id: string
    attempts: number
    next_retry_at: string
    last_error: string | null
    created_at: string
    envelope: SignedPeerEnvelope | null
  }> {
    const rows = this.db
      .prepare('SELECT * FROM peer_outbox ORDER BY created_at ASC')
      .all() as unknown as OutboxRow[]
    return rows.map((row) => {
      let envelope: SignedPeerEnvelope | null
      try {
        envelope = JSON.parse(row.envelope_json) as SignedPeerEnvelope
      } catch {
        envelope = null
      }
      return {
        event_id: row.event_id,
        target_node_id: row.target_node_id,
        attempts: Number(row.attempts ?? 0),
        next_retry_at: row.next_retry_at,
        last_error: row.last_error ?? null,
        created_at: row.created_at,
        envelope,
      }
    })
  }

  /** Retry due outbox entries with exponential backoff; delete after 20 attempts. */
  async flushOutbox(): Promise<{ attempted: number; delivered: number; retried: number }> {
    const now = this.now()
    const rows = this.db
      .prepare(
        `SELECT * FROM peer_outbox
         WHERE next_retry_at <= ? AND attempts < ?
         ORDER BY created_at ASC LIMIT 50`,
      )
      .all(now.toISOString(), MAX_OUTBOX_ATTEMPTS) as unknown as OutboxRow[]
    let delivered = 0
    let retried = 0
    for (const row of rows) {
      const peer = this.peers.get(row.target_node_id)
      if (!peer) {
        this.db.prepare('DELETE FROM peer_outbox WHERE event_id = ?').run(row.event_id)
        continue
      }
      let envelope: SignedPeerEnvelope
      try {
        envelope = JSON.parse(row.envelope_json) as SignedPeerEnvelope
      } catch {
        this.db.prepare('DELETE FROM peer_outbox WHERE event_id = ?').run(row.event_id)
        continue
      }
      const attempt = await this.deliverEnvelope(peer, envelope, `peer:${peer.node_id}:main`)
      if (attempt.delivered) {
        this.db.prepare('DELETE FROM peer_outbox WHERE event_id = ?').run(row.event_id)
        this.recordMetric(peer.node_id, { outboxRetries: 1 })
        delivered += 1
        continue
      }
      retried += 1
      const attempts = Number(row.attempts ?? 0) + 1
      if (attempts >= MAX_OUTBOX_ATTEMPTS) {
        this.db.prepare('DELETE FROM peer_outbox WHERE event_id = ?').run(row.event_id)
      } else {
        const delay = OUTBOX_BACKOFF_MS[Math.min(attempts, OUTBOX_BACKOFF_MS.length - 1)]!
        const nextRetry = new Date(this.now().getTime() + delay).toISOString()
        this.db
          .prepare(
            `UPDATE peer_outbox
             SET attempts = ?, next_retry_at = ?, last_error = ?
             WHERE event_id = ?`,
          )
          .run(attempts, nextRetry, attempt.error ?? `HTTP ${attempt.status ?? 0}`, row.event_id)
      }
      this.recordMetric(peer.node_id, { outboxRetries: 1 })
    }
    if (rows.length > 0) {
      await this.emitPeerEvent({
        type: 'peer.outbox.flushed',
        data: { attempted: rows.length, delivered, retried },
      })
    }
    return { attempted: rows.length, delivered, retried }
  }

  close(): void {
    this.streamListeners.clear()
    try {
      this.db.close()
    } catch {
      // Already closed.
    }
  }
}
