import { createHash } from 'node:crypto'
import path from 'node:path'
import { HumanImRuntime, RoomError } from './host/im/runtime.js'
import { createImRpc, ExtensionRpcError, type RpcPeer } from './host/rpc.js'
import { roomMethods, roomRpc } from './host/roomRpc.js'
import { createImFetch } from './host/fetch.js'
import { createDmAttachmentRoute, createRoomAttachmentRoute } from './host/attachmentRoutes.js'
import { RelaySettings, RelaySettingsError, type RelayCredentials } from './host/relaySettings.js'
import { IdentityBackup, IdentityBackupError } from './host/identityBackup.js'
import {
  DM_DOWNLOAD_PATH,
  DM_UPLOAD_PATH,
  IM_ROUTE,
  ROOM_DOWNLOAD_PATH,
  ROOM_UPLOAD_PATH,
} from './wire.js'

export const name = '@virtualbeings/dsh-plugin-coworker-im'
// `connection.admit` verifies the request through the nested authentication
// service; Cordis requires the caller to inject every service a method reads.
export const inject = ['connection', 'connection.authentication', 'credentials', 'profileContext']

interface PluginContext {
  credentials: RelayCredentials
  profileContext: { dir: string }
  connection: {
    admit(request: Request): { peer: RpcPeer } | { rejection: 401 | 403 }
    fetch: {
      register(route: {
        path: string
        methods: ['POST'] | ['GET']
        requestBody: 'streaming' | 'buffered'
        fetch(request: Request): Promise<Response>
      }): () => Promise<void>
    }
  }
  effect(setup: () => () => Promise<void>, label: string): void
}

export function apply(ctx: PluginContext): void {
  const profile = ctx.profileContext.dir
  if (!path.isAbsolute(profile)) throw new Error('invalid_profile_directory')
  const profileId = createHash('sha256').update(profile).digest('hex')
  const connection = ctx.connection
  const credentials = ctx.credentials
  const credentialKey = `coworker-im/human-${profileId}`
  const databasePath = path.join(profile, 'coworker-im', 'messages.sqlite')
  const backup = new IdentityBackup({ credentials, credentialKey, databasePath })
  const relay = new RelaySettings(credentials, profileId)
  const publicEndpoint = process.env.COWORKER_DSH_IM_ENDPOINT?.trim()
  const portSetting = process.env.COWORKER_DSH_IM_PORT?.trim()
  const port = portSetting ? Number(portSetting) : undefined
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new Error('invalid_im_port')
  }
  const recoveryMode = process.env.COWORKER_DSH_IM_RECOVERY === '1'
  let disposed = false
  let runtime: Promise<HumanImRuntime> | undefined
  const open = () => {
    if (disposed) return Promise.reject(new Error('unavailable'))
    runtime ??= (async () => {
      if (recoveryMode && !(await credentials.readRecord(credentialKey))) {
        throw new IdentityBackupError('human_identity_missing')
      }
      return await HumanImRuntime.start({
        credentials,
        credentialKey,
        databasePath,
        relayPost: relay.post,
        relayStream: relay.stream,
        relayAck: relay.ack,
        hasRelay: relay.hasGrant,
        ...(publicEndpoint ? { publicEndpoint } : {}),
        ...(port === undefined ? {} : { port }),
      })
    })().catch((error: unknown) => {
      runtime = undefined
      throw error
    })
    return runtime
  }
  const admit = (request: Request) => connection.admit(request)
  /**
   * Peer rows combine data owned by the runtime with relay credentials that live
   * in DSH storage. One unreadable credential record degrades its own row and
   * never fails the whole list.
   */
  const enrichPeer = async (peer: Awaited<ReturnType<HumanImRuntime['describePeers']>>[number]) => {
    const multiHop = peer.transport?.mode === 'multi_hop'
    try {
      const { url } = await relay.status(peer.nodeId)
      return {
        ...peer,
        transport: {
          ...peer.transport,
          mode: multiHop ? ('multi_hop' as const) : url ? ('relay' as const) : ('direct' as const),
          relayUrl: url,
        },
      }
    } catch {
      return {
        ...peer,
        transport: {
          ...peer.transport,
          // A corrupt relay grant fails closed (never falls back to direct), so
          // keep multi-hop when routed or report relay mode with relayInvalid.
          mode: multiHop ? ('multi_hop' as const) : ('relay' as const),
          relayInvalid: true,
        },
      }
    }
  }
  const describePeers = async () => {
    const peers = await (await open()).describePeers()
    return Promise.all(peers.map(enrichPeer))
  }
  const addPairing = async (code: string, expectedNodeId?: string, options?: { note?: string }) => {
    const paired = await (await open()).addPairing(code, expectedNodeId, options)
    return await enrichPeer(paired)
  }
  const rpc = createImRpc(
    open,
    async (method, fields) => {
      try {
        if (method === 'identity.backup') return await backup.export(fields.passphrase)
        if (method === 'identity.restore') {
          const result = await backup.restore(fields.bundle, fields.passphrase)
          void open().catch(() => undefined)
          return result
        }
        if (roomMethods.has(method)) return await roomRpc(await open(), method, fields)
        if (method === 'pairInvites.create') {
          const { label, ttlMs, maxUses, mode } = fields
          if (label !== undefined && typeof label !== 'string')
            throw new ExtensionRpcError('invalid_request')
          if (ttlMs !== undefined && typeof ttlMs !== 'number')
            throw new ExtensionRpcError('invalid_request')
          if (maxUses !== undefined && typeof maxUses !== 'number')
            throw new ExtensionRpcError('invalid_request')
          if (mode !== undefined && mode !== 'confirm' && mode !== 'auto_accept')
            throw new ExtensionRpcError('invalid_request')
          return await (
            await open()
          ).createPairInvite({
            ...(label !== undefined ? { label } : {}),
            ...(ttlMs !== undefined ? { ttlMs } : {}),
            ...(maxUses !== undefined ? { maxUses } : {}),
            ...(mode !== undefined ? { mode } : {}),
          })
        }
        if (method === 'pairInvites.list') return (await open()).listPairInvites()
        if (method === 'pairInvites.revoke') {
          const { tokenId } = fields
          if (typeof tokenId !== 'string' || tokenId.length > 64)
            throw new ExtensionRpcError('invalid_request')
          return { revoked: (await open()).revokePairInvite(tokenId) }
        }
        if (method === 'pairRequests.list') return (await open()).listPairRequests()
        if (method === 'pairRequests.respond') {
          const { requestId, decision, reEnable, keepLoopbackEndpoint } = fields
          if (typeof requestId !== 'string' || requestId.length > 128)
            throw new ExtensionRpcError('pair_request_not_found')
          if (decision !== 'accept' && decision !== 'decline')
            throw new ExtensionRpcError('invalid_request')
          if (reEnable !== undefined && typeof reEnable !== 'boolean')
            throw new ExtensionRpcError('invalid_request')
          if (keepLoopbackEndpoint !== undefined && typeof keepLoopbackEndpoint !== 'boolean')
            throw new ExtensionRpcError('invalid_request')
          const outcome = await (
            await open()
          ).respondPairRequest(requestId, decision, {
            ...(reEnable === true ? { reEnable: true } : {}),
            ...(keepLoopbackEndpoint === true ? { keepLoopbackEndpoint: true } : {}),
          })
          return {
            request: outcome.request,
            ...(outcome.peer ? { peer: await enrichPeer(outcome.peer) } : {}),
          }
        }
        if (method === 'resendPairingRequest') {
          const { nodeId } = fields
          if (typeof nodeId !== 'string' || nodeId.length > 64)
            throw new ExtensionRpcError('unknown_peer')
          const updated = await (await open()).resendPairingRequest(nodeId)
          return await enrichPeer(updated)
        }
        if (method === 'probePeer') {
          const { nodeId } = fields
          if (typeof nodeId !== 'string' || nodeId.length > 64)
            throw new ExtensionRpcError('unknown_peer')
          const result = await (await open()).probePeer(nodeId)
          if (result.transportMode !== 'multi_hop') {
            try {
              const { url } = await relay.status(nodeId)
              if (url) return { ...result, transportMode: 'relay' as const }
            } catch {
              return { ...result, transportMode: 'relay' as const }
            }
          }
          return result
        }
        if (method === 'updatePeer') {
          const { nodeId, displayName, enabled, endpoint } = fields
          if (typeof nodeId !== 'string' || nodeId.length > 64)
            throw new ExtensionRpcError('unknown_peer')
          if (displayName !== undefined && displayName !== null && typeof displayName !== 'string')
            throw new ExtensionRpcError('invalid_request')
          if (enabled !== undefined && typeof enabled !== 'boolean')
            throw new ExtensionRpcError('invalid_request')
          if (endpoint !== undefined && (typeof endpoint !== 'string' || endpoint.length > 2048))
            throw new ExtensionRpcError('invalid_endpoint')
          if (displayName === undefined && enabled === undefined && endpoint === undefined)
            throw new ExtensionRpcError('invalid_request')
          const updated = await (
            await open()
          ).updatePeer(nodeId, {
            ...(displayName !== undefined ? { displayName } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(endpoint !== undefined ? { endpoint } : {}),
          })
          return await enrichPeer(updated)
        }
        if (method === 'removePeer') {
          const { nodeId, purgeDmHistory } = fields
          if (typeof nodeId !== 'string' || nodeId.length > 64)
            throw new ExtensionRpcError('unknown_peer')
          if (purgeDmHistory !== undefined && typeof purgeDmHistory !== 'boolean')
            throw new ExtensionRpcError('invalid_request')
          const result = await (
            await open()
          ).removePeer(nodeId, {
            purgeDmHistory: purgeDmHistory === true,
          })
          let removedRelay = false
          try {
            removedRelay = await relay.removeIfPresent(nodeId)
          } catch {
            // The peer is already unbound; a credential read/delete failure must not fail the removal.
          }
          return { ...result, removedRelay }
        }
        if (method === 'outbox.summary') return await (await open()).outboxSummary()
        if (method === 'outbox.flush' || method === 'outbox.dropFailed') {
          const { nodeId } = fields
          if (nodeId !== undefined && typeof nodeId !== 'string')
            throw new ExtensionRpcError('invalid_request')
          if (method === 'outbox.flush') return await (await open()).outboxFlush(nodeId)
          return await (await open()).outboxDropFailed(nodeId)
        }
        if (method === 'relayRoutes.list') return await (await open()).listRelayRoutes()
        if (method === 'relayRoutes.set') {
          const { originNodeId, targetNodeId, nextHopNodeId } = fields
          if (
            typeof originNodeId !== 'string' ||
            typeof targetNodeId !== 'string' ||
            (nextHopNodeId !== null && typeof nextHopNodeId !== 'string')
          ) {
            throw new ExtensionRpcError('invalid_relay_route')
          }
          return await (await open()).setRelayRoute({ originNodeId, targetNodeId, nextHopNodeId })
        }
        if (method === 'network.get') {
          const detectCandidates = fields.detectCandidates !== false
          return await (await open()).getNetworkConfig({ detectCandidates })
        }
        if (method === 'network.update') {
          const { mode, publicEndpoint, port } = fields
          if (
            mode !== undefined &&
            mode !== 'auto' &&
            mode !== 'direct_https' &&
            mode !== 'outbound_only'
          ) {
            throw new ExtensionRpcError('invalid_request')
          }
          if (
            publicEndpoint !== undefined &&
            publicEndpoint !== null &&
            (typeof publicEndpoint !== 'string' || publicEndpoint.length > 2048)
          ) {
            throw new ExtensionRpcError('invalid_endpoint')
          }
          if (
            port !== undefined &&
            port !== null &&
            (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535)
          ) {
            throw new ExtensionRpcError('invalid_request')
          }
          return await (
            await open()
          ).updateNetworkConfig({
            ...(mode !== undefined ? { mode } : {}),
            ...(publicEndpoint !== undefined ? { publicEndpoint } : {}),
            ...(port !== undefined ? { port } : {}),
          })
        }
        if (method === 'network.probeSelf') {
          const { endpoint } = fields
          if (endpoint !== undefined && (typeof endpoint !== 'string' || endpoint.length > 2048)) {
            throw new ExtensionRpcError('invalid_endpoint')
          }
          return await (await open()).probeSelfEndpoint(endpoint)
        }
        if (method === 'pairing.inspect') {
          const { code } = fields
          if (typeof code !== 'string' || code.length > 32_768) {
            throw new ExtensionRpcError('invalid_pairing')
          }
          return await (await open()).inspectPairingCode(code)
        }
        if (method === 'network.diagnose') {
          return await (await open()).diagnose()
        }
        if (['relay.status', 'relay.save', 'relay.remove'].includes(method)) {
          const { nodeId } = fields
          if (
            typeof nodeId !== 'string' ||
            !(await open()).listPeers().some((peer) => peer.nodeId === nodeId)
          )
            throw new ExtensionRpcError('unknown_peer')
          if (method === 'relay.save') {
            const saved = await relay.save(nodeId, fields.url, fields.token)
            await (await open()).syncReverseStreams()
            return saved
          }
          if (method === 'relay.remove') {
            const removed = await relay.remove(nodeId)
            await (await open()).syncReverseStreams()
            return removed
          }
          return await relay.status(nodeId)
        }
        throw new ExtensionRpcError('invalid_request')
      } catch (error) {
        if (
          error instanceof RoomError ||
          error instanceof RelaySettingsError ||
          error instanceof IdentityBackupError
        )
          throw new ExtensionRpcError(error.code)
        throw error
      }
    },
    { listPeers: describePeers, addPairing },
  )
  const routes = [
    connection.fetch.register({
      path: IM_ROUTE,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: createImFetch(admit, rpc),
    }),
  ]
  for (const method of ['POST', 'GET'] as const) {
    routes.push(
      connection.fetch.register({
        path: method === 'POST' ? ROOM_UPLOAD_PATH : ROOM_DOWNLOAD_PATH,
        methods: [method],
        requestBody: method === 'POST' ? 'streaming' : 'buffered',
        fetch: createRoomAttachmentRoute({ method, admit, open }),
      }),
      connection.fetch.register({
        path: method === 'POST' ? DM_UPLOAD_PATH : DM_DOWNLOAD_PATH,
        methods: [method],
        requestBody: method === 'POST' ? 'streaming' : 'buffered',
        fetch: createDmAttachmentRoute({ method, admit, open }),
      }),
    )
  }
  ctx.effect(() => {
    void open().catch(() => undefined)
    return async () => {
      disposed = true
      try {
        if (runtime) await (await runtime.catch(() => undefined))?.close()
      } finally {
        // A rejecting teardown would abort the rest of DSH's uninstall
        // sequence, so closing owned children must never throw.
        await Promise.allSettled(routes.map((unregister) => unregister()))
      }
    }
  }, 'coworker-im: human node')
}
