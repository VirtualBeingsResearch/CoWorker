import type { PeerRecord } from '@coworker/core'
import type {
  ConnectionPool,
  CoworkerConnectionStatus,
  PeerAdminOverview,
} from './connectionPool.js'
import type { HubEvent, ProactiveHub, ProactiveMessage, ProactiveRoom } from './proactiveHub.js'
import { TransportError } from '../transport/types.js'

/** The narrow pool surface this bridge relies on. */
export type CrossNodeBridgePool = Pick<
  ConnectionPool,
  | 'list'
  | 'statusOf'
  | 'getPeerAdminOverview'
  | 'getPairingBundle'
  | 'upsertPeer'
  | 'removePeer'
  | 'sendBridgedPrompt'
  | 'postBridgedRoomReply'
>

export interface RoomPeerLinkStatus {
  readonly nodeId: string
  readonly coworkerId: string | null
  readonly displayName: string
  readonly connectedInDsh: boolean
  readonly directPaired: boolean
  readonly kind: 'coworker' | 'external_a2a' | 'unknown'
}

export interface RoomFederationStatus {
  readonly mode: 'local_only' | 'direct_peer' | 'dsh_bridged' | 'mixed'
  readonly hostCoworkerId: string
  readonly hostNodeId: string | null
  readonly remoteNodes: readonly RoomPeerLinkStatus[]
  readonly unpairedCoworkerIds: readonly string[]
}

export interface CrossNodeBridgeOptions {
  readonly pool: CrossNodeBridgePool
  readonly hub: ProactiveHub
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
}

interface PeerCacheEntry extends PeerAdminOverview {
  readonly coworkerId: string
}

const MENTION_ALL_TOKENS = new Set(['all', 'everyone', '所有人'])
const MAX_SEEN_EVENTS = 2000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeToken(value: unknown): string {
  return stringField(value).replace(/^@/, '').toLowerCase()
}

function roomMembers(room: ProactiveRoom | Record<string, unknown>): Record<string, unknown>[] {
  const raw = (room as Record<string, unknown>)['members']
  return Array.isArray(raw) ? raw.filter(isRecord) : []
}

/**
 * Online cross-node federation: peer-roster cache, room mode computation, the
 * DSH-offline-capable pairing actions, and the temporary message bridge.
 *
 * The bridge is intentionally short-lived: while DSH is running it relays a
 * room turn from host A to an unpaired online CoWorker B, then posts B's reply
 * back into A's transcript. Once both sides exchange pairing bundles, direct
 * F2F delivery owns the room and the bridge stops forwarding.
 */
export class CrossNodeBridge {
  private readonly options: CrossNodeBridgeOptions
  private readonly cache = new Map<string, PeerCacheEntry>()
  private readonly seenEventIds = new Set<string>()
  private readonly inflight = new Set<Promise<void>>()
  private unsubscribe: (() => void) | null = null
  private disposed = false

  constructor(options: CrossNodeBridgeOptions) {
    this.options = options
    this.unsubscribe = options.hub.subscribe((event) => this.onHubEvent(event))
  }

  private get pool(): CrossNodeBridgePool {
    return this.options.pool
  }

  private get hub(): ProactiveHub {
    return this.options.hub
  }

  private onHubEvent(event: HubEvent): void {
    if (event.type !== 'coworker.room.message') return
    this.track(
      this.handleRoomMessage(event.data).catch((error: unknown) => {
        this.options.logger?.warn(
          `DSH cross-node bridge failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }),
    )
  }

  private track(run: Promise<void>): void {
    this.inflight.add(run)
    void run
      .catch(() => undefined)
      .finally(() => {
        this.inflight.delete(run)
      })
  }

  /** Wait for every in-flight bridge turn; used by deterministic tests. */
  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight])
    }
  }

  /**
   * Refresh the cached roster of every online teammate (or the named subset).
   *
   * A missing admin token still yields the node id and pending invites through
   * the communication-auth fallback, so a partially configured deployment can
   * compute room federation without peer-admin access.
   */
  async refreshPeersCache(coworkerIds?: readonly string[]): Promise<void> {
    const all = this.pool.list()
    const requested = coworkerIds
      ? coworkerIds
          .map((id) => all.find((coworker) => coworker.id === id))
          .filter((coworker): coworker is CoworkerConnectionStatus => coworker !== undefined)
      : all
    await Promise.all(
      requested.map(async (coworker) => {
        const previous = this.cache.get(coworker.id)
        if (!coworker.online) {
          this.cache.set(coworker.id, {
            coworkerId: coworker.id,
            supported: previous?.supported ?? false,
            adminAuthorized: previous?.adminAuthorized ?? false,
            node_id: coworker.nodeId ?? previous?.node_id ?? null,
            settings: previous?.settings ?? null,
            peers: previous?.peers ?? [],
            invites: previous?.invites ?? [],
          })
          return
        }
        try {
          const overview = await this.pool.getPeerAdminOverview(coworker.id)
          this.cache.set(coworker.id, {
            coworkerId: coworker.id,
            ...overview,
            node_id: overview.node_id ?? coworker.nodeId ?? previous?.node_id ?? null,
          })
        } catch (error) {
          this.options.logger?.warn(
            `peer roster for ${coworker.id} is unavailable: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }),
    )
  }

  /** Last cached admin/communication overview for one teammate. */
  cachedOverview(coworkerId: string): PeerAdminOverview | null {
    const entry = this.cache.get(coworkerId)
    if (!entry) return null
    return {
      supported: entry.supported,
      adminAuthorized: entry.adminAuthorized,
      node_id: entry.node_id,
      settings: entry.settings,
      peers: entry.peers,
      invites: entry.invites,
    }
  }

  /** Cached paired peers of one teammate (enabled entries only). */
  enabledPeersOf(coworkerId: string): readonly PeerRecord[] {
    return (this.cache.get(coworkerId)?.peers ?? []).filter((peer) => peer.enabled !== false)
  }

  nodeIdOf(coworkerId: string): string | null {
    const cached = this.cache.get(coworkerId)?.node_id
    if (cached) return cached
    return this.pool.statusOf(coworkerId)?.nodeId ?? null
  }

  /** Resolve the online teammate that owns one peer node id, if any. */
  coworkerForNode(nodeId: string): CoworkerConnectionStatus | null {
    if (!nodeId) return null
    for (const coworker of this.pool.list()) {
      const candidate = this.nodeIdOf(coworker.id) ?? coworker.nodeId
      if (candidate === nodeId) return coworker
    }
    return null
  }

  /**
   * Whether A and B have a mutually trusted direct link.
   *
   * The host must have B enabled. When B is a connected CoWorker with an admin
   * token, B must also have A enabled. Without B's admin token (or when B is an
   * external A2A agent) the host-side trust is authoritative, which is exactly
   * what "pair with me" means across unequal admin access.
   */
  isDirectlyPaired(hostCoworkerId: string, remoteNodeId: string): boolean {
    const hostNodeId = this.nodeIdOf(hostCoworkerId)
    if (!hostNodeId || !remoteNodeId) return false
    const hostPeer = (this.cache.get(hostCoworkerId)?.peers ?? []).find(
      (peer) => peer.node_id === remoteNodeId,
    )
    if (!hostPeer || hostPeer.enabled === false) return false
    const other = this.coworkerForNode(remoteNodeId)
    if (!other || other.id === hostCoworkerId) return true
    const otherEntry = this.cache.get(other.id)
    if (!otherEntry || otherEntry.adminAuthorized === false) return true
    return otherEntry.peers.some((peer) => peer.node_id === hostNodeId && peer.enabled !== false)
  }

  /**
   * Federation mode of one room as seen from its host teammate.
   *
   * Only active `kind === 'peer'` members count. Members without a node id and
   * the host's own node are ignored, so a local-only room keeps `local_only`.
   */
  roomFederationStatus(
    hostCoworkerId: string,
    room: ProactiveRoom | Record<string, unknown>,
  ): RoomFederationStatus {
    const hostNodeId = this.nodeIdOf(hostCoworkerId)
    const byNode = new Map<string, Record<string, unknown>>()
    for (const member of roomMembers(room)) {
      if (member['kind'] !== 'peer') continue
      const nodeId = stringField(member['node_id'])
      if (!nodeId || nodeId === hostNodeId) continue
      if (!byNode.has(nodeId)) byNode.set(nodeId, member)
    }
    const remoteNodes: RoomPeerLinkStatus[] = []
    for (const [nodeId, member] of byNode) {
      const other = this.coworkerForNode(nodeId)
      const directPaired = this.isDirectlyPaired(hostCoworkerId, nodeId)
      const kind = this.peerKindOf(hostCoworkerId, nodeId, other)
      remoteNodes.push({
        nodeId,
        coworkerId: other?.id ?? null,
        displayName: other?.displayName || stringField(member['display_name']) || nodeId,
        connectedInDsh: other?.online === true,
        directPaired,
        kind,
      })
    }
    const mode: RoomFederationStatus['mode'] =
      remoteNodes.length === 0
        ? 'local_only'
        : remoteNodes.every((node) => node.directPaired)
          ? 'direct_peer'
          : remoteNodes.every((node) => !node.directPaired) &&
              remoteNodes.some((node) => node.connectedInDsh)
            ? 'dsh_bridged'
            : 'mixed'
    const unpairedCoworkerIds: string[] = []
    for (const node of remoteNodes) {
      if (!node.connectedInDsh || node.directPaired) continue
      if (node.coworkerId && !unpairedCoworkerIds.includes(node.coworkerId)) {
        unpairedCoworkerIds.push(node.coworkerId)
      }
    }
    return {
      mode,
      hostCoworkerId,
      hostNodeId,
      remoteNodes,
      unpairedCoworkerIds,
    }
  }

  private peerKindOf(
    hostCoworkerId: string,
    remoteNodeId: string,
    other: CoworkerConnectionStatus | null,
  ): RoomPeerLinkStatus['kind'] {
    const hostPeer = (this.cache.get(hostCoworkerId)?.peers ?? []).find(
      (peer) => peer.node_id === remoteNodeId,
    )
    if (hostPeer) return hostPeer.kind === 'external_a2a' ? 'external_a2a' : 'coworker'
    return other ? 'coworker' : 'unknown'
  }

  /** One-click mutual pairing by exchanging both out-of-band bundles. */
  async pairCoworkers(coworkerAId: string, coworkerBId: string): Promise<void> {
    if (coworkerAId === coworkerBId) {
      throw new TransportError('a coworker cannot pair with itself', 'pairing_invalid')
    }
    const a = this.pool.statusOf(coworkerAId)
    const b = this.pool.statusOf(coworkerBId)
    if (!a) throw new TransportError(`unknown coworker ${coworkerAId}`, 'unknown_coworker')
    if (!b) throw new TransportError(`unknown coworker ${coworkerBId}`, 'unknown_coworker')
    if (!a.online || !b.online) {
      throw new TransportError('both teammates must be online to pair', 'offline')
    }
    const [bundleA, bundleB] = await Promise.all([
      this.pool.getPairingBundle(coworkerAId),
      this.pool.getPairingBundle(coworkerBId),
    ])
    if (!bundleA.bundle || !bundleB.bundle) {
      throw new TransportError('a pairing bundle is unavailable', 'pairing_unavailable')
    }
    await this.pool.upsertPeer(coworkerAId, {
      cardOrBundle: bundleB.bundle,
      displayName: b.displayName,
      allowAutoJoinRooms: true,
    })
    await this.pool.upsertPeer(coworkerBId, {
      cardOrBundle: bundleA.bundle,
      displayName: a.displayName,
      allowAutoJoinRooms: true,
    })
    await this.refreshPeersCache([coworkerAId, coworkerBId])
    this.hub.emitPeersUpdated('paired', [coworkerAId, coworkerBId])
  }

  /** Remove both sides of a direct link and fall back to the DSH bridge. */
  async unpairCoworkers(coworkerAId: string, coworkerBId: string): Promise<void> {
    if (coworkerAId === coworkerBId) {
      throw new TransportError('a coworker cannot unpair from itself', 'pairing_invalid')
    }
    const a = this.pool.statusOf(coworkerAId)
    const b = this.pool.statusOf(coworkerBId)
    if (!a) throw new TransportError(`unknown coworker ${coworkerAId}`, 'unknown_coworker')
    if (!b) throw new TransportError(`unknown coworker ${coworkerBId}`, 'unknown_coworker')
    const resolveNodeId = async (id: string): Promise<string | null> => {
      const cached = this.nodeIdOf(id)
      if (cached) return cached
      try {
        return (await this.pool.getPairingBundle(id)).nodeId
      } catch {
        return null
      }
    }
    const [nodeIdA, nodeIdB] = await Promise.all([
      resolveNodeId(coworkerAId),
      resolveNodeId(coworkerBId),
    ])
    if (nodeIdA) {
      await this.pool.removePeer(coworkerBId, nodeIdA).catch((error: unknown) => {
        if (!isNotFound(error)) throw error
      })
    }
    if (nodeIdB) {
      await this.pool.removePeer(coworkerAId, nodeIdB).catch((error: unknown) => {
        if (!isNotFound(error)) throw error
      })
    }
    await this.refreshPeersCache([coworkerAId, coworkerBId])
    this.hub.emitPeersUpdated('unpaired', [coworkerAId, coworkerBId])
  }

  private markSeen(eventId: string): boolean {
    if (!eventId) return true
    if (this.seenEventIds.has(eventId)) return false
    this.seenEventIds.add(eventId)
    while (this.seenEventIds.size > MAX_SEEN_EVENTS) {
      const oldest = this.seenEventIds.values().next().value
      if (oldest === undefined) break
      this.seenEventIds.delete(oldest)
    }
    return true
  }

  private shouldTrigger(
    member: Record<string, unknown>,
    mentions: readonly string[],
    message: ProactiveMessage,
  ): boolean {
    if (member['attention_mode'] === 'immediate') return true
    const memberId = stringField(member['id'])
    const displayName = stringField(member['display_name'])
    const tokens = new Set<string>()
    for (const value of [memberId, member['remote_actor'], displayName]) {
      const token = normalizeToken(value)
      if (token) tokens.add(token)
      if (token.includes('@')) {
        const actor = token.slice(0, token.lastIndexOf('@'))
        if (actor) tokens.add(actor)
      }
    }
    for (const raw of mentions) {
      const token = normalizeToken(raw)
      if (!token) continue
      if (MENTION_ALL_TOKENS.has(token)) return true
      if (tokens.has(token)) return true
    }
    const content = message.text ?? ''
    if (displayName && content.toLowerCase().includes(`@${displayName.toLowerCase()}`)) {
      return true
    }
    if (/@(?:all|everyone|所有人)(?![A-Za-z0-9_:-])/iu.test(content)) return true
    return false
  }

  /**
   * Bridge one inbound room message to each unpaired, online peer member.
   *
   * Loop guard: a message already stamped `bridged_by_dsh` is never re-bridged.
   * Duplicate guard: `eventId` (or the message id) is remembered for the process
   * lifetime in a bounded FIFO set, so an SSE replay cannot double-deliver.
   */
  private async handleRoomMessage(data: {
    readonly coworkerId: string
    readonly room: ProactiveRoom
    readonly message: ProactiveMessage
    readonly mentions: readonly string[]
  }): Promise<void> {
    const { coworkerId: hostCoworkerId, room, message } = data
    if (!hostCoworkerId || !room?.id || this.disposed) return
    const extra = isRecord(message.extra) ? message.extra : {}
    if (extra['bridged_by_dsh'] === true) return
    if (!message.text?.trim()) return
    const eventId = message.eventId || message.id
    if (!eventId) return

    let hostNodeId = this.nodeIdOf(hostCoworkerId)
    if (!hostNodeId) {
      await this.refreshPeersCache([hostCoworkerId])
      hostNodeId = this.nodeIdOf(hostCoworkerId)
    }
    if (!hostNodeId) return
    if (!this.cache.has(hostCoworkerId)) {
      await this.refreshPeersCache([hostCoworkerId])
    }
    if (!this.markSeen(eventId)) return

    const mentions =
      data.mentions && data.mentions.length > 0 ? data.mentions : (message.mentions ?? [])
    const senderName = message.actorName?.trim() || message.actor
    const conversationId = `dsh-bridge:${hostCoworkerId}:${room.id}`
    for (const member of roomMembers(room)) {
      if (member['kind'] !== 'peer') continue
      const nodeId = stringField(member['node_id'])
      if (!nodeId || nodeId === hostNodeId) continue
      const target = this.coworkerForNode(nodeId)
      if (!target || target.id === hostCoworkerId || !target.online) continue
      if (this.isDirectlyPaired(hostCoworkerId, nodeId)) continue
      const memberId = stringField(member['id'])
      if (message.actor === memberId || stringField(extra['origin_node_id']) === nodeId) {
        continue
      }
      if (!this.shouldTrigger(member, mentions, message)) continue
      const remoteActor = stringField(member['remote_actor']) || 'main'
      let reply: string | null
      try {
        reply = await this.pool.sendBridgedPrompt(target.id, {
          remoteActor,
          prompt: message.text,
          senderName,
          conversationId,
        })
      } catch (error) {
        this.options.logger?.warn(
          `DSH bridge to ${target.id} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        continue
      }
      if (!reply || !reply.trim()) continue
      try {
        await this.pool.postBridgedRoomReply(hostCoworkerId, room.id, {
          senderId: memberId || `main@${nodeId}`,
          senderName: stringField(member['display_name']) || memberId || target.displayName,
          content: reply,
          originNodeId: nodeId,
          originActor: remoteActor,
          bridgeEventId: eventId,
        })
      } catch (error) {
        this.options.logger?.warn(
          `DSH bridged reply from ${target.id} could not be posted: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }
  }

  /** The bridge is process-scoped; removing a teammate does not drop it. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe?.()
    this.unsubscribe = null
    this.inflight.clear()
    this.seenEventIds.clear()
    this.cache.clear()
  }
}

function isNotFound(error: unknown): boolean {
  if (error instanceof TransportError) {
    return error.status === 404 || error.code === 'not_found'
  }
  return Boolean(error) && (error as { status?: unknown }).status === 404
}
