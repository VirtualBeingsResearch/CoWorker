import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { SqliteStorage } from '@virtualbeings/im-proto/storage-sqlite'
import {
  ImNode,
  RoomService,
  ImAttachmentService,
  type NodeEvent,
  type ReceiveFrameResult,
  type RelayPriority,
  type PeerRelayFrame as NodePeerRelayFrame,
} from '@virtualbeings/im-proto/node'
import {
  buildImA2aAgentCard,
  createPeerEventId,
  createPeerRelayFrame,
  decodePairingBundle,
  decryptEnvelopeForRecipient,
  encodePairingBundle,
  extractImA2aPeerExtension,
  publicImIdentity,
  signEnvelope,
  signHopRequest,
  validateImNodeIdentityPublic,
  validatePrivateIdentity,
  verifyEnvelope,
  stripRecipientsForBranch,
  validatePeerRelayFrame,
  verifyHopRequestSignature,
  type A2aAgentCard,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
  type PeerEnvelope,
  type PeerEventType,
  type PeerRelayFrame,
} from '@virtualbeings/im-proto/wire'

/** A structural source of the already-persisted human IM node identity. */
export interface HumanImIdentityProvider {
  getIdentity(): ImNodeIdentity | Promise<ImNodeIdentity>
}
export type HumanImIdentitySource = ImNodeIdentity | HumanImIdentityProvider

/** Public peer record; private relay credentials are never exposed. */
export interface HumanImPeer extends ImNodeIdentityPublic {
  name: string
  enabled: boolean
  allow_relay: boolean
  paired: boolean
  endpoint?: string
  relay_url?: string
  via_node_id?: string
  relay_token_configured: boolean
  last_verified_at?: string
}
interface StoredPeer extends HumanImPeer {
  relay_token?: string
}
const PEER_PREFIX = 'human-im:peer:'
const SETTINGS_KEY = 'human-im:settings'

export interface HumanImTransportRequest {
  readonly url: string
  readonly body: Uint8Array
  readonly headers: Headers
}

/** Global node settings. `allow_auto_join_rooms` is intentionally not per peer. */
export interface HumanImSettings {
  capabilities: { participant: boolean; relay: boolean; host: boolean }
  allow_auto_join_rooms: boolean
  allow_relay: boolean
}
export interface HumanImRuntimeOptions {
  readonly dataDir: string
  /** Existing human identity or provider; runtime never owns identity persistence. */
  readonly identity: HumanImIdentitySource
  readonly name?: string
  readonly description?: string
  readonly endpoints?: readonly string[] | (() => readonly string[])
  readonly transport?: (
    peer: HumanImPeer,
    request: HumanImTransportRequest,
  ) => Promise<void | false>
  readonly now?: () => number
  readonly fetchImpl?: typeof fetch
}
export type HumanImEnvelopeListener = (envelope: PeerEnvelope) => void | Promise<void>
export type HumanImEventListener = (event: NodeEvent) => void | Promise<void>

/**
 * Standalone human-owned IM runtime for the DSH Host. `receive` accepts the exact
 * raw JSON request bytes and `x-im-node-id`, `x-im-timestamp`, `x-im-signature`
 * headers. Outbound default HTTP POSTs target `/a2a`, signed over those raw bytes.
 */
export interface HumanImRuntime {
  readonly publicIdentity: ImNodeIdentityPublic
  readonly node: ImNode
  readonly rooms: RoomService
  readonly attachments: ImAttachmentService
  readonly storage: SqliteStorage
  settings(): HumanImSettings
  probePeer(nodeId: string): Promise<{ reachable: boolean }>
  configure(
    patch: Omit<Partial<HumanImSettings>, 'capabilities'> & {
      capabilities?: Partial<HumanImSettings['capabilities']>
    },
  ): Promise<HumanImSettings>
  listPeers(): Promise<HumanImPeer[]>
  addPeer(cardOrCode: string | Record<string, unknown>, name?: string): Promise<HumanImPeer>
  updatePeer(
    nodeId: string,
    patch: {
      enabled?: boolean
      allow_relay?: boolean
      endpoint?: string
      relay_url?: string
      relay_token?: string | null
    },
  ): Promise<HumanImPeer>
  removePeer(nodeId: string): Promise<boolean>
  card(): Promise<A2aAgentCard>
  pairingCode(): Promise<string>
  sendEvent(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
    priority?: RelayPriority,
  ): Promise<{ event_id: string; status: 'sent' | 'queued' }>
  sendTransient(targets: string[], type: PeerEventType, payload: unknown): Promise<unknown>
  receive(rawBody: Uint8Array, headers: Headers): Promise<ReceiveFrameResult>
  onEnvelope(listener: HumanImEnvelopeListener): () => void
  onEvent(listener: HumanImEventListener): () => void
  health(): Promise<{ outbox: Awaited<ReturnType<ImNode['getOutbox']>> }>
  flush(): Promise<Awaited<ReturnType<ImNode['flushOutbox']>>>
  close(): Promise<void>
}

/**
 * Desktop defaults follow the integration design: the resident DSH node can
 * host rooms (otherwise every create-room flow fails with `host_disabled`),
 * relay for paired neighbors, and of course participate. Users can still turn
 * any capability off in the node settings.
 */
const DEFAULT_SETTINGS: HumanImSettings = {
  capabilities: { participant: true, relay: true, host: true },
  allow_auto_join_rooms: true,
  allow_relay: true,
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function publicPeer(peer: StoredPeer): HumanImPeer {
  const { relay_token: _secret, ...rest } = peer
  void _secret
  return {
    ...rest,
    relay_token_configured: Boolean(peer.relay_token),
    ...(peer.last_verified_at ? { last_verified_at: peer.last_verified_at } : {}),
  }
}

/** SQLite-backed peer registry owned by the human IM runtime. */
class PeerRegistry {
  private readonly cache = new Map<string, StoredPeer>()
  constructor(
    private readonly storage: SqliteStorage,
    private readonly localNodeId: string,
    private readonly now: () => number,
  ) {}
  async list(): Promise<HumanImPeer[]> {
    const entries = await this.storage.entries<StoredPeer>(PEER_PREFIX)
    for (const { value } of entries) this.cache.set(value.node_id, value)
    return entries.map(({ value }) => publicPeer(value))
  }
  private async stored(id: string): Promise<StoredPeer | undefined> {
    let p = this.cache.get(id)
    if (!p) {
      p = await this.storage.get<StoredPeer>(PEER_PREFIX + id)
      if (p) this.cache.set(id, p)
    }
    return p
  }
  async get(id: string): Promise<HumanImPeer | undefined> {
    const peer = await this.stored(id)
    return peer ? publicPeer(peer) : undefined
  }
  async outbound(id: string): Promise<{ peer: HumanImPeer; token?: string } | undefined> {
    const peer = await this.stored(id)
    return peer
      ? {
          peer: publicPeer(peer),
          ...(peer.relay_token ? { token: peer.relay_token } : {}),
        }
      : undefined
  }
  async resolve(id: string): Promise<ImNodeIdentityPublic | undefined> {
    const p = await this.stored(id)
    return p?.enabled ? p : undefined
  }
  async add(
    identity: ImNodeIdentityPublic,
    name: string,
    endpoint?: string,
    paired = true,
    via_node_id?: string,
  ): Promise<HumanImPeer> {
    const valid = await validateImNodeIdentityPublic(identity)
    if (valid.node_id === this.localNodeId) throw new TypeError('cannot pair local identity')
    const old = await this.stored(valid.node_id)
    if (
      old &&
      (valid.public_key !== old.public_key ||
        valid.enc_key_epoch < old.enc_key_epoch ||
        (valid.enc_key_epoch === old.enc_key_epoch && valid.enc_public_key !== old.enc_public_key))
    )
      throw new TypeError('peer key binding changed')
    if (!paired && old?.paired) return publicPeer(old)
    if (!paired && (!via_node_id || !this.isPaired(via_node_id)))
      throw new Error('untrusted peer route')
    const peer: StoredPeer = {
      ...valid,
      name: name.trim() || old?.name || valid.node_id,
      enabled: paired || (old?.enabled ?? true),
      allow_relay: paired ? (old?.allow_relay ?? true) : false,
      paired,
      ...(!paired ? { via_node_id } : {}),
      relay_token_configured: Boolean(old?.relay_token),
      ...(endpoint ? { endpoint } : old?.endpoint ? { endpoint: old.endpoint } : {}),
      ...(old?.relay_url ? { relay_url: old.relay_url } : {}),
      ...(old?.relay_token ? { relay_token: old.relay_token } : {}),
      ...(old?.last_verified_at ? { last_verified_at: old.last_verified_at } : {}),
    }
    await this.storage.set(PEER_PREFIX + peer.node_id, peer)
    this.cache.set(peer.node_id, peer)
    return publicPeer(peer)
  }
  async update(
    id: string,
    patch: {
      enabled?: boolean
      allow_relay?: boolean
      endpoint?: string
      relay_url?: string
      relay_token?: string | null
    },
  ): Promise<HumanImPeer> {
    const old = await this.stored(id)
    if (!old) throw new Error('unknown IM peer')
    const { relay_token, ...fields } = patch
    const next: StoredPeer = { ...old, ...fields }
    if (relay_token === null) delete next.relay_token
    else if (relay_token?.trim()) next.relay_token = relay_token
    next.relay_token_configured = Boolean(next.relay_token)
    await this.storage.set(PEER_PREFIX + id, next)
    this.cache.set(id, next)
    return publicPeer(next)
  }
  async verified(id: string): Promise<void> {
    const old = await this.stored(id)
    if (!old) return
    const next = { ...old, last_verified_at: new Date(this.now()).toISOString() }
    this.cache.set(id, next)
    await this.storage.set(PEER_PREFIX + id, next)
  }
  async remove(id: string): Promise<boolean> {
    this.cache.delete(id)
    return this.storage.delete(PEER_PREFIX + id)
  }
  isPaired(id: string): boolean {
    const p = this.cache.get(id)
    return Boolean(p?.paired && p.enabled)
  }
  nextHop(id: string): string | undefined {
    const p = this.cache.get(id)
    if (!p?.enabled) return undefined
    if (!p.via_node_id) return p.paired ? id : undefined
    const via = this.cache.get(p.via_node_id)
    return via?.paired && via.enabled && via.allow_relay && via.capabilities.relay
      ? via.node_id
      : undefined
  }
  canRelay(id: string, localRelay: boolean): boolean {
    const p = this.cache.get(id)
    return localRelay && !!p?.enabled && !!this.nextHop(id)
  }
}

class Runtime implements HumanImRuntime {
  readonly publicIdentity: ImNodeIdentityPublic
  readonly node: ImNode
  readonly rooms: RoomService
  readonly attachments: ImAttachmentService
  private readonly peers: PeerRegistry
  private readonly envelopeListeners = new Set<HumanImEnvelopeListener>()
  private readonly eventListeners = new Set<HumanImEventListener>()
  private config: HumanImSettings
  private closed = false
  private timer?: ReturnType<typeof setInterval>
  private maintenance?: Promise<void>
  constructor(
    private readonly identity: ImNodeIdentity,
    private readonly options: HumanImRuntimeOptions,
    readonly storage: SqliteStorage,
    settings: HumanImSettings,
  ) {
    this.config = settings
    this.identity.capabilities = { ...settings.capabilities }
    this.identity.actors = ['default']
    this.publicIdentity = publicImIdentity(identity)
    this.publicIdentity.capabilities = { ...settings.capabilities }
    this.peers = new PeerRegistry(storage, identity.node_id, () => options.now?.() ?? Date.now())
    this.node = new ImNode({
      identity: this.publicIdentity,
      storage,
      transport: { sendFrame: (frame) => this.dispatch(frame as PeerRelayFrame) },
      events: { publish: (event) => this.publish(event) },
      policy: {
        authorize: async (context) => {
          if (context.action === 'frame.forward' && !this.config.allow_relay)
            throw new Error('relay disabled')
          if (
            context.action === 'frame.receive' &&
            context.actor_node_id &&
            !(await this.peers.resolve(context.actor_node_id))
          )
            throw new Error('unknown origin peer')
          return true
        },
      },
      canRelay: () => this.config.allow_relay,
      canRoute: (target, frame) =>
        this.peers.canRelay(target, this.config.allow_relay) &&
        this.relayRoomAllowed(frame, target),
      now: options.now,
      deliver: (frame) => this.deliver(frame as PeerRelayFrame),
      allowRelay: settings.allow_relay,
      maxHops: 4,
    })
    this.rooms = new RoomService({
      identity,
      storage,
      sendEvent: (targets, type, payload, priority) =>
        this.sendEvent(targets, type, payload, priority),
      sendTransient: (targets, type, payload) => this.sendTransient(targets, type, payload),
      events: { publish: (event) => this.publish(event) },
      actors: () => this.actors(),
      canAutoJoin: (inviter, actor) =>
        this.config.allow_auto_join_rooms && this.peers.isPaired(inviter) && actor === 'default',
      resolvePeer: (id) => this.peers.resolve(id),
      now: options.now,
      rememberPeer: async (peer, via) => {
        if (peer.node_id !== identity.node_id) await this.peers.add(peer, '', undefined, false, via)
      },
      routeViaOldHost: async (_target, old) => this.peers.isPaired(old),
    })
    this.attachments = new ImAttachmentService({
      dataDir: options.dataDir,
      nodeId: identity.node_id,
      sendEvent: (target, type, payload) =>
        this.sendEvent([target], type, payload as never, 'blob'),
      roomUploadLimit: (room, from, actor) =>
        this.rooms.roomUploadLimit(room, from, actor ?? 'default'),
    })
  }
  private actors(): string[] {
    return ['default']
  }
  private relayRoomAllowed(frame: NodePeerRelayFrame, target: string): boolean {
    if (!frame.room_id) return true
    return this.rooms
      .list('default')
      .some(
        (view) =>
          view.room_id === frame.room_id &&
          view.allow_multi_hop &&
          view.members.some((m) => m.node_id === frame.origin_node_id) &&
          view.members.some((m) => m.node_id === target),
      )
  }
  async start() {
    await this.listPeers()
    await this.rooms.hydrate()
    this.timer = setInterval(() => {
      if (!this.maintenance && !this.closed)
        this.maintenance = (async () => {
          await this.flush()
          await this.rooms.retryPendingJoins()
        })()
          .catch(() => undefined)
          .finally(() => {
            this.maintenance = undefined
          })
    }, 5000)
    this.timer.unref?.()
  }
  settings(): HumanImSettings {
    return structuredClone(this.config)
  }
  async configure(
    patch: Omit<Partial<HumanImSettings>, 'capabilities'> & {
      capabilities?: Partial<HumanImSettings['capabilities']>
    },
  ): Promise<HumanImSettings> {
    const caps = { ...this.config.capabilities, ...patch.capabilities }
    if (![caps.host, caps.relay, caps.participant].every((v) => typeof v === 'boolean'))
      throw new TypeError('invalid capabilities')
    const next: HumanImSettings = {
      capabilities: caps,
      allow_auto_join_rooms: patch.allow_auto_join_rooms ?? this.config.allow_auto_join_rooms,
      allow_relay: patch.allow_relay ?? patch.capabilities?.relay ?? this.config.allow_relay,
    }
    if (next.capabilities.host) next.capabilities.participant = true
    if (!Object.values(next.capabilities).some(Boolean))
      throw new TypeError('at least one IM capability is required')
    if (typeof next.allow_auto_join_rooms !== 'boolean' || typeof next.allow_relay !== 'boolean')
      throw new TypeError('invalid IM settings')
    this.config = next
    this.publicIdentity.capabilities = { ...next.capabilities }
    this.identity.capabilities = { ...next.capabilities }
    await this.storage.set(SETTINGS_KEY, next)
    return this.settings()
  }
  async listPeers(): Promise<HumanImPeer[]> {
    return this.peers.list()
  }
  async addPeer(cardOrCode: string | Record<string, unknown>, name = ''): Promise<HumanImPeer> {
    if (typeof cardOrCode === 'string') {
      const decoded = await decodePairingBundle(cardOrCode)
      const identity = decoded.peerExtension ?? (await extractImA2aPeerExtension(decoded.card))
      if (!identity) throw new TypeError('pairing card has no valid IM identity')
      return this.peers.add(identity, name || decoded.card.name, decoded.card.url)
    }
    if (!record(cardOrCode)) throw new TypeError('invalid A2A card')
    const card = cardOrCode as unknown as A2aAgentCard
    const identity = await extractImA2aPeerExtension(card)
    if (!identity) throw new TypeError('A2A card has no valid IM identity')
    return this.peers.add(identity, name || card.name || '', card.url)
  }
  updatePeer(nodeId: string, patch: Parameters<PeerRegistry['update']>[1]): Promise<HumanImPeer> {
    return this.peers.update(nodeId, patch)
  }
  removePeer(nodeId: string): Promise<boolean> {
    return this.peers.remove(nodeId)
  }
  private endpoints(): string[] {
    return [
      ...(typeof this.options.endpoints === 'function'
        ? this.options.endpoints()
        : (this.options.endpoints ?? this.identity.endpoints ?? [])),
    ]
  }
  async card(): Promise<A2aAgentCard> {
    const endpoints = this.endpoints()
    return buildImA2aAgentCard({
      identity: { ...this.publicIdentity, endpoints, actors: this.actors() },
      name: this.options.name?.trim() || this.identity.node_id,
      description: this.options.description,
      url: endpoints[0] ?? '',
    })
  }
  async pairingCode(): Promise<string> {
    return encodePairingBundle(await this.card())
  }
  async sendEvent(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
    priority: RelayPriority = 'control',
  ) {
    if (!this.config.capabilities.participant && !this.config.capabilities.host)
      throw new Error('participant capability disabled')
    const recipients: ImNodeIdentityPublic[] = []
    for (const target of [...new Set(targets)]) {
      const peer = await this.peers.resolve(target)
      if (!peer) throw new Error(`unknown or disabled peer: ${target}`)
      recipients.push(peer)
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.identity.node_id,
        timestamp: new Date(this.options.now?.() ?? Date.now()).toISOString(),
        type,
        payload,
      } as never,
      this.identity,
    )
    const frame = await createPeerRelayFrame(envelope, recipients, {
      target_node_ids: recipients.map((peer) => peer.node_id),
      priority,
      hop_limit: 4,
    })
    const sent = await this.node.send(frame as never)
    return { event_id: frame.event_id, status: sent.status as 'sent' | 'queued' }
  }
  sendTransient(targets: string[], type: PeerEventType, payload: unknown): Promise<unknown> {
    if (!this.config.capabilities.participant && !this.config.capabilities.host)
      throw new Error('participant capability disabled')
    return this.sendEventTransient(targets, type, payload)
  }
  private async sendEventTransient(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
  ): Promise<unknown> {
    const recipients: ImNodeIdentityPublic[] = []
    for (const target of [...new Set(targets)]) {
      const peer = await this.peers.resolve(target)
      if (!peer) throw new Error(`unknown or disabled peer: ${target}`)
      recipients.push(peer)
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.identity.node_id,
        timestamp: new Date(this.options.now?.() ?? Date.now()).toISOString(),
        type,
        payload,
      } as never,
      this.identity,
    )
    const frame = await createPeerRelayFrame(envelope, recipients, {
      target_node_ids: recipients.map((peer) => peer.node_id),
      priority: 'control',
      hop_limit: 4,
    })
    return this.node.sendTransient(frame as never)
  }
  private async dispatch(frame: PeerRelayFrame): Promise<void> {
    const branches = new Map<string, string[]>()
    const forwarding = frame.origin_node_id !== this.publicIdentity.node_id
    for (const target of frame.target_node_ids) {
      if (
        forwarding &&
        (!this.config.capabilities.relay ||
          !this.peers.canRelay(target, this.config.allow_relay) ||
          !this.relayRoomAllowed(frame, target))
      )
        throw new Error('relay denied')
      const hop = this.peers.nextHop(target)
      if (!hop || frame.route_trace.includes(hop)) throw new Error('unreachable peer route')
      branches.set(hop, [...(branches.get(hop) ?? []), target])
    }
    for (const [hop, targets] of branches) {
      const outbound = await this.peers.outbound(hop)
      if (!outbound?.peer.enabled || !outbound.peer.paired) throw new Error('untrusted next hop')
      const branch = {
        ...frame,
        target_node_ids: targets,
        encrypted: stripRecipientsForBranch(frame.encrypted, this.publicIdentity.node_id, targets),
      }
      const body = new TextEncoder().encode(JSON.stringify(branch))
      const headers = async (authorization = false) => {
        const timestamp = new Date(this.options.now?.() ?? Date.now()).toISOString()
        return new Headers({
          'content-type': 'application/json',
          'x-im-node-id': this.publicIdentity.node_id,
          'x-im-timestamp': timestamp,
          'x-im-signature': await signHopRequest(body, this.identity, timestamp),
          ...(authorization && outbound.token ? { authorization: `Bearer ${outbound.token}` } : {}),
        })
      }
      const direct = [
        ...new Set(
          [outbound.peer.endpoint, ...(outbound.peer.endpoints ?? [])].filter(
            (v): v is string => !!v,
          ),
        ),
      ]
      let delivered = false
      const exactRelay = outbound.peer.relay_url
        ? { url: outbound.peer.relay_url, exact: true }
        : undefined
      const candidates = [
        ...direct.map((url) => ({ url, exact: false })),
        ...(exactRelay ? [exactRelay] : []),
      ]
      const firstUrl = candidates[0]?.url ?? ''
      if (this.options.transport)
        delivered =
          (await this.options.transport(outbound.peer, {
            url: firstUrl,
            body,
            headers: await headers(),
          })) !== false
      for (const candidate of candidates) {
        if (delivered) break
        try {
          const url = new URL(candidate.url)
          if (
            url.username ||
            url.password ||
            (url.protocol !== 'https:' &&
              !(
                url.protocol === 'http:' &&
                ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
              ))
          )
            continue
          if (!candidate.exact && !url.pathname.endsWith('/a2a'))
            url.pathname = `${url.pathname.replace(/\/$/, '')}/a2a`
          const authenticated = await headers()
          if (candidate.exact && outbound.token)
            authenticated.set('authorization', `Bearer ${outbound.token}`)
          const response = await (this.options.fetchImpl ?? fetch)(url, {
            method: 'POST',
            redirect: 'error',
            headers: authenticated,
            body,
            signal: AbortSignal.timeout(5000),
          })
          await response.body?.cancel()
          delivered = response.ok
        } catch {
          /* Try the next configured endpoint, without leaking bearer credentials. */
        }
      }
      if (!delivered) throw new Error('IM_TRANSPORT_UNAVAILABLE')
      await this.peers.verified(hop)
      // Direct recipient's 2xx accepts durable responsibility. A relay next hop is not an end-recipient ACK.
      if (targets.length === 1 && targets[0] === hop)
        await this.node.acknowledge(frame.event_id, hop)
    }
  }
  private async deliver(frame: PeerRelayFrame): Promise<void> {
    const envelope = await decryptEnvelopeForRecipient(frame.encrypted as never, this.identity, {
      event_id: frame.event_id,
      origin_node_id: frame.origin_node_id,
      ...(frame.room_id ? { room_id: frame.room_id } : {}),
    })
    const origin = await this.peers.resolve(envelope.from_node_id)
    if (!origin || !(await verifyEnvelope(envelope, origin)))
      throw new Error('invalid signed IM envelope')
    if (envelope.from_node_id !== frame.origin_node_id) throw new Error('IM origin mismatch')
    const from = envelope.from_node_id,
      local = this.publicIdentity.node_id
    const p = envelope.payload as unknown as Record<string, unknown>
    const kind = envelope.type
    const paired = this.peers.isPaired(from)
    if (kind === 'peer.room.ping') return
    const ephemeral =
      kind === 'peer.voice.signal' ||
      kind === 'peer.voice.presence' ||
      kind === 'peer.room.typing' ||
      kind === 'peer.room.read_cursor'
    if (kind === 'peer.dm') {
      const message = envelope.payload
      if (
        message.to_actor !== 'default' ||
        (!message.room_id && !paired) ||
        (message.room_id &&
          !(await this.rooms.authorizeMemberDm(
            message.room_id,
            from,
            local,
            message.from_actor,
            'default',
          )))
      )
        throw new Error('IM_DM_DENIED')
    } else if (ephemeral) {
      const actor = kind === 'peer.voice.signal' ? p.from_actor : (p.actor_id ?? p.actor)
      const views = this.rooms
        .list('default')
        .filter(
          (view) =>
            view.room_id === p.room_id &&
            (p.host_node_id === undefined || view.host_node_id === p.host_node_id),
        )
      const view = views.length === 1 ? views[0] : undefined
      if (
        !view ||
        p.host_node_id !== view.host_node_id ||
        !view.members.some((m) => m.node_id === from && m.actor === actor) ||
        !view.members.some((m) => m.node_id === local && m.actor === 'default') ||
        (kind.startsWith('peer.voice.') && view.kind !== 'voice') ||
        (kind === 'peer.voice.signal' && p.to_actor !== 'default') ||
        (kind === 'peer.room.read_cursor' && !view.read_receipts_enabled)
      )
        throw new Error('IM_ROOM_SIGNAL_DENIED')
    } else if (kind === 'peer.blob.chunk' || kind === 'peer.blob.request') {
      await this.attachments.receive(from, kind, p)
      return
    } else {
      const roomEvent = kind.startsWith('peer.room.') || kind === 'peer.space.view'
      if (!roomEvent && !paired) throw new Error('IM_PEER_DENIED')
      if (kind === 'peer.room.action' && !this.config.capabilities.host)
        throw new Error('IM_HOST_DISABLED')
      const accepted = await this.rooms.receive(envelope)
      if (accepted) for (const listener of this.envelopeListeners) await listener(envelope)
      return
    }
    for (const listener of this.envelopeListeners) await listener(envelope)
  }
  async receive(rawBody: Uint8Array, headers: Headers): Promise<ReceiveFrameResult> {
    const nodeId = headers.get('x-im-node-id') ?? '',
      timestamp = headers.get('x-im-timestamp') ?? '',
      signature = headers.get('x-im-signature') ?? ''
    const peer = await this.peers.get(nodeId)
    if (
      !peer?.enabled ||
      !peer.paired ||
      !(await verifyHopRequestSignature(rawBody, nodeId, timestamp, signature, peer, {
        nowMs: this.options.now?.() ?? Date.now(),
      }))
    )
      throw Object.assign(new Error('unauthenticated IM transport'), { status: 401 })
    let frame: PeerRelayFrame
    try {
      frame = validatePeerRelayFrame(JSON.parse(new TextDecoder().decode(rawBody)))
    } catch {
      throw Object.assign(new Error('invalid IM frame'), { status: 400 })
    }
    if (
      frame.route_trace.at(-1) !== nodeId ||
      frame.route_trace[0] !== frame.origin_node_id ||
      (frame.origin_node_id !== nodeId && (!peer.capabilities.relay || !peer.allow_relay))
    )
      throw Object.assign(new Error('untrusted relay route'), { status: 403 })
    if (frame.target_node_ids.some((id) => id !== this.publicIdentity.node_id) && !peer.allow_relay)
      throw Object.assign(new Error('relay denied for peer'), { status: 403 })
    const result = await this.node.receiveFrame(frame)
    if (result.status !== 'ignored' && result.status !== 'rejected')
      await this.peers.verified(nodeId)
    return result
  }
  onEnvelope(listener: HumanImEnvelopeListener): () => void {
    this.envelopeListeners.add(listener)
    return () => this.envelopeListeners.delete(listener)
  }
  onEvent(listener: HumanImEventListener): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }
  private async publish(event: NodeEvent): Promise<void> {
    // Never propagate transport frames, encrypted recipients or diagnostic request bodies to UI observers.
    if (!event.type.startsWith('room.')) return
    for (const listener of this.eventListeners) {
      try {
        await listener(event)
      } catch {
        /* local observer */
      }
    }
  }
  async probePeer(nodeId: string): Promise<{ reachable: boolean }> {
    try {
      await this.sendTransient([nodeId], 'peer.room.ping', {})
      return { reachable: true }
    } catch {
      return { reachable: false }
    }
  }
  async health() {
    return { outbox: await this.node.getOutbox() }
  }
  flush() {
    return this.node.flushOutbox()
  }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    await this.maintenance
    this.attachments.close()
    this.envelopeListeners.clear()
    this.eventListeners.clear()
    this.storage.close()
  }
}

/** Each human identity owns an isolated database and attachment directory. */
export async function createHumanImRuntime(
  options: HumanImRuntimeOptions,
): Promise<HumanImRuntime> {
  const source = options.identity
  const identity = structuredClone(
    await validatePrivateIdentity('getIdentity' in source ? await source.getIdentity() : source),
  )
  const dataDir = path.join(options.dataDir, 'im', identity.node_id)
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const storage = new SqliteStorage(path.join(dataDir, 'human-im.sqlite'), { now: options.now })
  try {
    const settings =
      (await storage.get<HumanImSettings>(SETTINGS_KEY)) ?? structuredClone(DEFAULT_SETTINGS)
    const runtime = new Runtime(identity, { ...options, dataDir }, storage, settings)
    await runtime.start()
    return runtime
  } catch (error) {
    storage.close()
    throw error
  }
}
/** Naming alias for callers that use the `open` convention. */
export const openHumanImRuntime = createHumanImRuntime
