import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { normalizeConfig } from '../src/host/config.js'
import { ConnectionPool } from '../src/host/bridge/connectionPool.js'
import { ProactiveHub } from '../src/host/bridge/proactiveHub.js'
import {
  RoomMigrationOrchestrator,
  type MigrationBridge,
  type MigrationPool,
} from '../src/host/bridge/roomMigration.js'
import { createRpcHandler, type RpcDependencies } from '../src/host/rpc/endpoints.js'
import type { CoworkerConnectionStatus } from '../src/host/bridge/connectionPool.js'
import type { DshContext } from '../src/host/dsh/types.js'
import {
  transportResponse,
  type CoworkerTransport,
  type SseEvent,
  type SseListener,
  type SseStatusListener,
  type SseSubscription,
  type TransportDiagnosis,
  type TransportRequest,
  type TransportResponse,
} from '../src/host/transport/types.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function statusFor(
  id: string,
  displayName: string,
  nodeId: string,
  online = true,
): CoworkerConnectionStatus {
  return {
    id,
    displayName,
    mode: 'direct',
    baseUrl: `https://${id}.example.com`,
    enabled: true,
    online,
    status: online ? 'online' : 'offline',
    participantId: `participant:${id}`,
    registrationId: `registration:${id}`,
    latencyMs: 1,
    detail: null,
    permissionsMode: 'user',
    approvalsReviewer: 'user',
    actorId: 'standard',
    local: null,
    nodeId,
  }
}

interface PoolOverrides {
  coworkers?: Array<{
    id: string
    displayName: string
    nodeId: string
    online?: boolean
    baseUrl?: string
  }>
  card?: { card: unknown; nodeId: string | null }
  preflight?: (roomId: string, body: Record<string, unknown>) => Record<string, unknown>
  exportSnapshot?: (roomId: string) => Record<string, unknown>
  importSnapshot?: (roomId: string, input: Record<string, unknown>) => Record<string, unknown>
  transferAttachment?: (meta: Record<string, unknown>) => Record<string, unknown>
  markMigrated?: (roomId: string, body: Record<string, unknown>) => Record<string, unknown>
  onMark?: (roomId: string, body: Record<string, unknown>, result: Record<string, unknown>) => void
  bundle?: { bundle: string; nodeId: string | null }
}

interface PoolHarness extends MigrationPool {
  readonly preflightCalls: Array<{ roomId: string; body: Record<string, unknown> }>
  readonly transferCalls: Array<Record<string, unknown>>
  readonly markCalls: Array<{ roomId: string; body: Record<string, unknown> }>
  readonly trustCalls: Array<{ roomId: string; body: Record<string, unknown> }>
  readonly importCalls: Array<{ roomId: string; input: Record<string, unknown> }>
}

function createPool(overrides: PoolOverrides = {}): PoolHarness {
  const coworkers = overrides.coworkers ?? [
    { id: 'source', displayName: 'Source', nodeId: 'cw_source000000000', online: true },
    { id: 'target', displayName: 'Target', nodeId: 'cw_target000000000', online: true },
    { id: 'owned', displayName: 'Owned', nodeId: 'cw_owned0000000000', online: true },
  ]
  const preflightCalls: PoolHarness['preflightCalls'] = []
  const transferCalls: PoolHarness['transferCalls'] = []
  const markCalls: PoolHarness['markCalls'] = []
  const trustCalls: PoolHarness['trustCalls'] = []
  const importCalls: PoolHarness['importCalls'] = []
  const harness: PoolHarness = {
    preflightCalls,
    transferCalls,
    markCalls,
    trustCalls,
    importCalls,
    list: () =>
      coworkers.map((coworker) => ({
        id: coworker.id,
        displayName: coworker.displayName,
        nodeId: coworker.nodeId,
        online: coworker.online !== false,
        baseUrl: coworker.baseUrl ?? `https://${coworker.id}.example.com`,
      })),
    statusOf: (id) => {
      const coworker = coworkers.find((entry) => entry.id === id)
      if (!coworker) return null
      return {
        displayName: coworker.displayName,
        nodeId: coworker.nodeId,
        online: coworker.online !== false,
        baseUrl: coworker.baseUrl ?? `https://${coworker.id}.example.com`,
      }
    },
    getPeerCard: async () =>
      overrides.card ?? {
        card: {
          endpoints: {
            direct_urls: ['https://old.example.com'],
            relay_url: 'https://relay.example.com/r/cw_relay',
          },
        },
        nodeId: 'cw_target000000000',
      },
    preflightRoomMigration: (sourceCoworkerId, roomId, body) => {
      preflightCalls.push({ roomId, body })
      if (overrides.preflight) return Promise.resolve(overrides.preflight(roomId, body))
      return Promise.resolve({
        room_id: roomId,
        status: 'green',
        counts: { reachable: 1, missing_trust: 0, unreachable: 0 },
        participants: [],
        target_endpoints: body['target_endpoints'],
        resolved_endpoints: body['target_endpoints'],
      })
    },
    exportRoomSnapshot: (coworkerId, roomId) =>
      Promise.resolve(
        overrides.exportSnapshot?.(roomId) ?? {
          snapshot_version: 1,
          source_host_node_id: 'cw_source000000000',
          room: { id: roomId, name: roomId, members: [] },
          messages: [],
          cursors: [],
          attachments: [],
        },
      ),
    importRoomSnapshot: (coworkerId, input) => {
      const roomId = String(record(record(input.snapshot)['room'])['id'] ?? '')
      importCalls.push({ roomId, input: input as unknown as Record<string, unknown> })
      if (overrides.importSnapshot) return Promise.resolve(overrides.importSnapshot(roomId, input))
      return Promise.resolve({
        room: { id: roomId, name: roomId, members: [] },
        imported_messages: 2,
        imported_cursors: 1,
        pending_attachments: [],
      })
    },
    transferRoomAttachment: (sourceId, sourceRoomId, targetId, targetRoomId, meta) => {
      transferCalls.push(meta as unknown as Record<string, unknown>)
      return Promise.resolve(
        overrides.transferAttachment?.(meta as unknown as Record<string, unknown>) ?? {
          attachment_id: meta.attachment_id,
        },
      )
    },
    markRoomMigrated: (sourceCoworkerId, roomId, body) => {
      markCalls.push({ roomId, body })
      const result = overrides.markMigrated?.(roomId, body) ?? {
        room: { id: roomId, name: roomId, members: [] },
        tombstone: {
          new_host_node_id: body['new_host_node_id'],
          new_host_endpoints: body['new_host_endpoints'],
          new_room_id: body['new_room_id'],
        },
      }
      overrides.onMark?.(roomId, body, result)
      return Promise.resolve(result)
    },
    requestPeerMigrationTrust: (sourceCoworkerId, roomId, body) => {
      trustCalls.push({ roomId, body })
      return Promise.resolve({ delivered: true, queued: false })
    },
    getPairingBundle: async () =>
      overrides.bundle ?? {
        bundle: 'coworker-card:v1:target',
        nodeId: 'cw_target000000000',
      },
    listRooms: async () => [],
  }
  return harness
}

interface BridgeHarness extends MigrationBridge {
  readonly pairs: Array<[string, string]>
  readonly refreshes: Array<readonly string[] | undefined>
}

function createBridge(overrides: Partial<MigrationBridge> = {}): BridgeHarness {
  const pairs: BridgeHarness['pairs'] = []
  const refreshes: BridgeHarness['refreshes'] = []
  return {
    pairs,
    refreshes,
    refreshPeersCache: async (coworkerIds?: readonly string[]) => {
      refreshes.push(coworkerIds)
    },
    nodeIdOf: (id) => (id === 'target' ? 'cw_target000000000' : null),
    enabledPeersOf: (id) =>
      id === 'target'
        ? [{ node_id: 'cw_owned0000000000' }, { node_id: 'cw_third0000000000' }]
        : id === 'source'
          ? [{ node_id: 'cw_target000000000' }]
          : [],
    pairCoworkers: async (coworkerAId: string, coworkerBId: string) => {
      pairs.push([coworkerAId, coworkerBId])
    },
    ...overrides,
  }
}

function reportFor(
  roomId: string,
  status: 'green' | 'yellow' | 'red',
  participants: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    room_id: roomId,
    status,
    counts: {
      reachable: participants.filter((member) => member['status'] === 'reachable').length,
      missing_trust: participants.filter((member) => member['status'] === 'missing_trust').length,
      unreachable: participants.filter((member) => member['status'] === 'unreachable').length,
    },
    participants,
    ...extra,
  }
}

describe('RoomMigrationOrchestrator preflight', () => {
  it('maps target endpoints and aggregates owned pairs, third-party peers, and red status', async () => {
    const pool = createPool({
      preflight: (roomId) =>
        roomId === 'lobby'
          ? reportFor(
              roomId,
              'yellow',
              [
                {
                  member_id: 'owned-main',
                  display_name: 'Owned main',
                  node_id: 'cw_owned0000000000',
                  status: 'missing_trust',
                  suggested_action: 'pair_owned_coworkers',
                  reason_code: 'target_missing_peer',
                },
                {
                  member_id: 'third-main',
                  display_name: 'Third peer',
                  node_id: 'cw_third0000000000',
                  status: 'missing_trust',
                  suggested_action: 'send_migration_confirm',
                  reason_code: 'peer_missing_target_trust',
                },
              ],
              { message_count: 4, attachment_count: 2, attachment_bytes: 1024 },
            )
          : reportFor(
              roomId,
              'red',
              [
                {
                  member_id: 'third-main',
                  display_name: 'Third peer',
                  node_id: 'cw_third0000000000',
                  status: 'unreachable',
                  suggested_action: 'send_migration_confirm',
                  reason_code: 'peer_missing_target_trust',
                },
                {
                  member_id: 'other-main',
                  display_name: 'Other peer',
                  node_id: 'cw_other0000000000',
                  status: 'unreachable',
                  suggested_action: 'configure_relay_or_mapping',
                  reason_code: 'target_no_reachable_endpoint',
                },
              ],
              { message_count: 1, attachment_count: 0, attachment_bytes: 0 },
            ),
    })
    const bridge = createBridge()
    const hub = new ProactiveHub()
    hub.ingestRooms('source', [
      { id: 'lobby', name: 'Lobby', members: [] },
      { id: 'ops', name: 'Ops', members: [] },
    ])
    const migration = new RoomMigrationOrchestrator({ pool, bridge, hub })
    const summary = await migration.preflightBatch({
      sourceCoworkerId: 'source',
      targetCoworkerId: 'target',
      roomIds: ['lobby', 'ops', 'lobby'],
      addressMappings: [{ from: 'https://old.example.com', to: 'https://new.example.com' }],
    })

    expect(pool.preflightCalls.map((call) => call.roomId)).toEqual(['lobby', 'ops'])
    const body = pool.preflightCalls[0]?.body ?? {}
    expect(body['target_host_node_id']).toBe('cw_target000000000')
    expect(body['target_endpoints']).toEqual([
      'https://new.example.com',
      'https://relay.example.com/r/cw_relay',
    ])
    expect(body['target_peer_node_ids']).toEqual(['cw_owned0000000000', 'cw_third0000000000'])
    expect(body['owned_node_ids']).toEqual([
      'cw_source000000000',
      'cw_target000000000',
      'cw_owned0000000000',
    ])
    expect(body['nodes_trusting_target']).toEqual(['cw_source000000000'])
    expect(body['address_mappings']).toEqual([
      { from: 'https://old.example.com', to: 'https://new.example.com' },
    ])
    expect(body['probe_reachability']).toBe(true)

    expect(summary.overallStatus).toBe('red')
    expect(summary.rooms.map((room) => room.roomName)).toEqual(['Lobby', 'Ops'])
    expect(summary.totalMessages).toBe(5)
    expect(summary.totalAttachments).toBe(2)
    expect(summary.totalAttachmentBytes).toBe(1024)
    expect(summary.ownedPairsToTrust).toEqual([
      {
        coworkerAId: 'owned',
        coworkerBId: 'target',
        labelA: 'Owned',
        labelB: 'Target',
      },
    ])
    expect(summary.thirdPartyPeersToRequest).toEqual([
      {
        peerNodeId: 'cw_third0000000000',
        displayName: 'Third peer',
        roomIds: ['lobby', 'ops'],
      },
    ])
    expect(summary.resolvedEndpoints).toEqual([
      'https://new.example.com',
      'https://relay.example.com/r/cw_relay',
    ])
  })

  it('rejects a same-host batch and an offline target', async () => {
    const pool = createPool({
      coworkers: [
        { id: 'source', displayName: 'Source', nodeId: 'cw_source000000000', online: true },
        { id: 'target', displayName: 'Target', nodeId: 'cw_target000000000', online: false },
      ],
    })
    const migration = new RoomMigrationOrchestrator({
      pool,
      bridge: createBridge(),
      hub: new ProactiveHub(),
    })
    await expect(
      migration.preflightBatch({
        sourceCoworkerId: 'source',
        targetCoworkerId: 'source',
        roomIds: ['lobby'],
      }),
    ).rejects.toThrow('must differ')
    await expect(
      migration.preflightBatch({
        sourceCoworkerId: 'source',
        targetCoworkerId: 'target',
        roomIds: ['lobby'],
      }),
    ).rejects.toThrow('offline')
  })
})

describe('RoomMigrationOrchestrator actions', () => {
  it('pairs only missing owned CoWorkers and never touches third-party peers', async () => {
    const bridge = createBridge()
    const migration = new RoomMigrationOrchestrator({
      pool: createPool(),
      bridge,
      hub: new ProactiveHub(),
    })
    const result = await migration.pairMissingOwnedNodes('target', [
      'owned',
      'owned',
      'target',
      'source',
    ])
    expect(result).toEqual({ paired: ['owned', 'source'], targetCoworkerId: 'target' })
    expect(bridge.pairs).toEqual([
      ['owned', 'target'],
      ['source', 'target'],
    ])
  })

  it('sends signed third-party trust requests with the target bundle and mapped endpoints', async () => {
    const pool = createPool({
      card: {
        card: { endpoints: { direct_urls: ['https://old.example.com:9443'] } },
        nodeId: 'cw_target000000000',
      },
    })
    const migration = new RoomMigrationOrchestrator({
      pool,
      bridge: createBridge(),
      hub: new ProactiveHub(),
    })
    const result = await migration.sendThirdPartyTrustRequests({
      sourceCoworkerId: 'source',
      targetCoworkerId: 'target',
      roomId: 'lobby',
      peerNodeIds: ['cw_third0000000000', 'cw_third0000000000'],
      addressMappings: [
        { from: 'https://old.example.com:9443', to: 'https://new.example.com:9443' },
      ],
      requesterName: 'Alice',
    })
    expect(result.requests).toHaveLength(1)
    expect(pool.trustCalls).toHaveLength(1)
    expect(pool.trustCalls[0]).toMatchObject({
      roomId: 'lobby',
      body: {
        target_peer_node_id: 'cw_third0000000000',
        new_host_node_id: 'cw_target000000000',
        new_host_name: 'Target',
        new_host_card_bundle: 'coworker-card:v1:target',
        new_host_endpoints: ['https://new.example.com:9443'],
        address_mappings: [
          { from: 'https://old.example.com:9443', to: 'https://new.example.com:9443' },
        ],
        requester_name: 'Alice',
      },
    })
  })

  it('executes rooms sequentially, streams a >4 MiB attachment, and isolates a failed room', async () => {
    const bigSize = 4 * 1024 * 1024 + 4096
    const hub = new ProactiveHub()
    hub.ingestRooms('source', [
      { id: 'lobby', name: 'Lobby', members: [] },
      { id: 'broken', name: 'Broken', members: [] },
    ])
    const pool = createPool({
      exportSnapshot: (roomId) => ({
        snapshot_version: 1,
        room: { id: roomId, name: roomId, members: [] },
      }),
      importSnapshot: (roomId) => {
        if (roomId === 'broken') throw new Error('import rejected')
        return {
          room: { id: `${roomId}-new`, name: `${roomId} new`, members: [] },
          imported_messages: 5,
          imported_cursors: 3,
          pending_attachments: [
            {
              attachment_id: 'att_original_001',
              filename: 'video.bin',
              media_type: 'application/octet-stream',
              size: bigSize,
              message_seq: 7,
              created_at: '2026-01-02T00:00:00.000Z',
            },
          ],
        }
      },
      markMigrated: (roomId, body) => ({
        room: { id: roomId, name: roomId, members: [], migrated_to: body },
        tombstone: {
          new_host_node_id: body['new_host_node_id'],
          new_host_endpoints: body['new_host_endpoints'],
          new_room_id: body['new_room_id'],
        },
      }),
      onMark: (roomId, _body, result) => {
        const room = record(result['room'])
        if (room['id']) {
          hub.applyRoomMigrated('source', room, record(result['tombstone']))
        }
      },
    })
    const bridge = createBridge()
    const progress: Array<Record<string, unknown>> = []
    const peerEvents: Array<{ reason: string; coworkerIds?: readonly string[] }> = []
    hub.subscribe((event) => {
      if (event.type === 'coworker.migration.progress') progress.push(event.data)
      if (event.type === 'coworker.peers.updated') peerEvents.push(event.data)
    })
    const migration = new RoomMigrationOrchestrator({ pool, bridge, hub })
    const result = await migration.executeBatch({
      sourceCoworkerId: 'source',
      targetCoworkerId: 'target',
      roomIds: ['lobby', 'broken'],
      addressMappings: [{ from: 'https://old.example.com', to: 'https://new.example.com' }],
      reason: 'hardware move',
    })

    expect(result.receipts).toHaveLength(2)
    expect(result.receipts[0]).toMatchObject({
      roomId: 'lobby',
      roomName: 'Lobby',
      newRoomId: 'lobby-new',
      ok: true,
      importedMessages: 5,
      importedCursors: 3,
      totalAttachments: 1,
      transferredAttachments: 1,
    })
    expect(result.receipts[1]).toMatchObject({
      roomId: 'broken',
      ok: false,
      error: 'import rejected',
    })
    expect(pool.transferCalls).toHaveLength(1)
    expect(pool.transferCalls[0]).toMatchObject({
      attachment_id: 'att_original_001',
      size: bigSize,
      message_seq: 7,
    })
    expect(pool.markCalls.map((call) => call.roomId)).toEqual(['lobby'])
    expect(pool.markCalls[0]?.body).toMatchObject({
      new_host_node_id: 'cw_target000000000',
      new_host_name: 'Target',
      new_host_endpoints: ['https://new.example.com', 'https://relay.example.com/r/cw_relay'],
      new_room_id: 'lobby-new',
      reason: 'hardware move',
    })
    expect(progress.map((event) => event['stage'])).toEqual([
      'exporting',
      'importing',
      'attachments',
      'attachments',
      'marking',
      'done',
      'exporting',
      'importing',
      'failed',
    ])
    expect(progress.find((event) => event['stage'] === 'attachments')).toMatchObject({
      transferredAttachments: 0,
      totalAttachments: 1,
    })
    expect(
      peerEvents.some(
        (event) =>
          event.reason === 'migrated' &&
          event.coworkerIds?.includes('source') &&
          event.coworkerIds?.includes('target'),
      ),
    ).toBe(true)
    expect(bridge.refreshes).toContainEqual(['source', 'target'])
    const migratedRoom = hub.rooms('source').find((room) => room.id === 'lobby')
    expect(migratedRoom?.migratedTo).toMatchObject({ new_room_id: 'lobby-new' })
  })
})

class StreamingTransport implements CoworkerTransport {
  readonly requests: Array<{
    pathname: string
    method: string
    headers: Record<string, string>
    body: Buffer | null
  }> = []
  readonly chunks: Array<{ offset: number; bytes: number }> = []
  readonly listeners: SseListener[] = []
  initBody: Record<string, unknown> | null = null
  completed = 0
  full: Buffer
  rangeResponse?: (start: number, end: number) => TransportResponse
  migrationRequestError?: Error

  constructor(
    readonly baseUrl: string,
    options: {
      full?: Buffer
      rangeSupported?: boolean
      rangeResponse?: (start: number, end: number) => TransportResponse
    } = {},
  ) {
    this.full = options.full ?? Buffer.alloc(0)
    this.rangeSupported = options.rangeSupported !== false
    this.rangeResponse = options.rangeResponse
  }

  private readonly rangeSupported: boolean

  private json(status: number, body: unknown): TransportResponse {
    return transportResponse(
      status,
      new Headers({ 'content-type': 'application/json' }),
      Buffer.from(JSON.stringify(body)),
    )
  }

  emit(payload: unknown): void {
    const event: SseEvent = { event: 'message', data: JSON.stringify(payload) }
    for (const listener of this.listeners) listener(event)
  }

  async fetch(pathname: string, init: TransportRequest = {}): Promise<TransportResponse> {
    const method = init.method ?? 'GET'
    const headers = (init.headers ?? {}) as Record<string, string>
    const body =
      init.body === undefined
        ? null
        : typeof init.body === 'string'
          ? Buffer.from(init.body)
          : Buffer.from(init.body)
    this.requests.push({ pathname, method, headers, body })
    const parsed = new URL(pathname, 'http://localhost')
    const pathOnly = parsed.pathname
    if (pathOnly === '/api/peer/migration-requests' && this.migrationRequestError) {
      throw this.migrationRequestError
    }
    if (pathOnly === '/api/communicate/register') {
      return this.json(200, {
        participant_id: `participant:${this.baseUrl}`,
        registration_id: `registration:${this.baseUrl}`,
      })
    }
    if (pathOnly.startsWith('/api/communicate/register/')) return this.json(204, {})
    if (pathOnly === '/status') return this.json(200, { identity: { name: this.baseUrl } })
    if (pathOnly === '/api/peer/card') {
      return this.json(200, { name: this.baseUrl, capabilities: { extensions: [] } })
    }
    if (pathOnly === '/api/rooms' && method === 'GET') return this.json(200, { rooms: [] })
    if (pathOnly.endsWith('/attachments/init') && method === 'POST') {
      this.initBody = body ? (JSON.parse(body.toString('utf8')) as Record<string, unknown>) : {}
      return this.json(201, { upload_id: 'upload-transfer-1' })
    }
    if (pathOnly.endsWith('/chunk') && method === 'PUT') {
      const offset = Number(parsed.searchParams.get('offset') ?? 0)
      this.chunks.push({ offset, bytes: body?.byteLength ?? 0 })
      return this.json(200, {
        upload_id: 'upload-transfer-1',
        uploaded_bytes: offset + (body?.length ?? 0),
      })
    }
    if (pathOnly.endsWith('/complete') && method === 'POST') {
      this.completed += 1
      return this.json(201, {
        attachment_id: 'att_original_001',
        filename: 'video.bin',
        size: this.full.byteLength,
      })
    }
    if (method === 'GET' && /\/attachments\/[^/]+$/.test(pathOnly)) {
      const range = headers['range'] ?? ''
      const match = /^bytes=(\d+)-(\d+)$/.exec(range)
      if (match && this.rangeSupported) {
        const start = Number(match[1])
        const end = Number(match[2])
        if (this.rangeResponse) return this.rangeResponse(start, end)
        return transportResponse(
          206,
          new Headers({
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${start}-${end}/${this.full.byteLength}`,
          }),
          this.full.subarray(start, end + 1),
        )
      }
      return transportResponse(
        200,
        new Headers({ 'content-type': 'application/octet-stream' }),
        this.full,
      )
    }
    return this.json(200, {})
  }

  async openSse(
    _pathname: string,
    onEvent: SseListener,
    _signal: AbortSignal,
    onStatus?: SseStatusListener,
  ): Promise<SseSubscription> {
    this.listeners.push(onEvent)
    onStatus?.('open')
    return { close: () => undefined }
  }

  async diagnose(): Promise<TransportDiagnosis> {
    return { mode: 'direct', baseUrl: this.baseUrl, reachable: true, latencyMs: 1 }
  }

  async close(): Promise<void> {}
}

describe('ConnectionPool migration transport', () => {
  it('does not hide transient migration-request listing failures as unsupported', async () => {
    const transport = new StreamingTransport('https://source.example.com')
    const pool = new ConnectionPool({
      config: normalizeConfig({
        dshHome: path.join(os.tmpdir(), 'coworker-migration-test'),
        coworkers: [
          {
            id: 'source',
            displayName: 'Source',
            mode: 'direct',
            baseUrl: 'https://source.example.com',
          },
        ],
      }),
      ctx: {} as DshContext,
      hub: new ProactiveHub(),
      secrets: { tokens: { source: 'source-token' }, adminTokens: {} },
      createTransport: () => transport,
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('source')
    const failure = new Error('temporary network failure')
    transport.migrationRequestError = failure

    await expect(pool.listMigrationRequests('source')).rejects.toBe(failure)
  })

  it('streams >4 MiB in 4 MiB chunks with range fallback and preserves the attachment id', async () => {
    const size = 4 * 1024 * 1024 + 1024
    const full = Buffer.alloc(size, 7)
    const source = new StreamingTransport('https://source.example.com', {
      full,
      rangeSupported: false,
    })
    const target = new StreamingTransport('https://target.example.com')
    const hub = new ProactiveHub()
    const pool = new ConnectionPool({
      config: normalizeConfig({
        dshHome: path.join(os.tmpdir(), 'coworker-migration-test'),
        coworkers: [
          {
            id: 'source',
            displayName: 'Source',
            mode: 'direct',
            baseUrl: 'https://source.example.com',
          },
          {
            id: 'target',
            displayName: 'Target',
            mode: 'direct',
            baseUrl: 'https://target.example.com',
          },
        ],
      }),
      ctx: {} as DshContext,
      hub,
      secrets: { tokens: { source: 'source-token', target: 'target-token' }, adminTokens: {} },
      createTransport: ({ baseUrl }) => (baseUrl.includes('source') ? source : target),
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('source')
    await pool.connect('target')

    const result = await pool.transferRoomAttachment('source', 'src-room', 'target', 'dst-room', {
      attachment_id: 'att_original_001',
      filename: 'video.bin',
      media_type: 'application/octet-stream',
      size,
      message_seq: 9,
      created_at: '2026-01-02T00:00:00.000Z',
    })

    expect(target.initBody).toMatchObject({
      filename: 'video.bin',
      media_type: 'application/octet-stream',
      expected_size: size,
      attachment_id: 'att_original_001',
      message_seq: 9,
      created_at: '2026-01-02T00:00:00.000Z',
    })
    expect(target.chunks.map((chunk) => chunk.offset)).toEqual([0, 4 * 1024 * 1024])
    expect(target.chunks.reduce((total, chunk) => total + chunk.bytes, 0)).toBe(size)
    expect(target.completed).toBe(1)
    expect(result['attachment_id']).toBe('att_original_001')
    const rangeRequests = source.requests.filter(
      (request) => request.headers['range'] !== undefined,
    )
    expect(rangeRequests).toHaveLength(2)
    expect(rangeRequests[0]?.headers['range']).toBe('bytes=0-4194303')
    expect(rangeRequests[1]?.headers['range']).toBe('bytes=4194304-4195327')
  })

  it('rejects zero-byte transfers without opening an upload or sending an empty chunk', async () => {
    const source = new StreamingTransport('https://source.example.com')
    const target = new StreamingTransport('https://target.example.com')
    const hub = new ProactiveHub()
    const pool = new ConnectionPool({
      config: normalizeConfig({
        dshHome: path.join(os.tmpdir(), 'coworker-migration-test'),
        coworkers: [
          {
            id: 'source',
            displayName: 'Source',
            mode: 'direct',
            baseUrl: 'https://source.example.com',
          },
          {
            id: 'target',
            displayName: 'Target',
            mode: 'direct',
            baseUrl: 'https://target.example.com',
          },
        ],
      }),
      ctx: {} as DshContext,
      hub,
      secrets: { tokens: { source: 'source-token', target: 'target-token' }, adminTokens: {} },
      createTransport: ({ baseUrl }) => (baseUrl.includes('source') ? source : target),
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('source')
    await pool.connect('target')

    await expect(
      pool.transferRoomAttachment('source', 'src-room', 'target', 'dst-room', {
        attachment_id: 'att_original_001',
        filename: 'empty.bin',
        media_type: 'application/octet-stream',
        size: 0,
      }),
    ).rejects.toMatchObject({ code: 'attachment_invalid_size' })
    expect(target.initBody).toBeNull()
    expect(target.chunks).toEqual([])
    expect(target.completed).toBe(0)
  })

  it.each([
    ['missing Content-Range', undefined, Buffer.alloc(4 * 1024 * 1024)],
    ['misaligned start', 'bytes 1-4194304/4194305', Buffer.alloc(4 * 1024 * 1024)],
    ['misaligned end', 'bytes 0-4194302/4194305', Buffer.alloc(4 * 1024 * 1024)],
    ['incorrect total', 'bytes 0-4194303/4194306', Buffer.alloc(4 * 1024 * 1024)],
    ['short range body', 'bytes 0-4194303/4194305', Buffer.alloc(4 * 1024 * 1024 - 1)],
    ['overlong range body', 'bytes 0-4194303/4194305', Buffer.alloc(4 * 1024 * 1024 + 1)],
  ])('rejects %s instead of uploading an invalid range', async (_label, contentRange, bytes) => {
    const size = 4 * 1024 * 1024 + 1
    const source = new StreamingTransport('https://source.example.com', {
      full: Buffer.alloc(size),
      rangeResponse: () =>
        transportResponse(
          206,
          new Headers(contentRange ? { 'content-range': contentRange } : {}),
          bytes,
        ),
    })
    const target = new StreamingTransport('https://target.example.com')
    const hub = new ProactiveHub()
    const pool = new ConnectionPool({
      config: normalizeConfig({
        dshHome: path.join(os.tmpdir(), 'coworker-migration-test'),
        coworkers: [
          {
            id: 'source',
            displayName: 'Source',
            mode: 'direct',
            baseUrl: 'https://source.example.com',
          },
          {
            id: 'target',
            displayName: 'Target',
            mode: 'direct',
            baseUrl: 'https://target.example.com',
          },
        ],
      }),
      ctx: {} as DshContext,
      hub,
      secrets: { tokens: { source: 'source-token', target: 'target-token' }, adminTokens: {} },
      createTransport: ({ baseUrl }) => (baseUrl.includes('source') ? source : target),
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('source')
    await pool.connect('target')

    await expect(
      pool.transferRoomAttachment('source', 'src-room', 'target', 'dst-room', {
        attachment_id: 'att_original_001',
        filename: 'video.bin',
        media_type: 'application/octet-stream',
        size,
      }),
    ).rejects.toMatchObject({ code: 'attachment_incomplete' })
    expect(target.chunks).toEqual([])
    expect(target.completed).toBe(0)
  })

  it('requires exact full-body size for range fallback before slicing', async () => {
    for (const actualSize of [4 * 1024 * 1024, 4 * 1024 * 1024 + 2]) {
      const size = 4 * 1024 * 1024 + 1
      const source = new StreamingTransport('https://source.example.com', {
        full: Buffer.alloc(actualSize),
        rangeSupported: false,
      })
      const target = new StreamingTransport('https://target.example.com')
      const hub = new ProactiveHub()
      const pool = new ConnectionPool({
        config: normalizeConfig({
          dshHome: path.join(os.tmpdir(), 'coworker-migration-test'),
          coworkers: [
            {
              id: 'source',
              displayName: 'Source',
              mode: 'direct',
              baseUrl: 'https://source.example.com',
            },
            {
              id: 'target',
              displayName: 'Target',
              mode: 'direct',
              baseUrl: 'https://target.example.com',
            },
          ],
        }),
        ctx: {} as DshContext,
        hub,
        secrets: { tokens: { source: 'source-token', target: 'target-token' }, adminTokens: {} },
        createTransport: ({ baseUrl }) => (baseUrl.includes('source') ? source : target),
      })
      cleanups.push(() => pool.stopAll())
      await pool.connect('source')
      await pool.connect('target')

      await expect(
        pool.transferRoomAttachment('source', 'src-room', 'target', 'dst-room', {
          attachment_id: 'att_original_001',
          filename: 'video.bin',
          media_type: 'application/octet-stream',
          size,
        }),
      ).rejects.toMatchObject({ code: 'attachment_incomplete' })
      expect(target.chunks).toEqual([])
      expect(target.completed).toBe(0)
    }
  })

  it('applies room.migrated and peer.migration.request stream frames to the hub', async () => {
    const source = new StreamingTransport('https://source.example.com')
    const target = new StreamingTransport('https://target.example.com')
    const hub = new ProactiveHub()
    const events: string[] = []
    hub.subscribe((event) => events.push(event.type))
    const pool = new ConnectionPool({
      config: normalizeConfig({
        dshHome: path.join(os.tmpdir(), 'coworker-migration-test'),
        coworkers: [
          {
            id: 'source',
            displayName: 'Source',
            mode: 'direct',
            baseUrl: 'https://source.example.com',
          },
        ],
      }),
      ctx: {} as DshContext,
      hub,
      secrets: { tokens: { source: 'source-token' }, adminTokens: {} },
      createTransport: () => source,
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('source')
    expect(target.requests).toHaveLength(0)

    source.emit({
      type: 'room.migrated',
      data: {
        room: { id: 'lobby', name: 'Lobby', members: [] },
        tombstone: {
          new_host_node_id: 'cw_target000000000',
          new_room_id: 'lobby-new',
          new_host_endpoints: ['https://target.example.com'],
        },
      },
    })
    source.emit({
      type: 'peer.migration.request',
      data: {
        request: {
          request_id: 'mreq_1',
          room_id: 'lobby',
          old_host_node_id: 'cw_source000000000',
          new_host_node_id: 'cw_target000000000',
          status: 'pending',
        },
      },
    })
    expect(hub.rooms('source').find((room) => room.id === 'lobby')?.migratedTo).toMatchObject({
      new_room_id: 'lobby-new',
    })
    expect(events).toContain('coworker.room.migrated')
    expect(events).toContain('coworker.migration.request')
  })
})

describe('Phase 3-2 RPC endpoints', () => {
  interface RpcHarness {
    handler: ReturnType<typeof createRpcHandler>
    pool: Record<string, unknown>
    hub: ProactiveHub
    seen: Array<{ method: string; input: unknown }>
  }

  function rpcHarness(): RpcHarness {
    const seen: RpcHarness['seen'] = []
    const statuses = [
      statusFor('a', 'Alpha', 'cw_aaaaaaaaaaaaaaaa'),
      statusFor('b', 'Beta', 'cw_bbbbbbbbbbbbbbbb'),
    ]
    const requests = [
      {
        request_id: 'mreq_pending',
        room_id: 'lobby',
        room_name: 'Lobby',
        old_host_node_id: 'cw_bbbbbbbbbbbbbbbb',
        new_host_node_id: 'cw_aaaaaaaaaaaaaaaa',
        new_host_name: 'Alpha',
        new_host_card_bundle: 'bundle',
        new_host_endpoints: ['https://a.example.com'],
        requester_name: 'Beta',
        status: 'pending',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
      {
        request_id: 'mreq_done',
        room_id: 'done',
        room_name: 'Done',
        old_host_node_id: 'cw_bbbbbbbbbbbbbbbb',
        new_host_node_id: 'cw_aaaaaaaaaaaaaaaa',
        new_host_name: 'Alpha',
        new_host_card_bundle: 'bundle',
        new_host_endpoints: [],
        requester_name: 'Beta',
        status: 'accepted',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    const pool = {
      list: () => [...statuses],
      statusOf: (id: string) => statuses.find((status) => status.id === id) ?? null,
      getPeerAdminOverview: async (id: string) => ({
        supported: true,
        adminAuthorized: true,
        node_id: statuses.find((status) => status.id === id)?.nodeId ?? null,
        settings: null,
        peers: [],
        invites: [],
      }),
      listMigrationRequests: async () => ({ supported: true, requests }),
      acceptMigrationRequest: async (coworkerId: string, requestId: string) => ({
        accepted: true,
        coworkerId,
        requestId,
      }),
      declineMigrationRequest: async (coworkerId: string, requestId: string) => ({
        declined: true,
        coworkerId,
        requestId,
      }),
      listRooms: async () => [],
      sprites: async () => [],
    }
    const hub = new ProactiveHub()
    const bridge = {
      refreshPeersCache: async () => undefined,
      cachedOverview: () => null,
      roomFederationStatus: () => ({
        mode: 'local_only',
        hostCoworkerId: 'a',
        hostNodeId: 'cw_aaaaaaaaaaaaaaaa',
        remoteNodes: [],
        unpairedCoworkerIds: [],
      }),
    }
    const migration = {
      preflightBatch: async (input: unknown) => {
        seen.push({ method: 'preflight', input })
        return { overallStatus: 'green', rooms: [], ownedPairsToTrust: [] }
      },
      executeBatch: async (input: unknown) => {
        seen.push({ method: 'execute', input })
        return { batchId: 'batch-1', receipts: [] }
      },
      pairMissingOwnedNodes: async (target: string, coworkerIds: readonly string[]) => {
        seen.push({ method: 'pairOwned', input: { target, coworkerIds } })
        return { paired: [...coworkerIds], targetCoworkerId: target }
      },
      sendThirdPartyTrustRequests: async (input: unknown) => {
        seen.push({ method: 'requestPeerTrust', input })
        return { requests: [] }
      },
    }
    const deps: RpcDependencies = {
      ctx: {} as DshContext,
      getConfig: () =>
        normalizeConfig({
          dshHome: path.join(os.tmpdir(), 'coworker-migration-rpc'),
          coworkers: [],
        }),
      pool: pool as unknown as RpcDependencies['pool'],
      hub,
      orchestrator: {
        capabilities: async () => ({ presets: [], subagents: [] }),
      } as unknown as RpcDependencies['orchestrator'],
      crossNodeBridge: bridge as unknown as RpcDependencies['crossNodeBridge'],
      roomMigration: migration as unknown as RpcDependencies['roomMigration'],
      tokenConfigured: () => true,
      adminTokenConfigured: () => true,
      saveConfig: async () => ({ persisted: true, restartRequired: false }),
      saveToken: async () => undefined,
    }
    return { handler: createRpcHandler(deps), pool, hub, seen }
  }

  async function call(
    harness: RpcHarness,
    endpoint: string,
    payload: Record<string, unknown> = {},
  ) {
    return harness.handler(endpoint, payload, new AbortController().signal)
  }

  it('forwards preflight, execute, owned pairing, and third-party trust inputs', async () => {
    const harness = rpcHarness()
    const preflight = await call(harness, 'migration.preflight', {
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomIds: ['lobby', 'lobby', 'ops'],
      addressMappings: [{ from: 'https://old', to: 'https://new' }],
      probeReachability: false,
    })
    expect(preflight.ok).toBe(true)
    expect(harness.seen[0]).toMatchObject({
      method: 'preflight',
      input: {
        sourceCoworkerId: 'a',
        targetCoworkerId: 'b',
        roomIds: ['lobby', 'ops'],
        addressMappings: [{ from: 'https://old', to: 'https://new' }],
        probeReachability: false,
      },
    })

    const execute = await call(harness, 'migration.execute', {
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomIds: ['lobby'],
      newRoomIds: { lobby: 'lobby-copy' },
      reason: 'move',
    })
    expect(execute.ok).toBe(true)
    expect(harness.seen[1]).toMatchObject({
      method: 'execute',
      input: {
        sourceCoworkerId: 'a',
        targetCoworkerId: 'b',
        roomIds: ['lobby'],
        newRoomIds: { lobby: 'lobby-copy' },
        reason: 'move',
      },
    })

    const paired = await call(harness, 'migration.pairOwned', {
      targetCoworkerId: 'b',
      coworkerIds: ['a', 'a'],
    })
    expect(paired.ok).toBe(true)
    expect(harness.seen[2]).toMatchObject({
      method: 'pairOwned',
      input: { target: 'b', coworkerIds: ['a'] },
    })

    const trust = await call(harness, 'migration.requestPeerTrust', {
      sourceCoworkerId: 'a',
      targetCoworkerId: 'b',
      roomId: 'lobby',
      peerNodeIds: ['cw_ext'],
      requesterName: 'Alice',
    })
    expect(trust.ok).toBe(true)
    expect(harness.seen[3]).toMatchObject({
      method: 'requestPeerTrust',
      input: {
        sourceCoworkerId: 'a',
        targetCoworkerId: 'b',
        roomId: 'lobby',
        peerNodeIds: ['cw_ext'],
        requesterName: 'Alice',
      },
    })
  })

  it('lists, accepts, and declines migration requests', async () => {
    const harness = rpcHarness()
    const list = await call(harness, 'migration.requests.list')
    expect(list.ok).toBe(true)
    if (!list.ok) throw new Error(list.error.message)
    const requests = record(list.value)['requests'] as Array<Record<string, unknown>>
    expect(requests).toHaveLength(4)
    expect(requests[0]).toMatchObject({
      coworkerId: 'a',
      coworkerName: 'Alpha',
      request: { request_id: 'mreq_pending' },
    })

    const accepted = await call(harness, 'migration.requests.accept', {
      coworkerId: 'a',
      requestId: 'mreq_pending',
    })
    expect(accepted.ok).toBe(true)
    if (!accepted.ok) throw new Error(accepted.error.message)
    expect(record(accepted.value)).toMatchObject({ accepted: true, requestId: 'mreq_pending' })

    const declined = await call(harness, 'migration.requests.decline', {
      coworkerId: 'a',
      requestId: 'mreq_done',
    })
    expect(declined.ok).toBe(true)
    if (!declined.ok) throw new Error(declined.error.message)
    expect(record(declined.value)).toMatchObject({ declined: true, requestId: 'mreq_done' })
  })

  it('exposes pending migration requests on peers.overview', async () => {
    const harness = rpcHarness()
    const overview = await call(harness, 'peers.overview')
    expect(overview.ok).toBe(true)
    if (!overview.ok) throw new Error(overview.error.message)
    const value = record(overview.value)
    const pending = value['pendingMigrationRequests'] as Array<Record<string, unknown>>
    expect(pending).toHaveLength(2)
    expect(pending.every((entry) => record(entry['request'])['status'] === 'pending')).toBe(true)
    expect(pending.map((entry) => entry['coworkerId'])).toEqual(['a', 'b'])
  })
})
