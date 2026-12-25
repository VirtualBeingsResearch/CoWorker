import type { JsonKeyValueStore } from '@virtualbeings/im-proto/storage'
import {
  decodePairingBundle,
  extractImA2aPeerExtension,
  IM_ROOM_DM_EXTENSION_URI,
  validateImNodeIdentityPublic,
  type A2aAgentCard,
  type ImNodeIdentityPublic,
} from '@virtualbeings/im-proto/wire'

export type PeerPairingState = 'paired' | 'pending_outbound'

export interface ImPeer extends ImNodeIdentityPublic {
  name: string
  display_name: string
  enabled: boolean
  allow_relay: boolean
  paired: boolean
  pairing_state?: PeerPairingState
  pending_token_id?: string
  pending_expires_at?: string
  online: boolean
  reverse_connected?: boolean
  endpoint?: string
  relay_url?: string
  relay_token_configured?: boolean
  last_verified_at?: string
  via_node_id?: string
  room_dm?: true
  updated_at: string
}

interface StoredPeer extends ImPeer {
  relay_token?: string
  explicit_pairing?: true
  endpoint_from_card?: true
}

type PeerPatch = Partial<
  Pick<ImPeer, 'enabled' | 'allow_relay' | 'endpoint' | 'relay_url' | 'via_node_id'>
> & { relay_token?: string | null }

const PREFIX = 'im:peer:'

export class PeerRegistry {
  private readonly cache = new Map<string, StoredPeer>()
  // Serialize access so a refresh cannot overwrite a concurrent settings update.
  private pending = Promise.resolve()

  constructor(
    private readonly storage: JsonKeyValueStore,
    private readonly localNodeId: string,
    private readonly localRelay: () => boolean,
    private readonly hooks: {
      isReverseConnected?: (nodeId: string) => boolean
      onPeerRevoked?: (nodeId: string) => void
    } = {},
  ) {}

  private withStore<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation)
    this.pending = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private publicView(peer: StoredPeer): ImPeer {
    const { relay_token, explicit_pairing: _grant, endpoint_from_card: _source, ...view } = peer
    const reverseConnected = this.hooks.isReverseConnected?.(peer.node_id) === true
    return structuredClone({
      ...view,
      ...(reverseConnected ? { reverse_connected: true } : {}),
      online:
        reverseConnected ||
        (!!peer.last_verified_at && Date.now() - Date.parse(peer.last_verified_at) <= 120_000),
      relay_token_configured: !!relay_token,
    })
  }

  private async stored(nodeId: string): Promise<StoredPeer | undefined> {
    const cached = this.cache.get(nodeId)
    if (cached) return cached
    const item = await this.storage.get<StoredPeer>(PREFIX + nodeId)
    if (item) this.cache.set(nodeId, item)
    return item
  }

  private async save(item: StoredPeer): Promise<void> {
    await this.storage.set(PREFIX + item.node_id, item)
    this.cache.set(item.node_id, item)
  }

  list(): Promise<ImPeer[]> {
    return this.withStore(async () => {
      const items = (await this.storage.entries<StoredPeer>(PREFIX)).map((entry) => entry.value)
      for (const item of items) this.cache.set(item.node_id, item)
      return items.map((item) => this.publicView(item))
    })
  }

  get(nodeId: string): Promise<ImPeer | undefined> {
    return this.withStore(async () => {
      const item = await this.stored(nodeId)
      return item ? this.publicView(item) : undefined
    })
  }

  /** Legacy records require an explicit import because via_node_id is editable. */
  getExplicit(nodeId: string): Promise<ImPeer | undefined> {
    return this.withStore(async () => {
      const item = await this.stored(nodeId)
      return item?.explicit_pairing === true && item.enabled === true && item.paired === true
        ? this.publicView(item)
        : undefined
    })
  }

  async getRoomDmPeer(nodeId: string): Promise<(ImPeer & { room_dm: true }) | undefined> {
    const peer = await this.getExplicit(nodeId)
    return peer?.room_dm === true ? { ...peer, room_dm: true } : undefined
  }

  outboundConfig(nodeId: string): Promise<{ peer: ImPeer; relayToken?: string } | undefined> {
    return this.withStore(async () => {
      const peer = await this.stored(nodeId)
      return peer
        ? {
            peer: this.publicView(peer),
            ...(peer.relay_token ? { relayToken: peer.relay_token } : {}),
          }
        : undefined
    })
  }

  async addCode(code: string): Promise<ImPeer> {
    const { card, peerExtension } = await decodePairingBundle(code)
    if (!peerExtension) throw new TypeError('pairing bundle does not contain a valid IM identity')
    return this.addFromCard(card)
  }

  async addFromCard(
    card: A2aAgentCard,
    options: {
      pairing_state?: PeerPairingState
      pending_token_id?: string
      pending_expires_at?: string
      overrideEndpoint?: string | null
    } = {},
  ): Promise<ImPeer> {
    const peerExtension = await extractImA2aPeerExtension(card)
    if (!peerExtension) throw new TypeError('card does not contain a valid IM identity')
    const extensions = card.capabilities?.extensions
    const supportsDm =
      Array.isArray(extensions) &&
      extensions.some((entry) => entry?.uri === IM_ROOM_DM_EXTENSION_URI)
    const cardEndpoint =
      options.overrideEndpoint === null
        ? undefined
        : options.overrideEndpoint !== undefined
          ? options.overrideEndpoint.trim() || undefined
          : typeof card.url === 'string'
            ? card.url.trim() || undefined
            : undefined
    const outboundOnlyCard = peerExtension.reachability === 'outbound_only' && !cardEndpoint
    return this.addPeer(peerExtension, card.name, {
      endpoint: cardEndpoint,
      fromCard: options.overrideEndpoint === undefined ? true : undefined,
      suppressCardEndpoint: options.overrideEndpoint === null || outboundOnlyCard,
      ...(supportsDm ? { room_dm: true } : {}),
      ...(options.pairing_state ? { pairing_state: options.pairing_state } : {}),
      ...(options.pending_token_id ? { pending_token_id: options.pending_token_id } : {}),
      ...(options.pending_expires_at ? { pending_expires_at: options.pending_expires_at } : {}),
    })
  }

  add(
    identity: ImNodeIdentityPublic,
    name = '',
    endpoint?: string,
    options?: string | { room_dm?: true },
  ): Promise<ImPeer> {
    if (typeof options === 'string') return this.addPeer(identity, name, { endpoint, via: options })
    return this.addPeer(identity, name, { endpoint, room_dm: options?.room_dm })
  }

  private async addPeer(
    identity: ImNodeIdentityPublic,
    name: string,
    options: {
      endpoint?: string
      fromCard?: true
      suppressCardEndpoint?: boolean
      via?: string
      room_dm?: true
      pairing_state?: PeerPairingState
      pending_token_id?: string
      pending_expires_at?: string
    },
  ): Promise<ImPeer> {
    const publicIdentity = await validateImNodeIdentityPublic(identity)
    if (publicIdentity.node_id === this.localNodeId)
      throw new TypeError('cannot pair local identity')
    return this.withStore(async () => {
      const old = await this.stored(publicIdentity.node_id)
      if (old && options.via) return this.publicView(old)
      if (
        old &&
        (old.public_key !== publicIdentity.public_key ||
          old.enc_key_epoch > publicIdentity.enc_key_epoch ||
          (old.enc_key_epoch === publicIdentity.enc_key_epoch &&
            old.enc_public_key !== publicIdentity.enc_public_key))
      )
        throw new TypeError('incompatible peer identity')

      const label = name.trim() || old?.name || publicIdentity.node_id
      const retainEndpoint =
        !!old?.endpoint &&
        (options.suppressCardEndpoint
          ? old.endpoint_from_card !== true
          : options.fromCard
            ? old.endpoint_from_card !== true
            : !options.endpoint)
      const endpoint = retainEndpoint ? old.endpoint : options.endpoint
      const fromCard = retainEndpoint ? old.endpoint_from_card : options.fromCard
      const via = options.via ?? (old?.explicit_pairing === true ? old.via_node_id : undefined)
      const hadCapability = old?.explicit_pairing === true && old.room_dm === true
      const roomDm = options.room_dm === true || (!options.fromCard && hadCapability)
      const wasPaired =
        old !== undefined && old.paired === true && old.pairing_state !== 'pending_outbound'
      const pairingState: PeerPairingState | undefined = options.via
        ? undefined
        : options.pairing_state === 'pending_outbound' && !wasPaired
          ? 'pending_outbound'
          : 'paired'
      const pendingTokenId =
        pairingState === 'pending_outbound'
          ? (options.pending_token_id ?? old?.pending_token_id)
          : undefined
      const pendingExpiresAt =
        pairingState === 'pending_outbound'
          ? (options.pending_expires_at ?? old?.pending_expires_at)
          : undefined
      const item: StoredPeer = {
        ...publicIdentity,
        ...(options.suppressCardEndpoint ? { endpoints: [] } : {}),
        display_name: label,
        name: label,
        enabled: old?.enabled ?? true,
        allow_relay: old?.allow_relay ?? !options.via,
        paired: !options.via && pairingState !== 'pending_outbound',
        ...(pairingState ? { pairing_state: pairingState } : {}),
        ...(pendingTokenId ? { pending_token_id: pendingTokenId } : {}),
        ...(pendingExpiresAt ? { pending_expires_at: pendingExpiresAt } : {}),
        online: false,
        ...(endpoint ? { endpoint, ...(fromCard ? { endpoint_from_card: true } : {}) } : {}),
        ...(old?.relay_url ? { relay_url: old.relay_url } : {}),
        ...(old?.relay_token ? { relay_token: old.relay_token } : {}),
        ...(old?.last_verified_at ? { last_verified_at: old.last_verified_at } : {}),
        ...(via ? { via_node_id: via } : {}),
        ...(options.via ? {} : { explicit_pairing: true, ...(roomDm ? { room_dm: true } : {}) }),
        updated_at: new Date().toISOString(),
      }
      await this.save(item)
      return this.publicView(item)
    })
  }

  update(nodeId: string, patch: PeerPatch): Promise<ImPeer> {
    return this.withStore(async () => {
      const current = await this.stored(nodeId)
      if (!current) throw new Error('IM_PEER_UNKNOWN')
      const next: StoredPeer = { ...current, updated_at: new Date().toISOString() }
      const { enabled, allow_relay, relay_token } = patch
      if (enabled !== undefined) next.enabled = enabled
      if (allow_relay !== undefined) next.allow_relay = allow_relay
      for (const key of ['endpoint', 'relay_url', 'via_node_id'] as const) {
        if (key in patch) next[key] = patch[key]
      }
      if ('endpoint' in patch) delete next.endpoint_from_card
      if (relay_token === null) delete next.relay_token
      else if (typeof relay_token === 'string' && relay_token.trim()) next.relay_token = relay_token
      await this.save(next)
      if (patch.enabled === false) this.hooks.onPeerRevoked?.(nodeId)
      return this.publicView(next)
    })
  }

  markVerified(nodeId: string): Promise<void> {
    return this.withStore(async () => {
      const current = await this.stored(nodeId)
      if (current) {
        const now = new Date().toISOString()
        const next: StoredPeer = {
          ...current,
          online: true,
          last_verified_at: now,
          updated_at: now,
        }
        if (next.pairing_state === 'pending_outbound') {
          next.pairing_state = 'paired'
          next.paired = true
          delete next.pending_token_id
          delete next.pending_expires_at
        }
        await this.save(next)
      }
    })
  }

  markPaired(nodeId: string): Promise<ImPeer | undefined> {
    return this.withStore(async () => {
      const current = await this.stored(nodeId)
      if (!current) return undefined
      const now = new Date().toISOString()
      const next: StoredPeer = {
        ...current,
        paired: true,
        pairing_state: 'paired',
        online: true,
        last_verified_at: now,
        updated_at: now,
      }
      delete next.pending_token_id
      delete next.pending_expires_at
      await this.save(next)
      return this.publicView(next)
    })
  }

  remove(nodeId: string): Promise<boolean> {
    return this.withStore(async () => {
      const removed = await this.storage.delete(PREFIX + nodeId)
      this.cache.delete(nodeId)
      if (removed) this.hooks.onPeerRevoked?.(nodeId)
      return removed
    })
  }

  async resolve(nodeId: string): Promise<ImNodeIdentityPublic | undefined> {
    const peer = await this.get(nodeId)
    return peer?.enabled ? peer : undefined
  }

  canRelay(nodeId: string): boolean {
    const peer = this.cache.get(nodeId)
    return this.localRelay() && !!peer?.enabled && peer.allow_relay
  }

  async relayAllowed(nodeId: string): Promise<boolean> {
    const p = await this.get(nodeId)
    return !!p?.enabled && p.allow_relay
  }
}
