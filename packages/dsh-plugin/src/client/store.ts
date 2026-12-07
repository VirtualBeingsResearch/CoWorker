import type {
  ActiveView,
  ClientContext,
  CoworkerCredentials,
  CoworkerUiState,
  CoworkerView,
  DshConversationSummary,
  DshModelProvider,
  DshModelsCatalog,
  HumanImNodeView,
  HumanImPeerView,
  HumanRoomView,
  ImCall,
  SystemInboxItem,
} from './types.js'
import { roomAddress } from './imViews.js'
import { projectInbox, roomUnread } from './navigation.js'
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}
function asDshModels(raw: unknown): DshModelsCatalog {
  const item = record(raw)
  const providers: DshModelProvider[] = array(item['providers'])
    .map((entry) => record(entry))
    .map((provider) => {
      const id = text(provider['id'] ?? provider['name']).trim()
      if (!id) return null
      return {
        id,
        name: text(provider['name'], id),
        models: array(provider['models'])
          .map((model) => record(model))
          .map((model) => {
            const modelId = text(model['id']).trim()
            return modelId ? { id: modelId, name: text(model['name'], modelId) } : null
          })
          .filter((model): model is { id: string; name: string } => model !== null),
      }
    })
    .filter((provider): provider is DshModelProvider => provider !== null)
  const rawDefault = record(item['defaultModel'])
  const provider = text(rawDefault['provider']).trim()
  const model = text(rawDefault['model']).trim()
  return {
    defaultModel: provider && model ? { provider, model } : null,
    providers,
  }
}

function asCoworker(raw: unknown): CoworkerView | null {
  const item = record(raw)
  const id = text(item['id'])
  if (!id) return null
  const statusRaw = text(item['status'], 'offline')
  const status: CoworkerView['status'] =
    statusRaw === 'online' || statusRaw === 'connecting' || statusRaw === 'error'
      ? statusRaw
      : 'offline'
  const modeRaw = text(item['mode'], 'direct')
  return {
    id,
    displayName: text(item['displayName'], id),
    mode: modeRaw === 'relay' || modeRaw === 'local' ? modeRaw : 'direct',
    baseUrl: text(item['baseUrl']),
    enabled: item['enabled'] !== false,
    online: item['online'] === true,
    status,
    participantId: text(item['participantId']) || null,
    latencyMs: typeof item['latencyMs'] === 'number' ? item['latencyMs'] : null,
    detail: text(item['detail']) || null,
    permissionsMode:
      text(item['permissionsMode']) === 'deny' || text(item['permissionsMode']) === 'delegate'
        ? (text(item['permissionsMode']) as CoworkerView['permissionsMode'])
        : 'user',
    approvalsReviewer:
      text(item['approvalsReviewer']) === 'coworker' || text(item['approvalsReviewer']) === 'none'
        ? (text(item['approvalsReviewer']) as CoworkerView['approvalsReviewer'])
        : 'user',
    actorId: text(item['actorId'], 'standard'),
    nodeId: text(item['nodeId'] ?? item['node_id']) || null,
    tokenConfigured: item['tokenConfigured'] === true,
    adminTokenConfigured: item['adminTokenConfigured'] === true,
    local:
      item['local'] && typeof item['local'] === 'object'
        ? (item['local'] as CoworkerView['local'])
        : null,
  }
}

function asUserProfile(raw: unknown): {
  name: string
  prompted: boolean
  checklistDismissed?: boolean
} {
  const profile = record(raw)
  const checklistDismissed =
    profile['checklistDismissed'] === true || profile['checklist_dismissed'] === true
  return {
    name: text(profile['name']).trim(),
    prompted: profile['prompted'] === true,
    ...(checklistDismissed ? { checklistDismissed: true } : {}),
  }
}

export class CoworkerStore {
  private state: CoworkerUiState = {
    ready: false,
    loading: false,
    error: null,
    config: null,
    coworkers: [],
    details: {},
    capabilities: { presets: [], subagents: [] },
    dshModels: { defaultModel: null, providers: [] },
    activeCoworkerId: null,
    view: 'chat',
    totalUnread: 0,
    onlineCount: 0,
    settingsSaved: false,
    userProfile: { name: '', prompted: false },
    imNode: null,
    imPeers: [],
    imRooms: [],
    inbox: [],
    inboxUnread: 0,
    activeImRoom: null,
    activeSpace: null,
    shellRail: 'home',
    activePeer: null,
    activePeerRoomId: null,
    dms: {},
  }
  private readonly listeners = new Set<() => void>()
  private hostRouteGone = false
  private disposed = false
  constructor(private readonly ctx: ClientContext) {}
  get hostUnavailable(): boolean {
    return this.hostRouteGone
  }
  getSnapshot = (): CoworkerUiState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(patch: Partial<CoworkerUiState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  private async call<T>(endpoint: string, payload: unknown = {}): Promise<T> {
    const result = await this.ctx.connection.rpc.call('/coworker', endpoint, payload)
    if (!result.ok) throw new Error(result.error.message)
    return result.value as T
  }

  async loadBaseline(): Promise<boolean> {
    if (this.disposed) return false
    this.set({ loading: true, error: null })
    try {
      const value = record(await this.call('workbench.baseline'))
      const config = record(value['config'])
      const coworkers = array(value['coworkers'])
        .map(asCoworker)
        .filter((v): v is CoworkerView => !!v)
      const caps = record(value['capabilities'])
      const active = coworkers.find((c) => c.id === this.state.activeCoworkerId) ?? coworkers[0]
      this.set({
        config,
        coworkers,
        activeCoworkerId: active?.id ?? null,
        details: Object.fromEntries(
          coworkers.map((c) => [c.id, this.state.details[c.id] ?? { attention: null }]),
        ),
        onlineCount: coworkers.filter((c) => c.online).length,
        userProfile: asUserProfile(config['userProfile']),
        capabilities: {
          presets: array(caps['presets']).map(record),
          subagents: array(caps['subagents']).map(String),
        },
        dshModels: asDshModels(value['models']),
      })
      await this.refreshHumanIm()
      this.set({ ready: true, loading: false })
      this.hostRouteGone = false
      return true
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      this.hostRouteGone = /HTTP\s+404/i.test(error)
      this.set({ error, loading: false })
      return false
    }
  }
  selectCoworker(id: string): void {
    this.set({ activeCoworkerId: id })
  }
  setView(view: ActiveView): void {
    this.set({ view })
  }
  async setUserProfileName(
    name: string,
    prompted = true,
    checklistDismissed?: boolean,
  ): Promise<void> {
    const previous = this.state.userProfile
    const previousConfig = this.state.config
    const nextName = name.trim()
    const nextDismissed =
      checklistDismissed === undefined ? previous.checklistDismissed === true : checklistDismissed
    const optimistic = {
      name: nextName,
      prompted,
      ...(nextDismissed ? { checklistDismissed: true } : {}),
    }
    this.set({
      userProfile: optimistic,
      config: { ...record(this.state.config), userProfile: optimistic },
    })
    try {
      const result = await this.call<Record<string, unknown>>('workbench.profile.setUserName', {
        name: nextName,
        prompted,
        ...(checklistDismissed !== undefined ? { checklistDismissed } : {}),
      })
      const userProfile = asUserProfile(result['userProfile'] ?? optimistic)
      this.set({
        userProfile,
        config: { ...record(this.state.config), userProfile },
      })
    } catch (error) {
      this.set({ userProfile: previous, config: previousConfig })
      throw this.failure(error)
    }
  }

  /** Skip or restore the getting-started checklist without touching the user's name. */
  async setChecklistDismissed(dismissed: boolean): Promise<void> {
    await this.setUserProfileName(
      this.state.userProfile.name,
      this.state.userProfile.prompted,
      dismissed,
    )
  }

  /** Re-open the first-run walkthrough and restore the getting-started checklist. */
  async restartGuide(): Promise<void> {
    await this.setUserProfileName(this.state.userProfile.name, false, false)
    this.set({ view: 'chat' })
  }

  async refreshDshModels(): Promise<DshModelsCatalog> {
    try {
      const result = await this.call<Record<string, unknown>>('workbench.models.list')
      const dshModels = asDshModels(result)
      this.set({ dshModels })
      return dshModels
    } catch (error) {
      throw this.failure(error)
    }
  }

  async refreshAttention(): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    try {
      const snapshot = await this.call<Record<string, unknown>>('workbench.attention.snapshot', {
        coworkerId,
      })
      const detail = this.state.details[coworkerId]
      if (!detail) return
      this.set({
        details: {
          ...this.state.details,
          [coworkerId]: { ...detail, attention: snapshot },
        },
      })
    } catch (error) {
      this.set({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  async setAttentionLock(input: {
    ownerId: string
    channelKey: string
    mode?: string
    reason?: string
  }): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    await this.call('workbench.attention.setLock', { coworkerId, ...input })
    await this.refreshAttention()
  }

  async setAttentionPolicy(ownerId: string, patch: Record<string, unknown>): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    await this.call('workbench.attention.setPolicy', { coworkerId, ownerId, patch })
    await this.refreshAttention()
  }

  async rollbackAttention(ownerId: string, version: number): Promise<void> {
    const coworkerId = this.state.activeCoworkerId
    if (!coworkerId) return
    await this.call('workbench.attention.rollback', { coworkerId, ownerId, version })
    await this.refreshAttention()
  }

  private failure(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error)
    this.set({ error: message })
    return error instanceof Error ? error : new Error(message)
  }

  private assertConnected(status: Record<string, unknown>): void {
    if (text(status['status']) !== 'error') return
    throw new Error(text(status['detail'], 'the connection failed'))
  }

  async connectCoworker(id: string): Promise<void> {
    try {
      const status = await this.call<Record<string, unknown>>('workbench.coworkers.connect', {
        coworkerId: id,
      })
      await this.loadBaseline()
      this.assertConnected(status)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async disconnectCoworker(id: string): Promise<void> {
    try {
      await this.call('workbench.coworkers.disconnect', { coworkerId: id })
      await this.loadBaseline()
    } catch (error) {
      throw this.failure(error)
    }
  }

  async startLocal(id: string): Promise<void> {
    try {
      const status = await this.call<Record<string, unknown>>('workbench.local.start', {
        coworkerId: id,
      })
      await this.loadBaseline()
      this.assertConnected(status)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async stopLocal(id: string): Promise<void> {
    try {
      await this.call('workbench.local.stop', { coworkerId: id })
      await this.loadBaseline()
    } catch (error) {
      throw this.failure(error)
    }
  }

  async diagnoseCoworker(id: string): Promise<Record<string, unknown>> {
    try {
      return await this.call<Record<string, unknown>>('workbench.coworkers.diagnose', {
        coworkerId: id,
      })
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** Loopback admin URL and generated tokens of a running local teammate. */
  async localAdmin(id: string): Promise<{
    url: string
    adminToken: string
    communicationToken: string | null
  }> {
    try {
      const result = await this.call<Record<string, unknown>>('workbench.local.admin', {
        coworkerId: id,
      })
      return {
        url: text(result['url']),
        adminToken: text(result['adminToken']),
        communicationToken: text(result['communicationToken']) || null,
      }
    } catch (error) {
      throw this.failure(error)
    }
  }

  /**
   * Read both credentials of a teammate on demand. Falls back to the local
   * admin endpoint for older Hosts that predate `coworkers.credentials`.
   */
  async coworkerCredentials(id: string): Promise<CoworkerCredentials> {
    try {
      const result = await this.call<Record<string, unknown>>('workbench.coworkers.credentials', {
        coworkerId: id,
      })
      return {
        url: text(result['url']) || null,
        adminToken: text(result['adminToken']) || null,
        communicationToken: text(result['communicationToken']) || null,
      }
    } catch (error) {
      try {
        const local = await this.localAdmin(id)
        return {
          url: local.url || null,
          adminToken: local.adminToken || null,
          communicationToken: local.communicationToken,
        }
      } catch {
        throw this.failure(error)
      }
    }
  }

  /** Recorded DSH coding sessions available for a fixed proactive target. */
  async listConversations(limit = 50): Promise<DshConversationSummary[]> {
    try {
      const result = await this.call<Record<string, unknown>>('workbench.agents.conversations', {
        limit,
      })
      return array(result['conversations'])
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item) => ({
          conversation_id: text(item['conversation_id']),
          title: text(item['title'], text(item['conversation_id'])),
          mode: text(item['mode'], 'default'),
          updated_at: text(item['updated_at']),
          project_id: text(item['project_id']),
          path: text(item['path']),
          live: item['live'] === true,
        }))
        .filter((item) => item.conversation_id)
    } catch (error) {
      throw this.failure(error)
    }
  }

  async saveSettings(config: Record<string, unknown>): Promise<boolean> {
    try {
      const result = await this.call<Record<string, unknown>>('workbench.settings.save', { config })
      const saved = record(result['config'])
      this.set({
        config: Object.keys(saved).length > 0 ? saved : config,
        settingsSaved: true,
        error: null,
      })
      // Apply the hot-updated host state to the UI before the caller starts a
      // teammate; a later refresh catches any profile-triggered reload.
      await this.loadBaseline()
      setTimeout(() => {
        void this.loadBaseline()
      }, 1_500)
      return true
    } catch (error) {
      this.failure(error)
      return false
    }
  }

  clearSettingsSaved(): void {
    this.set({ settingsSaved: false })
  }

  /** Call the human-owned IM RPC plane; payload keys remain protocol snake_case. */
  readonly imCall: ImCall = async (endpoint, payload = {}) =>
    this.call(endpoint.startsWith('im.') ? endpoint : `im.${endpoint}`, payload)

  private imArray<T>(value: unknown, key: string): T[] {
    if (Array.isArray(value)) return value as T[]
    const object = record(value)
    return Array.isArray(object[key]) ? (object[key] as T[]) : []
  }

  async refreshImNode(): Promise<HumanImNodeView | null> {
    const value = await this.imCall('getNode')
    const node = (record(value)['node'] ?? value) as HumanImNodeView
    this.set({ imNode: node })
    return node
  }

  async refreshImRooms(): Promise<HumanRoomView[]> {
    const value = await this.imCall('listRooms')
    const rooms = this.imArray<HumanRoomView>(value, 'rooms').map((room) => ({
      ...room,
      self_node_id: room.self_node_id ?? this.state.imNode?.node_id,
    }))
    this.set({
      imRooms: rooms,
      totalUnread: rooms.reduce(
        (sum, r) =>
          sum +
          (r.local_prefs?.muted || r.local_prefs?.notify_mode === 'off'
            ? 0
            : roomUnread(r, this.state.imNode?.node_id)),
        0,
      ),
    })
    return rooms
  }

  async refreshInbox(): Promise<SystemInboxItem[]> {
    const value = await this.imCall('listInbox')
    const items = projectInbox(value)
    const inboxUnread = items.filter(
      (item) => item.resolved !== true && (item.actionable === true || item.important === true),
    ).length
    this.set({ inbox: items, inboxUnread })
    return items
  }

  async refreshHumanIm(): Promise<void> {
    await this.refreshImNode()
    await Promise.all([this.refreshImRooms(), this.refreshInbox(), this.refreshImPeers()])
  }

  async refreshImPeers(): Promise<HumanImPeerView[]> {
    const value = await this.imCall('listPeers')
    const peers = this.imArray<HumanImPeerView>(value, 'peers').map((peer) => ({
      ...peer,
      // Auto-paired peers may arrive unnamed; fall back to the teammate label
      // so lists never show a bare `im_…` node id.
      name:
        peer.name ||
        this.state.coworkers.find((coworker) => coworker.nodeId === peer.node_id)?.displayName ||
        peer.node_id,
    }))
    this.set({ imPeers: peers })
    return peers
  }

  async updateHumanImSettings(patch: Record<string, unknown>): Promise<HumanImNodeView | null> {
    await this.imCall('im.updateSettings', patch)
    return this.refreshImNode()
  }

  async exportImPairing(): Promise<string> {
    const raw = await this.imCall('im.exportPairing')
    const value = record(raw)
    return text(raw) || text(value['bundle'] ?? value['pairing_code'] ?? value['code'])
  }

  async exportImIdentity(passphrase: string): Promise<string> {
    const value = record(await this.imCall('exportIdentity', { passphrase }))
    return text(value['bundle'])
  }

  async importImIdentity(bundle: string, passphrase: string): Promise<void> {
    await this.imCall('importIdentity', { bundle, passphrase })
    await this.refreshImNode()
  }

  /** Wipe every local IM datum (rooms, messages, caches), optionally the identity too. */
  async resetLocalData(includeIdentity: boolean): Promise<void> {
    await this.imCall('im.resetLocalData', { include_identity: includeIdentity })
    this.set({
      imRooms: [],
      inbox: [],
      inboxUnread: 0,
      totalUnread: 0,
      dms: {},
      activeImRoom: null,
      activeSpace: null,
      activePeer: null,
      activePeerRoomId: null,
    })
    await this.refreshHumanIm()
  }

  selectImRoom(roomId: string | null): void {
    this.set({ activeImRoom: roomId, shellRail: 'rooms', view: 'chat' })
  }

  selectSpace(spaceId: string | null): void {
    this.set({ activeSpace: spaceId, activeImRoom: spaceId, shellRail: 'rooms', view: 'chat' })
  }

  setShellRail(shellRail: CoworkerUiState['shellRail']): void {
    this.set({ shellRail, activeSpace: null, activeImRoom: null, view: 'chat' })
  }

  async markInboxRead(itemId: string): Promise<void> {
    const item = this.state.inbox.find((i) => i.id === itemId)
    if (item?.kind === 'invite')
      await this.imCall('im.declineInvite', {
        invite_id: String(
          item['ticket'] && typeof item['ticket'] === 'object'
            ? ((item['ticket'] as Record<string, unknown>)['invite_id'] ?? itemId)
            : itemId,
        ),
      })
    else await this.imCall('im.dismissInbox', { item_id: itemId })
    await this.refreshInbox()
  }

  async acceptInbox(itemId: string, localAlias?: string): Promise<void> {
    const item = this.state.inbox.find((i) => i.id === itemId)
    const ticket = record(item?.['ticket'])
    await this.imCall('im.acceptInvite', {
      invite_id: text(ticket['invite_id'], itemId),
      ...(localAlias ? { local_alias: localAlias } : {}),
    })
    await this.refreshInbox()
    await this.refreshImRooms()
  }
  async openRoom(room_id: string, host_node_id: string): Promise<void> {
    const addr = roomAddress({ room_id, host_node_id })
    this.selectImRoom(addr)
    const view = (await this.imCall('im.getRoom', { room_id, host_node_id })) as HumanRoomView
    if (!view || !Array.isArray(view.messages)) return
    this.set({ imRooms: [...this.state.imRooms.filter((r) => roomAddress(r) !== addr), view] })
  }
  /**
   * Open the DM pane for a paired peer, or for a room member when `roomId` is
   * given (the room scope authorizes the E2EE member DM on the host).
   */
  selectPeer(node_id: string, room_id?: string): void {
    this.set({
      activePeer: node_id,
      activePeerRoomId: room_id ?? null,
      shellRail: 'dm',
      activeImRoom: null,
      activeSpace: null,
      view: 'chat',
    })
    void this.refreshDm(node_id).catch((e) => this.failure(e))
  }
  async refreshDm(node_id: string): Promise<void> {
    const room = this.state.activePeerRoomId
    const rows = array(await this.imCall('im.listDm', { node_id, ...(room ? { room } : {}) }))
      .map(record)
      .map((r) => ({
        id: text(r['message_id'] ?? r['id'] ?? r['event_id']),
        text: text(r['content'] ?? r['text']),
        outgoing: r['outgoing'] === true || r['from_node_id'] === this.state.imNode?.node_id,
        time: text(r['created_at'] ?? r['timestamp']),
      }))
    this.set({ dms: { ...this.state.dms, [node_id]: rows } })
  }
  async sendDm(node_id: string, content: string): Promise<void> {
    const room = this.state.activePeerRoomId
    await this.imCall('im.sendDm', {
      node_id,
      content,
      client_msg_id: crypto.randomUUID(),
      ...(room ? { room_id: room } : {}),
    })
    await this.refreshDm(node_id)
  }
  applyEvent(type: string, raw: unknown): void {
    if (type === 'workbench.status') {
      const e = record(raw)
      const coworkers = this.state.coworkers.map((c) =>
        c.id === e['coworkerId']
          ? {
              ...c,
              status: text(e['status']) as CoworkerView['status'],
              online: e['status'] === 'online',
            }
          : c,
      )
      this.set({ coworkers, onlineCount: coworkers.filter((c) => c.online).length })
      return
    }
    if (type !== 'im.event') return
    const source = record(raw)
    const envelope = record(source['data'] ?? source)
    const eventType = text(envelope['type'] ?? source['type'])
    const eventData = {
      from_node_id: text(envelope['from_node_id'] ?? source['from_node_id']),
      type: eventType,
      payload: envelope['payload'] ?? source['payload'] ?? envelope['data'] ?? {},
      event_id: text(envelope['event_id'] ?? source['event_id']),
    }
    if (typeof window !== 'undefined')
      window.dispatchEvent(
        new CustomEvent('coworker:im-event', { detail: { type: 'im.envelope', data: eventData } }),
      )
    if (this.state.activePeer && eventType.includes('dm'))
      void this.refreshDm(this.state.activePeer).catch((e) => this.failure(e))
    if (!eventType.includes('voice')) void this.refreshHumanIm().catch((e) => this.failure(e))
  }
  dispose(): void {
    this.disposed = true
    this.listeners.clear()
  }
}
