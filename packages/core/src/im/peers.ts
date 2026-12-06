import type { JsonKeyValueStore } from '@virtualbeings/im-proto/storage'
import {
  decodePairingBundle,
  extractImA2aPeerExtension,
  validateImNodeIdentityPublic,
  type ImNodeIdentityPublic,
} from '@virtualbeings/im-proto/wire'
export interface ImPeer extends ImNodeIdentityPublic {
  name: string
  display_name: string
  enabled: boolean
  allow_relay: boolean
  paired: boolean
  online: boolean
  endpoint?: string
  relay_url?: string
  relay_token_configured?: boolean
  last_verified_at?: string
  via_node_id?: string
  updated_at: string
}
interface StoredPeer extends ImPeer {
  relay_token?: string
}
const PREFIX = 'im:peer:'
export class PeerRegistry {
  private cache = new Map<string, StoredPeer>()
  constructor(
    private readonly storage: JsonKeyValueStore,
    private readonly localNodeId: string,
    private readonly localRelay: () => boolean,
  ) {}
  private publicView(peer: StoredPeer): ImPeer {
    const { relay_token: _secret, ...view } = peer
    return {
      ...view,
      online: !!peer.last_verified_at && Date.now() - Date.parse(peer.last_verified_at) <= 120_000,
      relay_token_configured: !!_secret,
    }
  }
  async list(): Promise<ImPeer[]> {
    const items = (await this.storage.entries<StoredPeer>(PREFIX)).map((e) => e.value)
    for (const item of items) this.cache.set(item.node_id, item)
    return items.map((p) => this.publicView(p))
  }
  async get(nodeId: string): Promise<ImPeer | undefined> {
    const cached = this.cache.get(nodeId)
    if (cached) return this.publicView(cached)
    const item = await this.storage.get<StoredPeer>(PREFIX + nodeId)
    if (item) this.cache.set(nodeId, item)
    return item ? this.publicView(item) : undefined
  }
  async outboundConfig(nodeId: string): Promise<{ peer: ImPeer; relayToken?: string } | undefined> {
    let p = this.cache.get(nodeId)
    if (!p) {
      p = await this.storage.get<StoredPeer>(PREFIX + nodeId)
      if (p) this.cache.set(nodeId, p)
    }
    return p
      ? { peer: this.publicView(p), ...(p.relay_token ? { relayToken: p.relay_token } : {}) }
      : undefined
  }
  async addCode(code: string): Promise<ImPeer> {
    const decoded = await decodePairingBundle(code)
    const identity = decoded.peerExtension ?? (await extractImA2aPeerExtension(decoded.card))
    if (!identity) throw new TypeError('pairing bundle does not contain a valid IM identity')
    return this.add(identity, decoded.card.name, decoded.card.url)
  }
  async add(
    identity: ImNodeIdentityPublic,
    name = '',
    endpoint?: string,
    via_node_id?: string,
  ): Promise<ImPeer> {
    const publicIdentity = await validateImNodeIdentityPublic(identity)
    if (publicIdentity.node_id === this.localNodeId)
      throw new TypeError('cannot pair local identity')
    const oldConfig = await this.outboundConfig(publicIdentity.node_id),
      old = oldConfig?.peer
    const item: StoredPeer = {
      ...publicIdentity,
      display_name: name.trim() || publicIdentity.node_id,
      name: name.trim() || publicIdentity.node_id,
      enabled: true,
      allow_relay: true,
      paired: true,
      online: false,
      ...(endpoint ? { endpoint } : {}),
      ...(old?.relay_url ? { relay_url: old.relay_url } : {}),
      ...(oldConfig?.relayToken ? { relay_token: oldConfig.relayToken } : {}),
      ...(via_node_id ? { via_node_id } : {}),
      updated_at: new Date().toISOString(),
    }
    await this.storage.set(PREFIX + item.node_id, item)
    this.cache.set(item.node_id, item)
    return this.publicView(item)
  }
  async update(
    nodeId: string,
    patch: Partial<
      Pick<ImPeer, 'enabled' | 'allow_relay' | 'endpoint' | 'relay_url' | 'via_node_id'>
    > & { relay_token?: string | null },
  ): Promise<ImPeer> {
    let current = this.cache.get(nodeId)
    if (!current) {
      current = await this.storage.get<StoredPeer>(PREFIX + nodeId)
      if (current) this.cache.set(nodeId, current)
    }
    if (!current) throw new Error('IM_PEER_UNKNOWN')
    const { relay_token, ...publicPatch } = patch
    const next: StoredPeer = { ...current, ...publicPatch, updated_at: new Date().toISOString() }
    if (relay_token === null) delete next.relay_token
    else if (typeof relay_token === 'string' && relay_token.trim()) next.relay_token = relay_token
    await this.storage.set(PREFIX + nodeId, next)
    this.cache.set(nodeId, next)
    return this.publicView(next)
  }
  async markVerified(nodeId: string): Promise<void> {
    const current = this.cache.get(nodeId) ?? (await this.storage.get<StoredPeer>(PREFIX + nodeId))
    if (!current) return
    const updated = {
      ...current,
      online: true,
      last_verified_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    this.cache.set(nodeId, updated)
    await this.storage.set(PREFIX + nodeId, updated)
  }
  async remove(nodeId: string): Promise<boolean> {
    this.cache.delete(nodeId)
    return this.storage.delete(PREFIX + nodeId)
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
