import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerRecordView } from '../src/client/types.js'
type PeerRecord = PeerRecordView
import {
  HumanIdentityStore,
  HUMAN_IDENTITY_CREDENTIAL_KEY,
} from '../src/host/storage/humanIdentity.js'
import { CrossNodeBridge, type CrossNodeBridgePool } from '../src/host/bridge/crossNodeBridge.js'
import { ProactiveHub, type HubEvent, type ProactiveRoom } from '../src/host/bridge/proactiveHub.js'
import type {
  CoworkerConnectionStatus,
  PairingBundleResult,
  PeerAdminOverview,
  PeerInviteActionResult,
  PeerInvitesResult,
  PeerMutationResult,
} from '../src/host/bridge/connectionPool.js'
import type { DshContext } from '../src/host/dsh/types.js'
import type { ConnectionPool } from '../src/host/bridge/connectionPool.js'
import { createRpcHandler, type RpcDependencies } from '../src/host/rpc/endpoints.js'
import { normalizeConfig } from '../src/host/config.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
  vi.restoreAllMocks()
})

function tempHome(prefix: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function credentialsContext(): {
  ctx: DshContext
  records: Map<string, unknown>
} {
  const records = new Map<string, unknown>()
  const services: Record<string, unknown> = {
    credentials: {
      readRecord: async (key: string) => records.get(key),
      modifyRecord: async (key: string, mutate: (current: unknown) => Promise<unknown>) => {
        const next = await mutate(records.get(key))
        records.set(key, next)
        return next
      },
      deleteRecord: async (key: string) => {
        records.delete(key)
      },
    },
  }
  return {
    ctx: {
      get: <T = unknown>(name: string): T | undefined => services[name] as T | undefined,
      effect: () => () => {},
      inject: () => () => {},
      on: () => () => {},
    } as unknown as DshContext,
    records,
  }
}

function fileContext(): DshContext {
  const services: Record<string, unknown> = {}
  return {
    get: <T = unknown>(name: string): T | undefined => services[name] as T | undefined,
    effect: () => () => {},
    inject: () => () => {},
    on: () => () => {},
  } as unknown as DshContext
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

describe('human Ed25519 identity', () => {
  it('generates a key in DSH credentials and keeps every public projection private-key-free', async () => {
    const root = tempHome('coworker-human-id-')
    const { ctx, records } = credentialsContext()
    const store = new HumanIdentityStore({
      ctx,
      dshHome: root,
      now: () => new Date('2026-02-01T00:00:00.000Z'),
    })
    const info = await store.initialize()
    expect(info.identityId).toMatch(/^cw_[A-Za-z0-9_-]{16}$/)
    expect(info.credentialKind).toBe('local_key')
    expect(info.storageBackend).toBe('dsh_credentials')
    expect(info.createdAt).toBe('2026-02-01T00:00:00.000Z')
    expect(JSON.stringify(info)).not.toContain('PRIVATE KEY')
    expect(JSON.stringify(info)).not.toContain('privateKeyPem')

    const credential = recordOf(records.get(HUMAN_IDENTITY_CREDENTIAL_KEY))
    expect(credential['kind']).toBe('grant')
    const payload = recordOf(credential['payload'])
    expect(payload['identityId']).toBe(info.identityId)
    expect(payload['publicKey']).toBe(info.publicKey)
    expect(String(payload['privateKeyPem'])).toContain('BEGIN PRIVATE KEY')
    expect(String(payload['privateKeyPem'])).not.toBe('')

    const publicPath = path.join(root, 'coworker', 'identity', 'public.json')
    expect(existsSync(publicPath)).toBe(true)
    const publicRecord = JSON.parse(readFileSync(publicPath, 'utf8')) as Record<string, unknown>
    expect(publicRecord).toEqual({
      kind: 'human',
      identity_id: info.identityId,
      public_key: info.publicKey,
      created_at: info.createdAt,
    })
    // The fallback key file stays absent while Credentials is available.
    expect(existsSync(store.fallbackPrivateKeyPath)).toBe(false)

    const provider = store.credentialProvider()
    expect(provider.kind).toBe('local_key')
    expect(await provider.getIdentityId()).toBe(info.identityId)
    expect(typeof (await provider.signChallenge?.(Buffer.from('challenge')))).toBe('string')
  })

  it('does not generate or overwrite an identity when Credentials reads fail', async () => {
    const root = tempHome('coworker-human-credential-read-failure-')
    const { ctx, records } = credentialsContext()
    const original = await new HumanIdentityStore({ ctx, dshHome: root }).initialize()
    const stored = records.get(HUMAN_IDENTITY_CREDENTIAL_KEY)
    const credentialFailure = new Error('credentials temporarily unavailable')
    ;(ctx as unknown as { get: (name: string) => unknown }).get = (name: string) =>
      name === 'credentials'
        ? {
            readRecord: async () => {
              throw credentialFailure
            },
            modifyRecord: async () => {
              throw new Error('must not overwrite an unreadable identity')
            },
          }
        : undefined

    const retry = new HumanIdentityStore({ ctx, dshHome: root })
    await expect(retry.initialize()).rejects.toThrow(/Unable to read the stored human identity/)
    expect(records.get(HUMAN_IDENTITY_CREDENTIAL_KEY)).toBe(stored)
    expect(existsSync(retry.fallbackPrivateKeyPath)).toBe(false)

    ;(ctx as unknown as { get: (name: string) => unknown }).get = (name: string) =>
      name === 'credentials'
        ? {
            readRecord: async (key: string) => records.get(key),
            modifyRecord: async (key: string, mutate: (current: unknown) => Promise<unknown>) => {
              const next = await mutate(records.get(key))
              records.set(key, next)
              return next
            },
          }
        : undefined
    const recovered = await new HumanIdentityStore({ ctx, dshHome: root }).initialize()
    expect(recovered.identityId).toBe(original.identityId)
    expect(recovered.publicKey).toBe(original.publicKey)
  })

  it('is physically and cryptographically separate from a local CoWorker identity', async () => {
    const root = tempHome('coworker-human-isolation-')
    const { ctx } = credentialsContext()
    const store = new HumanIdentityStore({ ctx, dshHome: root })
    const human = await store.initialize()

    const localDataDir = path.join(root, 'coworker', 'local', 'beta')
    const local = {
      node_id: 'cw_localidentity000',
      directory: path.join(localDataDir, 'identity'),
    }
    expect(local.node_id).not.toBe(human.identityId)
    expect(local.directory).toBe(path.join(localDataDir, 'identity'))
    expect(local.directory).not.toBe(store.identityDirectory)
    expect(path.resolve(store.identityDirectory)).not.toContain(
      `${path.sep}coworker${path.sep}local${path.sep}`,
    )
    expect(existsSync(path.join(local.directory, 'human.key'))).toBe(false)
    expect(existsSync(path.join(local.directory, 'public.json'))).toBe(false)
  })

  it('round-trips an encrypted export, rejects a wrong passphrase, and supports the file fallback', async () => {
    const sourceRoot = tempHome('coworker-human-export-')
    const { ctx } = credentialsContext()
    const source = new HumanIdentityStore({ ctx, dshHome: sourceRoot })
    const sourceInfo = await source.initialize()
    const exported = source.exportEncrypted('correct horse battery staple')
    expect(exported.bundle.startsWith('coworker-id:v1:')).toBe(true)
    expect(exported.identityId).toBe(sourceInfo.identityId)
    expect(exported.publicKey).toBe(sourceInfo.publicKey)
    expect(() => source.exportEncrypted('')).toThrow()

    const localOnlyRoot = tempHome('coworker-human-import-file-')
    const localOnly = new HumanIdentityStore({
      ctx: fileContext(),
      dshHome: localOnlyRoot,
    })
    const created = await localOnly.initialize()
    expect(created.storageBackend).toBe('file')
    expect(existsSync(localOnly.fallbackPrivateKeyPath)).toBe(true)
    const publicRecord = JSON.parse(
      readFileSync(path.join(localOnlyRoot, 'coworker', 'identity', 'public.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(publicRecord['kind']).toBe('human')
    expect(publicRecord['identity_id']).toBe(created.identityId)

    await expect(localOnly.importEncrypted(exported.bundle, 'wrong passphrase')).rejects.toThrow()

    const imported = await localOnly.importEncrypted(
      exported.bundle,
      'correct horse battery staple',
    )
    expect(imported.identityId).toBe(sourceInfo.identityId)
    expect(imported.publicKey).toBe(sourceInfo.publicKey)
    expect(imported.storageBackend).toBe('file')
    expect(JSON.stringify(imported)).not.toContain('PRIVATE KEY')
    expect(readFileSync(localOnly.fallbackPrivateKeyPath, 'utf8')).toContain('BEGIN PRIVATE KEY')

    // A second export from the imported store decrypts to the same identity.
    const reExported = localOnly.exportEncrypted('another passphrase')
    const otherRoot = tempHome('coworker-human-reimport-')
    const { ctx: otherCtx } = credentialsContext()
    const other = new HumanIdentityStore({ ctx: otherCtx, dshHome: otherRoot })
    const reimported = await other.importEncrypted(reExported.bundle, 'another passphrase')
    expect(reimported.identityId).toBe(sourceInfo.identityId)
    expect(reimported.storageBackend).toBe('dsh_credentials')
  })
})

function statusFor(id: string, nodeId: string | null, online = true): CoworkerConnectionStatus {
  return {
    id,
    displayName: id === 'a' ? 'Alpha' : 'Beta',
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

function peerRecord(nodeId: string, displayName: string): PeerRecord {
  return {
    node_id: nodeId,
    kind: 'coworker',
    display_name: displayName,
    card: {
      name: displayName,
      description: '',
      version: '0.0.0',
      url: '',
      protocolVersion: '0.3.0',
      defaultInputModes: [],
      defaultOutputModes: [],
      capabilities: {
        streaming: true,
        pushNotifications: false,
        stateTransitionHistory: false,
      },
      skills: [],
    },
    endpoints: { direct_urls: [] },
    enabled: true,
    allow_auto_join_rooms: true,
    exposed_sprites: 'none',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

class FakePool implements CrossNodeBridgePool {
  readonly statuses: CoworkerConnectionStatus[] = [
    statusFor('a', 'cw_aaaaaaaaaaaaaaaa'),
    statusFor('b', 'cw_bbbbbbbbbbbbbbbb'),
  ]

  readonly rosters = new Map<string, PeerRecord[]>()
  readonly invites = new Map<string, Array<Record<string, unknown>>>()
  readonly settings = new Map<string, Record<string, unknown>>()
  readonly sent: Array<{
    target: string
    input: { remoteActor: string; prompt: string; senderName: string; conversationId: string }
  }> = []
  readonly posts: Array<{
    host: string
    roomId: string
    input: {
      senderId: string
      senderName: string
      content: string
      originNodeId: string
      originActor: string
      bridgeEventId: string
    }
  }> = []
  reply: string | null = 'reply from Beta'
  adminAuthorized = true

  list(): CoworkerConnectionStatus[] {
    return [...this.statuses]
  }

  statusOf(id: string): CoworkerConnectionStatus | null {
    return this.statuses.find((status) => status.id === id) ?? null
  }

  private nodeOf(id: string): string | null {
    return this.statuses.find((status) => status.id === id)?.nodeId ?? null
  }

  private coworkerOf(nodeId: string): string | null {
    return this.statuses.find((status) => status.nodeId === nodeId)?.id ?? null
  }

  async getPeerAdminOverview(id: string): Promise<PeerAdminOverview> {
    const nodeId = this.nodeOf(id)
    return {
      supported: true,
      adminAuthorized: this.adminAuthorized,
      node_id: nodeId,
      settings: this.adminAuthorized
        ? { public_card_enabled: false, default_exposed_sprites: 'none' }
        : null,
      peers: this.adminAuthorized ? [...(this.rosters.get(id) ?? [])] : [],
      invites: [...(this.invites.get(id) ?? [])] as never,
    }
  }

  async getPairingBundle(id: string): Promise<PairingBundleResult> {
    const nodeId = this.nodeOf(id)
    return {
      bundle: `bundle:${nodeId ?? id}`,
      card: nodeId
        ? ({
            name: id,
            description: '',
            version: '0.0.0',
            url: '',
            protocolVersion: '0.3.0',
            defaultInputModes: [],
            defaultOutputModes: [],
            capabilities: {
              streaming: true,
              pushNotifications: false,
              stateTransitionHistory: false,
            },
            skills: [],
          } as never)
        : null,
      nodeId,
    }
  }

  async upsertPeer(
    id: string,
    input: {
      cardOrBundle: string | Record<string, unknown>
      displayName?: string
    },
  ): Promise<PeerMutationResult> {
    const value = String(input.cardOrBundle)
    const nodeId = value.startsWith('bundle:') ? value.slice('bundle:'.length) : value
    const owner = this.coworkerOf(nodeId)
    const peer = peerRecord(nodeId, input.displayName ?? owner ?? nodeId)
    const roster = this.rosters.get(id) ?? []
    this.rosters.set(id, [...roster.filter((entry) => entry.node_id !== nodeId), peer])
    return { supported: true, peer: peer as unknown as Record<string, unknown> }
  }

  async removePeer(id: string, peerNodeId: string): Promise<{ deleted: boolean; node_id: string }> {
    const roster = this.rosters.get(id) ?? []
    if (!roster.some((peer) => peer.node_id === peerNodeId)) {
      throw Object.assign(new Error('peer not found'), { status: 404 })
    }
    this.rosters.set(
      id,
      roster.filter((peer) => peer.node_id !== peerNodeId),
    )
    return { deleted: true, node_id: peerNodeId }
  }

  async updatePeer(
    id: string,
    peerNodeId: string,
    patch: {
      enabled?: boolean
      display_name?: string
      exposed_sprites?: 'all' | 'none' | string[]
      allow_auto_join_rooms?: boolean
      auth_token?: string | null
    },
  ): Promise<PeerMutationResult> {
    const roster = this.rosters.get(id) ?? []
    const index = roster.findIndex((peer) => peer.node_id === peerNodeId)
    if (index < 0) throw Object.assign(new Error('peer not found'), { status: 404 })
    const current = roster[index]!
    const next: PeerRecord = {
      ...current,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.display_name !== undefined ? { display_name: patch.display_name } : {}),
      ...(patch.exposed_sprites !== undefined ? { exposed_sprites: patch.exposed_sprites } : {}),
      ...(patch.allow_auto_join_rooms !== undefined
        ? { allow_auto_join_rooms: patch.allow_auto_join_rooms }
        : {}),
      ...(patch.auth_token !== undefined ? { auth_token: patch.auth_token ?? undefined } : {}),
    }
    roster[index] = next
    this.rosters.set(id, roster)
    return { supported: true, peer: next as unknown as Record<string, unknown> }
  }

  async updatePeerSettings(
    id: string,
    patch: { public_card_enabled?: boolean; default_exposed_sprites?: 'all' | 'none' | string[] },
  ): Promise<{
    settings: {
      public_card_enabled: boolean
      default_exposed_sprites: 'all' | 'none' | string[]
    }
  }> {
    const stored = this.settings.get(id) ?? {}
    const current = {
      public_card_enabled: patch.public_card_enabled ?? stored['public_card_enabled'] === true,
      default_exposed_sprites:
        patch.default_exposed_sprites ??
        (stored['default_exposed_sprites'] as 'all' | 'none' | string[] | undefined) ??
        'none',
    }
    this.settings.set(id, current)
    return { settings: current }
  }

  async listInvites(id: string): Promise<PeerInvitesResult> {
    return {
      supported: true,
      invites: [...(this.invites.get(id) ?? [])] as never,
    }
  }

  async acceptInvite(id: string, inviteId: string): Promise<PeerInviteActionResult> {
    return { supported: true, invite: { invite_id: inviteId, coworkerId: id } }
  }

  async declineInvite(id: string, inviteId: string): Promise<PeerInviteActionResult> {
    return { supported: true, invite: { invite_id: inviteId, coworkerId: id } }
  }

  async sendRoomMemberDm(
    id: string,
    roomId: string,
    input: { targetMemberId: string; content: string },
  ): Promise<Record<string, unknown>> {
    return { delivered: true, coworkerId: id, roomId, target: input.targetMemberId }
  }

  async sprites(_id: string): Promise<readonly Record<string, unknown>[]> {
    return []
  }

  async listRooms(_id: string): Promise<readonly Record<string, unknown>[]> {
    return []
  }

  async sendBridgedPrompt(
    targetCoworkerId: string,
    input: { remoteActor: string; prompt: string; senderName: string; conversationId: string },
  ): Promise<string | null> {
    this.sent.push({ target: targetCoworkerId, input })
    return this.reply
  }

  async postBridgedRoomReply(
    hostCoworkerId: string,
    roomId: string,
    input: {
      senderId: string
      senderName: string
      content: string
      originNodeId: string
      originActor: string
      bridgeEventId: string
    },
  ): Promise<Record<string, unknown>> {
    this.posts.push({ host: hostCoworkerId, roomId, input })
    return { message: { message_id: `bridged-${this.posts.length}` } }
  }
}

function federationRoom(): ProactiveRoom {
  return {
    id: 'room-1',
    name: 'Federation room',
    description: '',
    members: [
      { id: 'user', kind: 'user', display_name: 'Alice', role: 'owner' },
      { id: 'main@coworker-b', kind: 'main', display_name: 'Alpha main', role: 'member' },
      {
        id: 'main@cw_bbbbbbbbbbbbbbbb',
        kind: 'peer',
        display_name: 'Beta main',
        node_id: 'cw_bbbbbbbbbbbbbbbb',
        remote_actor: 'main',
        attention_mode: 'mention_or_badge',
        role: 'member',
      },
    ],
    defaultUnmentionedPolicy: 'member_modes',
    maxAutoHops: 4,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function roomPayload(
  room: ProactiveRoom,
  overrides: {
    eventId?: string
    content?: string
    mentions?: string[]
    extra?: Record<string, unknown>
  } = {},
): Record<string, unknown> {
  return {
    type: 'room.message',
    data: {
      room,
      message: {
        message_id: overrides.eventId ?? 'm1',
        event_id: overrides.eventId ?? 'm1',
        speaker_kind: 'main',
        speaker_id: 'main',
        speaker_name: 'Alpha',
        content: overrides.content ?? '@Beta main please review the room',
        created_at: '2026-01-01T00:00:02.000Z',
        attachments: [],
        extra: overrides.extra ?? {},
      },
      mentions: overrides.mentions ?? ['main@cw_bbbbbbbbbbbbbbbb'],
    },
  }
}

describe('cross-node bridge', () => {
  it('reports dsh_bridged for a room with an unpaired online CoWorker member', async () => {
    const pool = new FakePool()
    const hub = new ProactiveHub()
    const bridge = new CrossNodeBridge({ pool, hub })
    cleanups.push(() => bridge.dispose())
    await bridge.refreshPeersCache()

    const status = bridge.roomFederationStatus('a', federationRoom())
    expect(status.mode).toBe('dsh_bridged')
    expect(status.hostNodeId).toBe('cw_aaaaaaaaaaaaaaaa')
    expect(status.remoteNodes).toHaveLength(1)
    expect(status.remoteNodes[0]).toMatchObject({
      nodeId: 'cw_bbbbbbbbbbbbbbbb',
      coworkerId: 'b',
      connectedInDsh: true,
      directPaired: false,
      kind: 'coworker',
    })
    expect(status.unpairedCoworkerIds).toEqual(['b'])
    expect(bridge.roomFederationStatus('a', { ...federationRoom(), members: [] }).mode).toBe(
      'local_only',
    )
  })

  it('bridges a triggering turn once, posts the reply back with bridged_by_dsh metadata, and dedupes replays', async () => {
    const pool = new FakePool()
    const hub = new ProactiveHub()
    const bridge = new CrossNodeBridge({ pool, hub })
    cleanups.push(() => bridge.dispose())
    await bridge.refreshPeersCache()
    const room = federationRoom()

    await hub.ingest('a', roomPayload(room, { eventId: 'event-1' }))
    await bridge.whenIdle()

    expect(pool.sent).toHaveLength(1)
    expect(pool.sent[0]).toMatchObject({
      target: 'b',
      input: {
        remoteActor: 'main',
        senderName: 'Alpha',
        conversationId: 'dsh-bridge:a:room-1:main@cw_bbbbbbbbbbbbbbbb',
      },
    })
    expect(pool.sent[0]?.input.prompt).toContain('please review')
    expect(pool.posts).toHaveLength(1)
    expect(pool.posts[0]).toMatchObject({
      host: 'a',
      roomId: 'room-1',
      input: {
        senderId: 'main@cw_bbbbbbbbbbbbbbbb',
        senderName: 'Beta main',
        content: 'reply from Beta',
        originNodeId: 'cw_bbbbbbbbbbbbbbbb',
        originActor: 'main',
        bridgeEventId: 'event-1',
      },
    })

    // The same event replayed by SSE must not bridge a second time.
    await hub.ingest('a', roomPayload(room, { eventId: 'event-1' }))
    await bridge.whenIdle()
    expect(pool.sent).toHaveLength(1)
    expect(pool.posts).toHaveLength(1)

    // A message that already came through a bridge is never re-bridged.
    await hub.ingest(
      'a',
      roomPayload(room, {
        eventId: 'event-2',
        content: '@Beta main ping',
        extra: { bridged_by_dsh: true, origin_node_id: 'cw_bbbbbbbbbbbbbbbb' },
      }),
    )
    await bridge.whenIdle()
    expect(pool.sent).toHaveLength(1)
  })

  it('does not wake a duplicate-named remote peer when host main is explicitly mentioned, and routes async dsh-bridge replies back to the room without DM leakage', async () => {
    const pool = new FakePool()
    pool.reply = null
    const hub = new ProactiveHub()
    const bridge = new CrossNodeBridge({ pool, hub })
    cleanups.push(() => bridge.dispose())
    await bridge.refreshPeersCache()
    const duplicateRoom = {
      ...federationRoom(),
      id: 'room-dup',
      name: 'Dup Room',
      members: [
        { id: 'user', kind: 'user', display_name: 'Owner', role: 'owner' },
        { id: 'main', kind: 'main', display_name: '搭档', role: 'member' },
        {
          id: 'main@cw_bbbbbbbbbbbbbbbb',
          kind: 'peer',
          node_id: 'cw_bbbbbbbbbbbbbbbb',
          remote_actor: 'main',
          display_name: '搭档',
          attention_mode: 'mention_only',
          role: 'member',
        },
      ],
    }

    // Explicit mention of host `main` with `@搭档` text must NOT wake remote `main@cw_b`.
    await hub.ingest(
      'a',
      roomPayload(duplicateRoom, {
        eventId: 'dup-local-only',
        content: '@搭档 only host please',
        mentions: ['main'],
      }),
    )
    await bridge.whenIdle()
    expect(pool.sent).toHaveLength(0)

    // Explicit mention of remote `main@cw_b` triggers B, and an async SSE
    // outbound frame carrying `dsh-bridge:...` is routed straight to host A's
    // room without ever entering B's DM messages or unread counters.
    await hub.ingest(
      'a',
      roomPayload(duplicateRoom, {
        eventId: 'dup-remote-only',
        content: '@搭档 remote please',
        mentions: ['main@cw_bbbbbbbbbbbbbbbb'],
      }),
    )
    await bridge.whenIdle()
    expect(pool.sent).toHaveLength(1)
    const convId = pool.sent[0]!.input.conversationId
    expect(convId).toBe('dsh-bridge:a:room-dup:main@cw_bbbbbbbbbbbbbbbb')

    const dmEvents: unknown[] = []
    hub.subscribe((event) => {
      if (event.type === 'coworker.message' || event.type === 'coworker.notify') {
        dmEvents.push(event)
      }
    })
    await hub.ingest('b', {
      type: 'chat.reply',
      actor: 'main',
      conversation_id: convId,
      content: 'async reply from Beta',
    })
    await bridge.whenIdle()
    expect(dmEvents).toHaveLength(0)
    expect(hub.messages('b', 'main')).toHaveLength(0)
    expect(hub.messages('b', convId)).toHaveLength(0)
    expect(pool.posts).toHaveLength(1)
    expect(pool.posts[0]).toMatchObject({
      host: 'a',
      roomId: 'room-dup',
      input: {
        senderId: 'main@cw_bbbbbbbbbbbbbbbb',
        content: 'async reply from Beta',
        bridgeEventId: 'dup-remote-only',
      },
    })
  })

  it('bridges a replay after the host node ID becomes available', async () => {
    const pool = new FakePool()
    pool.statuses[0] = statusFor('a', null)
    const hub = new ProactiveHub()
    const bridge = new CrossNodeBridge({ pool, hub })
    cleanups.push(() => bridge.dispose())
    const payload = roomPayload(federationRoom(), { eventId: 'replayed-turn' })

    await hub.ingest('a', payload)
    await bridge.whenIdle()
    expect(pool.sent).toHaveLength(0)
    expect(pool.posts).toHaveLength(0)

    pool.statuses[0] = statusFor('a', 'cw_aaaaaaaaaaaaaaaa')
    await hub.ingest('a', payload)
    await bridge.whenIdle()
    expect(pool.sent.map(({ target }) => target)).toEqual(['b'])
    expect(pool.posts.map(({ input }) => input.bridgeEventId)).toEqual(['replayed-turn'])
  })

  it('pairs both sides in one click, switches the room to direct_peer, and stops bridging', async () => {
    const pool = new FakePool()
    const hub = new ProactiveHub()
    const bridge = new CrossNodeBridge({ pool, hub })
    cleanups.push(() => bridge.dispose())
    await bridge.refreshPeersCache()
    const events: HubEvent[] = []
    hub.subscribe((event) => events.push(event))

    await bridge.pairCoworkers('a', 'b')
    expect(pool.rosters.get('a')?.map((peer) => peer.node_id)).toEqual(['cw_bbbbbbbbbbbbbbbb'])
    expect(pool.rosters.get('b')?.map((peer) => peer.node_id)).toEqual(['cw_aaaaaaaaaaaaaaaa'])
    const paired = bridge.roomFederationStatus('a', federationRoom())
    expect(paired.mode).toBe('direct_peer')
    expect(paired.unpairedCoworkerIds).toEqual([])
    expect(
      events.some(
        (event) =>
          event.type === 'coworker.peers.updated' &&
          event.data.reason === 'paired' &&
          event.data.coworkerIds?.includes('a'),
      ),
    ).toBe(true)

    const room = federationRoom()
    await hub.ingest('a', roomPayload(room, { eventId: 'direct-1', content: '@Beta main hi' }))
    await bridge.whenIdle()
    expect(pool.sent).toHaveLength(0)

    await bridge.unpairCoworkers('a', 'b')
    expect(pool.rosters.get('a') ?? []).toHaveLength(0)
    expect(pool.rosters.get('b') ?? []).toHaveLength(0)
    const unpaired = bridge.roomFederationStatus('a', federationRoom())
    expect(unpaired.mode).toBe('dsh_bridged')
    expect(unpaired.unpairedCoworkerIds).toEqual(['b'])

    await hub.ingest('a', roomPayload(room, { eventId: 'bridge-again', content: '@Beta main hi' }))
    await bridge.whenIdle()
    expect(pool.sent).toHaveLength(1)
  })
})

describe('Phase 2-2 RPC endpoints', () => {
  function rpcHarness(): {
    handler: ReturnType<typeof createRpcHandler>
    pool: FakePool
    hub: ProactiveHub
    store: HumanIdentityStore
    records: Map<string, unknown>
  } {
    const root = tempHome('coworker-peer-rpc-')
    const { ctx, records } = credentialsContext()
    const store = new HumanIdentityStore({ ctx, dshHome: root })
    const pool = new FakePool()
    const hub = new ProactiveHub()
    const bridge = new CrossNodeBridge({ pool, hub })
    const deps: RpcDependencies = {
      ctx,
      getConfig: () => normalizeConfig({ dshHome: root, coworkers: [] }),
      pool: pool as unknown as ConnectionPool,
      hub,
      orchestrator: {
        capabilities: async () => ({ presets: [], subagents: [] }),
      } as unknown as RpcDependencies['orchestrator'],
      tokenConfigured: () => true,
      adminTokenConfigured: () => true,
      saveConfig: async () => ({ persisted: true, restartRequired: false }),
      saveToken: async () => undefined,
      humanIdentity: store,
      crossNodeBridge: bridge,
    }
    cleanups.push(() => bridge.dispose())
    return { handler: createRpcHandler(deps), pool, hub, store, records }
  }

  async function initialize(harness: ReturnType<typeof rpcHarness>): Promise<void> {
    await harness.store.initialize()
    await harness.handler('identity.info', {}, new AbortController().signal)
  }

  it('exposes identity.info/export/import without leaking the private key', async () => {
    const harness = rpcHarness()
    await initialize(harness)
    const info = await harness.handler('identity.info', {}, new AbortController().signal)
    expect(info.ok).toBe(true)
    if (!info.ok) throw new Error(info.error.message)
    const value = recordOf(info.value)
    expect(String(value['identityId'])).toMatch(/^cw_/)
    expect(JSON.stringify(info.value)).not.toContain('PRIVATE KEY')
    expect(value['storageBackend']).toBe('dsh_credentials')

    const missingPassphrase = await harness.handler(
      'identity.export',
      { passphrase: '' },
      new AbortController().signal,
    )
    expect(missingPassphrase.ok).toBe(false)
    if (!missingPassphrase.ok) {
      expect(missingPassphrase.error.code).toBe('coworker/identity_invalid')
    }

    const exported = await harness.handler(
      'identity.export',
      { passphrase: 'sync-passphrase' },
      new AbortController().signal,
    )
    expect(exported.ok).toBe(true)
    if (!exported.ok) throw new Error(exported.error.message)
    const exportValue = recordOf(exported.value)
    expect(String(exportValue['bundle'])).toMatch(/^coworker-id:v1:/)
    expect(JSON.stringify(exported.value)).not.toContain('PRIVATE KEY')

    const otherRoot = tempHome('coworker-peer-rpc-import-')
    const other = new HumanIdentityStore({ ctx: credentialsContext().ctx, dshHome: otherRoot })
    await other.initialize()
    const imported = await harness.handler(
      'identity.import',
      {
        bundle: exportValue['bundle'],
        passphrase: 'sync-passphrase',
      },
      new AbortController().signal,
    )
    // Importing into the same store is idempotent and returns the public view.
    expect(imported.ok).toBe(true)
    if (!imported.ok) throw new Error(imported.error.message)
    expect(recordOf(imported.value)['identityId']).toBe(value['identityId'])

    const wrong = await harness.handler(
      'identity.import',
      { bundle: exportValue['bundle'], passphrase: 'wrong' },
      new AbortController().signal,
    )
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.error.code).toBe('coworker/identity_invalid')
  })

  it('serves peers.overview/card/pair/unpair and the peer CRUD endpoints', async () => {
    const harness = rpcHarness()
    await initialize(harness)
    const room = federationRoom()
    harness.hub.ingestRooms('a', [room])

    const overview = await harness.handler('peers.overview', {}, new AbortController().signal)
    expect(overview.ok).toBe(true)
    if (!overview.ok) throw new Error(overview.error.message)
    const overviewValue = recordOf(overview.value)
    const coworkers = overviewValue['coworkers'] as Array<Record<string, unknown>>
    expect(coworkers).toHaveLength(2)
    expect(coworkers.find((item) => item['coworkerId'] === 'a')?.['nodeId']).toBe(
      'cw_aaaaaaaaaaaaaaaa',
    )
    expect(recordOf(overviewValue['roomFederation'])['a::room:room-1']).toMatchObject({
      mode: 'dsh_bridged',
      unpairedCoworkerIds: ['b'],
    })

    const card = await harness.handler(
      'peers.card',
      { coworkerId: 'b' },
      new AbortController().signal,
    )
    expect(card.ok).toBe(true)
    if (!card.ok) throw new Error(card.error.message)
    expect(recordOf(card.value)['bundle']).toBe('bundle:cw_bbbbbbbbbbbbbbbb')

    const paired = await harness.handler(
      'peers.pairCoworkers',
      { coworkerAId: 'a', coworkerBId: 'b' },
      new AbortController().signal,
    )
    expect(paired.ok).toBe(true)
    if (!paired.ok) throw new Error(paired.error.message)
    expect(recordOf(recordOf(paired.value)['roomFederation'])['a::room:room-1']).toMatchObject({
      mode: 'direct_peer',
      unpairedCoworkerIds: [],
    })

    const unpaired = await harness.handler(
      'peers.unpairCoworkers',
      { coworkerAId: 'a', coworkerBId: 'b' },
      new AbortController().signal,
    )
    expect(unpaired.ok).toBe(true)

    const added = await harness.handler(
      'peers.add',
      {
        coworkerId: 'a',
        cardOrBundle: 'bundle:cw_bbbbbbbbbbbbbbbb',
        displayName: 'Beta remark',
        allowAutoJoinRooms: true,
      },
      new AbortController().signal,
    )
    expect(added.ok).toBe(true)
    expect(harness.pool.rosters.get('a')).toHaveLength(1)

    const updated = await harness.handler(
      'peers.update',
      {
        coworkerId: 'a',
        peerNodeId: 'cw_bbbbbbbbbbbbbbbb',
        enabled: false,
        displayName: 'Beta new',
      },
      new AbortController().signal,
    )
    expect(updated.ok).toBe(true)

    const settings = await harness.handler(
      'peers.updateSettings',
      { coworkerId: 'a', publicCardEnabled: true, defaultExposedSprites: 'all' },
      new AbortController().signal,
    )
    expect(settings.ok).toBe(true)
    if (!settings.ok) throw new Error(settings.error.message)
    expect(recordOf(settings.value)['settings']).toBeTruthy()

    const removed = await harness.handler(
      'peers.remove',
      { coworkerId: 'a', peerNodeId: 'cw_bbbbbbbbbbbbbbbb' },
      new AbortController().signal,
    )
    expect(removed.ok).toBe(true)
    expect(harness.pool.rosters.get('a') ?? []).toHaveLength(0)
  })

  it('lists, accepts, and declines invites and relays a member DM', async () => {
    const harness = rpcHarness()
    await initialize(harness)
    harness.pool.invites.set('a', [
      {
        invite_id: 'inv_1',
        room_id: 'remote-room',
        room_name: 'Remote room',
        inviter_name: 'Beta',
        status: 'pending',
      },
    ])
    const listed = await harness.handler(
      'invites.list',
      { coworkerId: 'a' },
      new AbortController().signal,
    )
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error(listed.error.message)
    const rows = recordOf(listed.value)['invites'] as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.['coworkerId']).toBe('a')

    const accepted = await harness.handler(
      'invites.accept',
      { coworkerId: 'a', inviteId: 'inv_1' },
      new AbortController().signal,
    )
    expect(accepted.ok).toBe(true)
    const declined = await harness.handler(
      'invites.decline',
      { coworkerId: 'a', inviteId: 'inv_2' },
      new AbortController().signal,
    )
    expect(declined.ok).toBe(true)

    ;(harness.pool as unknown as Record<string, unknown>)['sendRoomMemberDm'] = async () => ({
      delivered: true,
    })
    const dm = await harness.handler(
      'rooms.memberDm',
      {
        coworkerId: 'a',
        roomId: 'room-1',
        targetMemberId: 'main@cw_bbbbbbbbbbbbbbbb',
        content: 'hello',
      },
      new AbortController().signal,
    )
    expect(dm.ok).toBe(true)
    if (!dm.ok) throw new Error(dm.error.message)
    expect(recordOf(dm.value)['delivered']).toBe(true)
  })
})
