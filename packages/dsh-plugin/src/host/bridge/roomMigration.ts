import { randomUUID } from 'node:crypto'

/** One source→target endpoint rewrite used while a room host moves. */
export interface EndpointAddressMapping {
  readonly from: string
  readonly to: string
}

export type MigrationPreflightStatus = 'green' | 'yellow' | 'red'

export type MigrationProgressStage =
  'exporting' | 'importing' | 'attachments' | 'marking' | 'done' | 'failed'

/** One room's aggregated preflight report. */
export interface BatchMigrationPreflightRoom {
  readonly roomId: string
  readonly roomName: string
  readonly status: MigrationPreflightStatus
  readonly counts: {
    readonly reachable: number
    readonly missing_trust: number
    readonly unreachable: number
  }
  readonly targetEndpoints: readonly string[]
  readonly resolvedEndpoints: readonly string[]
  readonly participants: readonly Record<string, unknown>[]
  readonly messageCount: number
  readonly attachmentCount: number
  readonly attachmentBytes: number
}

/** One owned CoWorker pair that may be trusted with a single click. */
export interface OwnedMigrationPair {
  readonly coworkerAId: string
  readonly coworkerBId: string
  readonly labelA: string
  readonly labelB: string
}

/** One third-party peer that must explicitly accept the new host. */
export interface ThirdPartyMigrationPeer {
  readonly peerNodeId: string
  readonly displayName: string
  readonly roomIds: readonly string[]
}

/** Aggregated reachability/trust report for a batch of rooms. */
export interface BatchMigrationPreflightSummary {
  readonly sourceCoworkerId: string
  readonly targetCoworkerId: string
  readonly targetNodeId: string
  readonly targetEndpoints: readonly string[]
  readonly resolvedEndpoints: readonly string[]
  readonly overallStatus: MigrationPreflightStatus
  readonly rooms: readonly BatchMigrationPreflightRoom[]
  readonly totalMessages: number
  readonly totalAttachments: number
  readonly totalAttachmentBytes: number
  readonly ownedPairsToTrust: readonly OwnedMigrationPair[]
  readonly thirdPartyPeersToRequest: readonly ThirdPartyMigrationPeer[]
}

/** One attachment that failed to stream into the new host. */
export interface FailedMigrationAttachment {
  readonly attachmentId: string
  readonly filename: string
  readonly error: string
}

/** Per-room outcome of an executed migration. */
export interface RoomMigrationReceipt {
  readonly roomId: string
  readonly roomName: string
  readonly newRoomId: string
  readonly ok: boolean
  readonly error?: string
  readonly importedMessages: number
  readonly importedCursors: number
  readonly totalAttachments: number
  readonly transferredAttachments: number
  readonly failedAttachments: readonly FailedMigrationAttachment[]
  readonly tombstone?: Record<string, unknown>
}

/** Completed batch result returned to the Client wizard. */
export interface BatchMigrationResult {
  readonly batchId: string
  readonly sourceCoworkerId: string
  readonly targetCoworkerId: string
  readonly targetNodeId: string
  readonly targetEndpoints: readonly string[]
  readonly receipts: readonly RoomMigrationReceipt[]
}

/** Narrow pool surface used by the orchestrator (unit tests mock it). */
export interface MigrationPool {
  list(): ReadonlyArray<{
    readonly id: string
    readonly displayName?: string
    readonly nodeId?: string | null
    readonly online?: boolean
    readonly baseUrl?: string
  }>
  statusOf(id: string): {
    readonly id?: string
    readonly displayName?: string
    readonly nodeId?: string | null
    readonly online?: boolean
    readonly baseUrl?: string
  } | null
  getPeerCard(id: string): Promise<{
    readonly card: unknown
    readonly nodeId?: string | null
    readonly supported?: boolean
  }>
  preflightRoomMigration(
    sourceCoworkerId: string,
    roomId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
  exportRoomSnapshot(coworkerId: string, roomId: string): Promise<Record<string, unknown>>
  importRoomSnapshot(
    coworkerId: string,
    input: {
      snapshot: Record<string, unknown>
      newRoomId?: string
      newHostNodeId?: string
      addressMappings?: ReadonlyArray<{ from: string; to: string }>
      remapMembers?: boolean
    },
  ): Promise<Record<string, unknown>>
  transferRoomAttachment(
    sourceCoworkerId: string,
    sourceRoomId: string,
    targetCoworkerId: string,
    targetRoomId: string,
    meta: {
      attachment_id: string
      filename: string
      media_type: string
      size: number
      sha256?: string
      kind?: string
      message_seq?: number | null
      created_at?: string
    },
  ): Promise<Record<string, unknown>>
  markRoomMigrated(
    sourceCoworkerId: string,
    roomId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
  requestPeerMigrationTrust(
    sourceCoworkerId: string,
    roomId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
  getPairingBundle(id: string): Promise<{
    readonly bundle?: string
    readonly nodeId?: string | null
    readonly card?: unknown
  }>
  listRooms(id: string): Promise<readonly Record<string, unknown>[]>
}

/** Narrow bridge surface used by the orchestrator. */
export interface MigrationBridge {
  refreshPeersCache(coworkerIds?: readonly string[]): Promise<void>
  nodeIdOf(coworkerId: string): string | null
  enabledPeersOf(coworkerId: string): readonly { readonly node_id?: string }[]
  pairCoworkers(coworkerAId: string, coworkerBId: string): Promise<unknown>
}

/** Narrow hub surface used by the orchestrator. */
export interface MigrationHub {
  emitMigrationProgress(data: Record<string, unknown>): void
  emitPeersUpdated(reason: string, coworkerIds?: readonly string[]): void
  rooms?(coworkerId: string): ReadonlyArray<{ readonly id: string; readonly name: string }>
}

export interface RoomMigrationOrchestratorOptions {
  readonly pool: MigrationPool
  readonly bridge: MigrationBridge
  readonly hub: MigrationHub
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
}

export interface PreflightBatchInput {
  readonly sourceCoworkerId: string
  readonly targetCoworkerId: string
  readonly roomIds: readonly string[]
  readonly addressMappings?: readonly EndpointAddressMapping[]
  readonly probeReachability?: boolean
}

export interface ExecuteBatchInput {
  readonly sourceCoworkerId: string
  readonly targetCoworkerId: string
  readonly roomIds: readonly string[]
  readonly addressMappings?: readonly EndpointAddressMapping[]
  readonly newRoomIds?: Readonly<Record<string, string>>
  readonly reason?: string
}

export interface SendThirdPartyTrustInput {
  readonly sourceCoworkerId: string
  readonly targetCoworkerId: string
  readonly roomId: string
  readonly peerNodeIds: readonly string[]
  readonly addressMappings?: readonly EndpointAddressMapping[]
  readonly requesterName?: string
}

interface AttachmentMeta {
  readonly attachment_id: string
  readonly filename: string
  readonly media_type: string
  readonly size: number
  readonly sha256?: string
  readonly kind?: string
  readonly message_seq?: number | null
  readonly created_at?: string
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() || fallback : fallback
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    : []
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizedEndpoint(value: string): string {
  try {
    const url = new URL(value)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return ''
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return ''
  }
}

function mappingList(
  value: readonly EndpointAddressMapping[] | undefined,
): EndpointAddressMapping[] {
  const prepared: EndpointAddressMapping[] = []
  for (const mapping of value ?? []) {
    const from = normalizedEndpoint(mapping.from)
    const to = normalizedEndpoint(mapping.to)
    if (!from || !to || prepared.some((item) => item.from === from && item.to === to)) continue
    prepared.push({ from, to })
  }
  return prepared
}

function applyEndpointMappings(
  endpoints: readonly string[],
  mappings: readonly EndpointAddressMapping[],
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of endpoints) {
    const normalized = normalizedEndpoint(raw)
    if (!normalized) continue
    let mapped = normalized
    for (const mapping of mappings) {
      if (normalized !== mapping.from && !normalized.startsWith(`${mapping.from}/`)) continue
      mapped = `${mapping.to}${normalized.slice(mapping.from.length)}`
      break
    }
    if (seen.has(mapped)) continue
    seen.add(mapped)
    out.push(mapped)
  }
  return out
}

function endpointsFromCard(cardValue: unknown): string[] {
  const card = record(cardValue)
  const out: string[] = []
  const topEndpoints = record(card['endpoints'])
  out.push(...stringList(topEndpoints['direct_urls']))
  if (text(topEndpoints['relay_url'])) out.push(text(topEndpoints['relay_url']))
  const capabilities = record(card['capabilities'])
  const extensions = Array.isArray(capabilities['extensions'])
    ? (capabilities['extensions'] as unknown[])
    : []
  for (const item of extensions) {
    const ext = record(item)
    if (text(ext['uri']) !== 'urn:coworker:a2a:peer:v1') continue
    const params = record(ext['params'])
    const extEndpoints = record(params['endpoints'])
    out.push(...stringList(extEndpoints['direct_urls']))
    if (text(extEndpoints['relay_url'])) out.push(text(extEndpoints['relay_url']))
  }
  if (text(card['url'])) out.push(text(card['url']))
  return unique(out)
}

function statusOfReport(value: unknown): MigrationPreflightStatus {
  return value === 'red' || value === 'yellow' ? value : 'green'
}

function attachmentMetaOf(raw: unknown): AttachmentMeta | null {
  const item = record(raw)
  const attachmentId = text(item['attachment_id'] ?? item['attachmentId'])
  if (!attachmentId) return null
  const size = numberValue(item['size'], -1)
  if (size < 0) return null
  const messageSeqRaw = item['message_seq'] ?? item['messageSeq']
  const messageSeq =
    messageSeqRaw === null
      ? null
      : Number.isFinite(Number(messageSeqRaw))
        ? Number(messageSeqRaw)
        : undefined
  return {
    attachment_id: attachmentId,
    filename: text(item['filename'], attachmentId),
    media_type: text(item['media_type'] ?? item['mediaType'], 'application/octet-stream'),
    size,
    ...(text(item['sha256']) ? { sha256: text(item['sha256']) } : {}),
    ...(text(item['kind']) ? { kind: text(item['kind']) } : {}),
    ...(messageSeq !== undefined ? { message_seq: messageSeq } : {}),
    ...(text(item['created_at'] ?? item['createdAt'])
      ? { created_at: text(item['created_at'] ?? item['createdAt']) }
      : {}),
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Orchestrates host-to-host room migrations.
 *
 * A batch preflights reachability and mutual trust per room, pairs owned
 * CoWorkers on request, and executes rooms one at a time so one failure cannot
 * abort the rest. Third-party peers are never trusted implicitly; they receive
 * a signed consent request and must accept it on their own node.
 */
export class RoomMigrationOrchestrator {
  private readonly options: RoomMigrationOrchestratorOptions

  constructor(options: RoomMigrationOrchestratorOptions) {
    this.options = options
  }

  private get pool(): MigrationPool {
    return this.options.pool
  }

  private get bridge(): MigrationBridge {
    return this.options.bridge
  }

  private get hub(): MigrationHub {
    return this.options.hub
  }

  private coworkerOf(id: string): {
    readonly id: string
    readonly displayName?: string
    readonly nodeId?: string | null
    readonly online?: boolean
  } | null {
    return this.pool.list().find((coworker) => coworker.id === id) ?? null
  }

  private requireOnline(
    id: string,
    role: string,
  ): {
    readonly id: string
    readonly displayName?: string
    readonly nodeId?: string | null
  } {
    const coworker = this.coworkerOf(id)
    if (!coworker) throw new Error(`${role} coworker ${id} is unknown`)
    if (coworker.online !== true) throw new Error(`${role} coworker ${id} is offline`)
    return coworker
  }

  private targetNodeIdOf(targetCoworkerId: string, cardNodeId?: string | null): string {
    return (
      text(this.bridge.nodeIdOf(targetCoworkerId)) ||
      text(cardNodeId) ||
      text(this.pool.statusOf(targetCoworkerId)?.nodeId)
    )
  }

  /** Target endpoints from the private peer card, with the connection URL fallback. */
  private async resolveTargetEndpoints(
    targetCoworkerId: string,
    addressMappings: readonly EndpointAddressMapping[],
  ): Promise<string[]> {
    let raw: string[] = []
    try {
      const card = await this.pool.getPeerCard(targetCoworkerId)
      raw = endpointsFromCard(card.card)
    } catch {
      // The status URL below is still a valid direct endpoint.
    }
    if (raw.length === 0) {
      const baseUrl = text(this.pool.statusOf(targetCoworkerId)?.baseUrl)
      if (baseUrl) raw = [baseUrl]
    }
    return unique(applyEndpointMappings(raw, addressMappings))
  }

  /** Preflight every requested room and aggregate its migration risks. */
  async preflightBatch(input: PreflightBatchInput): Promise<BatchMigrationPreflightSummary> {
    const roomIds = unique(input.roomIds)
    if (!input.sourceCoworkerId || !input.targetCoworkerId) {
      throw new Error('a source and target coworker are required')
    }
    if (input.sourceCoworkerId === input.targetCoworkerId) {
      throw new Error('the source and target coworker must differ')
    }
    if (roomIds.length === 0) throw new Error('at least one room is required')
    this.requireOnline(input.sourceCoworkerId, 'source')
    const target = this.requireOnline(input.targetCoworkerId, 'target')
    await this.bridge.refreshPeersCache()

    const mappings = mappingList(input.addressMappings)
    const card = await this.pool.getPeerCard(input.targetCoworkerId).catch(() => ({
      card: null,
      nodeId: null,
    }))
    const targetNodeId = this.targetNodeIdOf(input.targetCoworkerId, card.nodeId)
    const targetEndpoints = await this.resolveTargetEndpoints(input.targetCoworkerId, mappings)
    const targetPeerNodeIds = unique(
      this.bridge.enabledPeersOf(input.targetCoworkerId).map((peer) => text(peer.node_id)),
    )
    const coworkers = this.pool.list()
    const ownedNodeIds = unique(
      coworkers.map((coworker) => text(coworker.nodeId)).filter((nodeId) => nodeId.length > 0),
    )
    const nodesTrustingTarget = unique(
      coworkers
        .filter((coworker) =>
          this.bridge
            .enabledPeersOf(coworker.id)
            .some((peer) => text(peer.node_id) === targetNodeId),
        )
        .map((coworker) => text(coworker.nodeId))
        .filter((nodeId) => nodeId.length > 0),
    )
    const targetLabel = text(target.displayName, input.targetCoworkerId)

    const rooms: BatchMigrationPreflightRoom[] = []
    const ownedPairs = new Map<string, OwnedMigrationPair>()
    const thirdParty = new Map<string, ThirdPartyMigrationPeer>()
    let overallStatus: MigrationPreflightStatus = 'green'
    let totalMessages = 0
    let totalAttachments = 0
    let totalAttachmentBytes = 0

    for (const roomId of roomIds) {
      const report = await this.pool.preflightRoomMigration(input.sourceCoworkerId, roomId, {
        target_host_node_id: targetNodeId,
        target_endpoints: targetEndpoints,
        target_peer_node_ids: targetPeerNodeIds,
        owned_node_ids: ownedNodeIds,
        nodes_trusting_target: nodesTrustingTarget,
        address_mappings: mappings,
        probe_reachability: input.probeReachability !== false,
      })
      const status = statusOfReport(report['status'])
      if (status === 'red') overallStatus = 'red'
      else if (status === 'yellow' && overallStatus !== 'red') overallStatus = 'yellow'
      const countsRaw = record(report['counts'])
      const participants = (
        Array.isArray(report['participants'])
          ? report['participants']
          : Array.isArray(report['members'])
            ? report['members']
            : []
      ).filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      )
      const messageCount = numberValue(report['message_count'])
      const attachmentCount = numberValue(report['attachment_count'])
      const attachmentBytes = numberValue(report['attachment_bytes'])
      totalMessages += messageCount
      totalAttachments += attachmentCount
      totalAttachmentBytes += attachmentBytes
      rooms.push({
        roomId: text(report['room_id'], roomId),
        roomName:
          text(
            this.hub.rooms?.(input.sourceCoworkerId)?.find((room) => room.id === roomId)?.name,
          ) || roomId,
        status,
        counts: {
          reachable: numberValue(countsRaw['reachable']),
          missing_trust: numberValue(countsRaw['missing_trust']),
          unreachable: numberValue(countsRaw['unreachable']),
        },
        targetEndpoints: stringList(report['target_endpoints']).length
          ? stringList(report['target_endpoints'])
          : targetEndpoints,
        resolvedEndpoints: stringList(report['resolved_endpoints']).length
          ? stringList(report['resolved_endpoints'])
          : targetEndpoints,
        participants,
        messageCount,
        attachmentCount,
        attachmentBytes,
      })

      for (const participant of participants) {
        const memberNodeId = text(participant['node_id'])
        const suggestedAction = text(participant['suggested_action'])
        if (suggestedAction === 'pair_owned_coworkers' && memberNodeId) {
          const owner = coworkers.find((coworker) => text(coworker.nodeId) === memberNodeId)
          if (!owner || owner.id === input.targetCoworkerId) continue
          const key = `${owner.id}::${input.targetCoworkerId}`
          if (ownedPairs.has(key)) continue
          ownedPairs.set(key, {
            coworkerAId: owner.id,
            coworkerBId: input.targetCoworkerId,
            labelA: text(owner.displayName, owner.id),
            labelB: targetLabel,
          })
        }
        if (suggestedAction === 'send_migration_confirm' && memberNodeId) {
          const existing = thirdParty.get(memberNodeId)
          const displayName =
            text(participant['display_name'] ?? participant['member_name']) || memberNodeId
          if (existing) {
            if (!existing.roomIds.includes(roomId)) {
              thirdParty.set(memberNodeId, {
                ...existing,
                roomIds: [...existing.roomIds, roomId],
              })
            }
          } else {
            thirdParty.set(memberNodeId, {
              peerNodeId: memberNodeId,
              displayName,
              roomIds: [roomId],
            })
          }
        }
      }
    }

    return {
      sourceCoworkerId: input.sourceCoworkerId,
      targetCoworkerId: input.targetCoworkerId,
      targetNodeId,
      targetEndpoints,
      resolvedEndpoints: unique(rooms.flatMap((room) => [...room.resolvedEndpoints])),
      overallStatus,
      rooms,
      totalMessages,
      totalAttachments,
      totalAttachmentBytes,
      ownedPairsToTrust: [...ownedPairs.values()],
      thirdPartyPeersToRequest: [...thirdParty.values()],
    }
  }

  /** Pair every owned CoWorker that is missing mutual trust with the target. */
  async pairMissingOwnedNodes(
    targetCoworkerId: string,
    coworkerIds: readonly string[],
  ): Promise<{ paired: string[]; targetCoworkerId: string }> {
    const paired: string[] = []
    for (const coworkerId of unique(coworkerIds)) {
      if (!coworkerId || coworkerId === targetCoworkerId) continue
      await this.bridge.pairCoworkers(coworkerId, targetCoworkerId)
      paired.push(coworkerId)
    }
    return { paired, targetCoworkerId }
  }

  /** Send signed consent requests to third-party peers; none are auto-trusted. */
  async sendThirdPartyTrustRequests(
    input: SendThirdPartyTrustInput,
  ): Promise<{ requests: Array<{ peerNodeId: string; result: Record<string, unknown> }> }> {
    if (input.sourceCoworkerId === input.targetCoworkerId) {
      throw new Error('the source and target coworker must differ')
    }
    const target = this.requireOnline(input.targetCoworkerId, 'target')
    this.requireOnline(input.sourceCoworkerId, 'source')
    const peerNodeIds = unique(input.peerNodeIds)
    if (!input.roomId.trim()) throw new Error('a room is required')
    if (peerNodeIds.length === 0) throw new Error('at least one third-party peer is required')
    const mappings = mappingList(input.addressMappings)
    const bundle = await this.pool.getPairingBundle(input.targetCoworkerId)
    const targetNodeId =
      this.targetNodeIdOf(input.targetCoworkerId, bundle.nodeId) || text(target.nodeId)
    const targetEndpoints = await this.resolveTargetEndpoints(input.targetCoworkerId, mappings)
    const targetName = text(target.displayName, input.targetCoworkerId)
    const requests: Array<{ peerNodeId: string; result: Record<string, unknown> }> = []
    for (const peerNodeId of peerNodeIds) {
      const result = await this.pool.requestPeerMigrationTrust(
        input.sourceCoworkerId,
        input.roomId,
        {
          target_peer_node_id: peerNodeId,
          new_host_node_id: targetNodeId,
          new_host_name: targetName,
          new_host_card_bundle: text(bundle.bundle),
          new_host_endpoints: targetEndpoints,
          ...(mappings.length > 0 ? { address_mappings: mappings } : {}),
          ...(input.requesterName ? { requester_name: input.requesterName } : {}),
        },
      )
      requests.push({ peerNodeId, result })
    }
    return { requests }
  }

  /** Execute a batch sequentially, isolating each room's failures. */
  async executeBatch(input: ExecuteBatchInput): Promise<BatchMigrationResult> {
    const roomIds = unique(input.roomIds)
    if (!input.sourceCoworkerId || !input.targetCoworkerId) {
      throw new Error('a source and target coworker are required')
    }
    if (input.sourceCoworkerId === input.targetCoworkerId) {
      throw new Error('the source and target coworker must differ')
    }
    if (roomIds.length === 0) throw new Error('at least one room is required')
    this.requireOnline(input.sourceCoworkerId, 'source')
    const target = this.requireOnline(input.targetCoworkerId, 'target')
    const mappings = mappingList(input.addressMappings)
    const targetNodeId = this.targetNodeIdOf(input.targetCoworkerId)
    const targetName = text(target.displayName, input.targetCoworkerId)
    const targetEndpoints = await this.resolveTargetEndpoints(input.targetCoworkerId, mappings)
    const batchId = `mbatch_${randomUUID()}`
    const receipts: RoomMigrationReceipt[] = []

    const progress = (
      stage: MigrationProgressStage,
      roomId: string,
      roomName: string,
      index: number,
      extra: Record<string, unknown> = {},
    ): void => {
      this.hub.emitMigrationProgress({
        batchId,
        sourceCoworkerId: input.sourceCoworkerId,
        targetCoworkerId: input.targetCoworkerId,
        targetNodeId,
        stage,
        roomId,
        roomName,
        roomIndex: index,
        totalRooms: roomIds.length,
        ...extra,
      })
    }

    for (const [index, roomId] of roomIds.entries()) {
      const roomName =
        text(this.hub.rooms?.(input.sourceCoworkerId)?.find((room) => room.id === roomId)?.name) ||
        roomId
      let importedMessages = 0
      let importedCursors = 0
      let totalAttachments = 0
      let transferredAttachments = 0
      let targetRoomId = input.newRoomIds?.[roomId] || roomId
      const failedAttachments: FailedMigrationAttachment[] = []
      try {
        progress('exporting', roomId, roomName, index)
        const snapshot = await this.pool.exportRoomSnapshot(input.sourceCoworkerId, roomId)

        progress('importing', roomId, roomName, index)
        const imported = await this.pool.importRoomSnapshot(input.targetCoworkerId, {
          snapshot,
          ...(input.newRoomIds?.[roomId] ? { newRoomId: input.newRoomIds[roomId] } : {}),
          newHostNodeId: targetNodeId,
          ...(mappings.length > 0 ? { addressMappings: mappings } : {}),
          remapMembers: true,
        })
        const importedRoom = record(imported['room'])
        targetRoomId = text(importedRoom['id']) || targetRoomId
        importedMessages = numberValue(imported['imported_messages'])
        importedCursors = numberValue(imported['imported_cursors'])
        const pending = Array.isArray(imported['pending_attachments'])
          ? imported['pending_attachments']
          : []
        totalAttachments = pending.length
        for (const rawAttachment of pending) {
          const attachment = attachmentMetaOf(rawAttachment)
          if (!attachment) {
            failedAttachments.push({
              attachmentId: '',
              filename: '',
              error: 'attachment metadata is incomplete',
            })
            continue
          }
          progress('attachments', roomId, roomName, index, {
            targetRoomId,
            transferredAttachments,
            totalAttachments,
          })
          try {
            await this.pool.transferRoomAttachment(
              input.sourceCoworkerId,
              roomId,
              input.targetCoworkerId,
              targetRoomId,
              attachment,
            )
            transferredAttachments += 1
          } catch (error) {
            failedAttachments.push({
              attachmentId: attachment.attachment_id,
              filename: attachment.filename,
              error: errorMessage(error),
            })
          }
        }
        if (totalAttachments > 0) {
          progress('attachments', roomId, roomName, index, {
            targetRoomId,
            transferredAttachments,
            totalAttachments,
          })
        }

        progress('marking', roomId, roomName, index, { targetRoomId })
        const marked = await this.pool.markRoomMigrated(input.sourceCoworkerId, roomId, {
          new_host_node_id: targetNodeId,
          new_host_name: targetName,
          new_host_endpoints: targetEndpoints,
          new_room_id: targetRoomId,
          ...(mappings.length > 0 ? { address_mappings: mappings } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        })
        const tombstone = record(marked['tombstone'])
        progress('done', roomId, roomName, index, { targetRoomId })
        receipts.push({
          roomId,
          roomName,
          newRoomId: targetRoomId,
          ok: true,
          importedMessages,
          importedCursors,
          totalAttachments,
          transferredAttachments,
          failedAttachments,
          ...(Object.keys(tombstone).length > 0 ? { tombstone } : {}),
        })
      } catch (error) {
        const message = errorMessage(error)
        progress('failed', roomId, roomName, index, {
          targetRoomId,
          transferredAttachments,
          totalAttachments,
          error: message,
        })
        receipts.push({
          roomId,
          roomName,
          newRoomId: targetRoomId,
          ok: false,
          error: message,
          importedMessages,
          importedCursors,
          totalAttachments,
          transferredAttachments,
          failedAttachments,
        })
      }
    }

    const sourceCoworkerId = input.sourceCoworkerId
    const targetCoworkerId = input.targetCoworkerId
    await Promise.allSettled([
      this.pool.listRooms(sourceCoworkerId),
      this.pool.listRooms(targetCoworkerId),
    ])
    await this.bridge
      .refreshPeersCache([sourceCoworkerId, targetCoworkerId])
      .catch((error: unknown) => {
        this.options.logger?.warn(`migration: peer cache refresh failed: ${errorMessage(error)}`)
      })
    this.hub.emitPeersUpdated('migrated', [sourceCoworkerId, targetCoworkerId])

    return {
      batchId,
      sourceCoworkerId,
      targetCoworkerId,
      targetNodeId,
      targetEndpoints,
      receipts,
    }
  }
}
