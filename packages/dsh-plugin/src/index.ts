import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HumanImRuntime, RoomError } from './host/im/runtime.js'
import { createImRpc, ExtensionRpcError, type RpcPeer } from './host/rpc.js'
import {
  LocalPlatformHost,
  platformHooksOf,
  platformOpening,
  type PlatformOpening,
} from './host/platform.js'
import { roomMethods, roomRpc } from './host/roomRpc.js'
import { createImFetch } from './host/fetch.js'
import { createRoomAttachmentRoute } from './host/attachmentRoutes.js'
import { RelaySettings, RelaySettingsError, type RelayCredentials } from './host/relaySettings.js'
import { IdentityBackup, IdentityBackupError } from './host/identityBackup.js'
import { voiceIceServers } from './host/voiceNetwork.js'
import {
  Workbench,
  WorkbenchError,
  type WorkbenchAgents,
  type WorkbenchLlm,
} from './host/workbench/index.js'
import { IM_ROUTE, ROOM_DOWNLOAD_PATH, ROOM_UPLOAD_PATH } from './wire.js'

export const name = '@virtualbeings/dsh-plugin-coworker-im'
export const inject = ['connection', 'credentials', 'profileContext']

interface PluginContext {
  credentials: RelayCredentials
  profileContext: { dir: string }
  get(key: 'llm'): WorkbenchLlm | undefined
  get(key: 'agents'): WorkbenchAgents | undefined
  connection: {
    browserPeer: RpcPeer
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
  // The collaboration platform keeps its own beside the node's messages, and is tied to the node before it starts.
  const platformDirectory = path.join(profile, 'coworker-im', 'platform')
  const platformTether: PlatformOpening = platformOpening()
  let platform: Promise<LocalPlatformHost | undefined> | undefined
  const backup = new IdentityBackup({ credentials, credentialKey, databasePath })
  const relay = new RelaySettings(credentials, profileId)
  const publicEndpoint = process.env.COWORKER_DSH_IM_ENDPOINT?.trim()
  const pluginPackageDir = fileURLToPath(new URL('../', import.meta.url))
  const portSetting = process.env.COWORKER_DSH_IM_PORT?.trim()
  const port = portSetting ? Number(portSetting) : undefined
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new Error('invalid_im_port')
  }
  const recoveryMode = process.env.COWORKER_DSH_IM_RECOVERY === '1'
  const llm = ctx.get('llm')
  const agents = ctx.get('agents')
  let disposed = false
  let runtime: Promise<HumanImRuntime> | undefined
  const open = () => {
    if (disposed) return Promise.reject(new Error('unavailable'))
    runtime ??= (async () => {
      if (recoveryMode && !(await credentials.readRecord(credentialKey))) {
        throw new IdentityBackupError('human_identity_missing')
      }
      const started = await HumanImRuntime.start({
        credentials,
        credentialKey,
        databasePath,
        relayPost: relay.post,
        platform: platformHooksOf(platformTether),
        ...(publicEndpoint ? { publicEndpoint } : {}),
        ...(port === undefined ? {} : { port }),
      })
      // The platform is a guest of the node: should it fail to start, the node carries on without it.
      platform ??= LocalPlatformHost.open({
        node: started.platformNode(),
        opening: platformTether,
        directory: platformDirectory,
      }).catch(() => undefined)
      return started
    })().catch((error: unknown) => {
      runtime = undefined
      throw error
    })
    return runtime
  }
  const workbench = new Workbench({
    profileDirectory: profile,
    credentials,
    openIm: open,
    pluginPackageDir,
    ...(llm ? { llm } : {}),
    ...(agents ? { agents } : {}),
  })
  const browserPeerId = connection.browserPeer.id
  const admit = (request: Request) => connection.admit(request)
  const rpc = createImRpc(browserPeerId, open, async (method, fields, signal, context) => {
    try {
      // The owner's own page asks where the platform is and who it is there; nobody else can reach this.
      if (method === 'platformBootstrap') {
        const host = await platform
        if (!host) throw new ExtensionRpcError('platform_unavailable')
        return host.session(context.origin)
      }
      if (method === 'voice.iceServers')
        return voiceIceServers(process.env.COWORKER_DSH_ICE_SERVERS)
      if (method === 'identity.backup') return await backup.export(fields.passphrase)
      if (method === 'identity.restore') {
        const result = await backup.restore(fields.bundle, fields.passphrase)
        void open().catch(() => undefined)
        return result
      }
      if (method.startsWith('workbench.')) return await workbench.call(method, fields, signal)
      if (roomMethods.has(method)) return await roomRpc(await open(), method, fields)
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
      if (['relay.status', 'relay.save', 'relay.remove'].includes(method)) {
        const { nodeId } = fields
        if (
          typeof nodeId !== 'string' ||
          !(await open()).listPeers().some((peer) => peer.nodeId === nodeId)
        )
          throw new ExtensionRpcError('unknown_peer')
        if (method === 'relay.save') return await relay.save(nodeId, fields.url, fields.token)
        if (method === 'relay.remove') return await relay.remove(nodeId)
        return await relay.status(nodeId)
      }
      throw new ExtensionRpcError('invalid_request')
    } catch (error) {
      if (
        error instanceof WorkbenchError ||
        error instanceof RoomError ||
        error instanceof RelaySettingsError ||
        error instanceof IdentityBackupError
      )
        throw new ExtensionRpcError(error.code)
      throw error
    }
  })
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
        fetch: createRoomAttachmentRoute({ method, browserPeerId, admit, open }),
      }),
    )
  }
  ctx.effect(() => {
    void open().catch(() => undefined)
    return async () => {
      disposed = true
      try {
        // The platform reads the node's Spaces: it goes before they do.
        await (await platform?.catch(() => undefined))?.close().catch(() => undefined)
        if (runtime) await (await runtime.catch(() => undefined))?.close()
      } finally {
        // A rejecting teardown would abort the rest of DSH's uninstall
        // sequence, so closing owned children must never throw.
        await Promise.allSettled([...routes.map((unregister) => unregister()), workbench.close()])
      }
    }
  }, 'coworker-im: human node and workbench')
}
