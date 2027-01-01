import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { ATTENTION_SERVICE } from '@coworker/core'
import { createImRuntime, type ImRuntime } from '@coworker/im-runtime'
import { I18N_SERVICE, tr } from '@coworker/i18n'
import {
  type ChannelAdapter,
  type ChannelDescriptor,
  CHANNEL_SERVICE,
  type ChannelRuntimeContext,
} from '@coworker/channel-contracts'
import {
  PLUGIN_API_VERSION,
  defineServiceToken,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  NODE_HOST_ENV_SERVICE,
  PUBLIC_HTTP_SERVICE,
  RELAY_STATUS_SERVICE,
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  SERVER_RUNTIME_INFO_SERVICE,
  STATUS_FIELDS_EXTENSION_POINT,
  TUNNEL_STATUS_SERVICE,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
  type NetworkEndpointCandidate,
} from '@coworker/server-contracts'
import { ImAttentionBridge } from './attentionBridge.js'
import { ImToolService, isImDestination, type ImTrafficEvent } from './imTools.js'
import { ackImFramesRequest, receiveImFrameRequest, streamImFramesRequest } from './imRoutes.js'
import { registerImAdminRoutes } from './imAdminRoutes.js'
import { IM_I18N_NAMESPACE, IM_RUNTIME_LOCALES } from './i18n.js'

export const IM_PLUGIN_ID = 'builtin:im'
export const IM_RUNTIME_SERVICE = defineServiceToken<ImRuntime>('builtin:im.runtime')

const imConfigSchema: PluginConfigSchema<Record<string, unknown>> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) return { ok: true, value: {} }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'im plugin configuration must be an object' }
    }
    const unknown = Object.keys(raw as Record<string, unknown>)
    if (unknown.length > 0) {
      return { ok: false, reason: `Unknown im plugin configuration field "${unknown[0]}"` }
    }
    return { ok: true, value: {} }
  },
}

const require = createRequire(import.meta.url)

function imPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}
function hasExistingData(dir: string): boolean {
  try {
    return existsSync(dir) && readdirSync(dir).length > 0
  } catch {
    return false
  }
}

export interface ImPluginOptions {
  /** Optional data root override (tests/embedders); defaults to hostEnv storage resolution. */
  readonly imDataDir?: string
  readonly getImPublicEndpoint?: () => string | null
  readonly setImPublicEndpoint?: (endpoint: string | null) => void
}

export const imDescriptor: ChannelDescriptor = {
  id: 'im',
  displayName: { 'zh-CN': 'IM 网络', en: 'IM Network' },
  prefixes: ['peer:', 'room:'],
  priority: 100,
  matches: (participantId) => isImDestination(participantId),
  // IM answers for its own actors (peer membership is the authorization).
  spriteAuthorization: 'channel_managed',
  // Inbound frames enter through the Attention bridge, not the inbox gate.
  inboundMode: 'custom',
}

export function createImPlugin(options: ImPluginOptions = {}): CoworkerPlugin {
  return {
    manifest: {
      id: IM_PLUGIN_ID,
      version: imPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Coworker IM',
      description: 'Peer-to-peer E2EE IM protocol, rooms, reverse SSE stream, and Attention bridge',
      category: 'im',
      localizedDisplayName: { 'zh-CN': 'CoWorker IM', en: 'Coworker IM' },
      localizedDescription: {
        'zh-CN':
          '托管点对点端到端加密 IM 网络运行时、A2A HTTP/SSE 路由、注意力桥接与管理端协作网络控制台。',
        en: 'Peer-to-peer E2EE IM network runtime, A2A routes, Attention bridge, and admin console.',
      },
      docsUrl: 'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/im/README.md',
      requires: [
        SERVER_RUNTIME_INFO_SERVICE.id,
        PUBLIC_HTTP_SERVICE.id,
        ADMIN_HTTP_SERVICE.id,
        CHANNEL_SERVICE.id,
      ],
      optionalRequires: [
        ATTENTION_SERVICE.id,
        // Read-only network snapshots for the admin network view; IM starts
        // without them and re-resolves per request as relay/tunnel toggle.
        RELAY_STATUS_SERVICE.id,
        TUNNEL_STATUS_SERVICE.id,
        // Workspace root for outbound file attachments; falls back to the
        // process working directory when the host provides no environment.
        NODE_HOST_ENV_SERVICE.id,
        // Plugin-owned runtime translations; falls back to bundled dictionaries
        // when a unit-test host does not mount the i18n provider.
        I18N_SERVICE.id,
      ],
      providesServices: [IM_RUNTIME_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema: imConfigSchema,
    async apply(ctx) {
      ctx.i18n?.register(IM_I18N_NAMESPACE, IM_RUNTIME_LOCALES)
      const serverInfo = ctx.services.require(SERVER_RUNTIME_INFO_SERVICE)
      const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
      const adminHttp = ctx.services.require(ADMIN_HTTP_SERVICE)
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const attention = ctx.services.optional(ATTENTION_SERVICE)
      const hostEnv = ctx.services.optional(NODE_HOST_ENV_SERVICE)
      let dataDir: string
      if (options.imDataDir !== undefined) {
        dataDir = options.imDataDir
      } else if (hostEnv) {
        const legacyImDir = path.join(hostEnv.dataDir, 'im')
        if (hasExistingData(legacyImDir)) {
          dataDir = hostEnv.dataDir
          ctx.logger.info(`IM runtime uses legacy storage at ${legacyImDir}`)
        } else {
          dataDir = hostEnv.pluginDataDir || hostEnv.dataDir
        }
      } else {
        dataDir = process.cwd()
      }

      const im = await createImRuntime({
        dataDir,
        name: serverInfo.identityName(),
        listSpriteIds: serverInfo.listActiveSpriteIds,
        endpoints: serverInfo.publicEndpoints,
      })
      ctx.effect(() => () => im.close(), 'im:runtime')
      ctx.extensionPoints.contribute(
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
        {
          id: IM_PLUGIN_ID,
          category: 'im',
          resolve: async () => {
            const [diagnosis, health, hosted] = await Promise.all([
              im.diagnose(),
              im.health(),
              im.rooms.listHosted(),
            ])
            return {
              done: true,
              node_id: im.identity.node_id,
              connected_peers: diagnosis.peers.filter((peer) => peer.online).length,
              hosted_rooms: hosted.length,
              outbox: health.outbox.length,
            }
          },
        },
        { key: IM_PLUGIN_ID, priority: 0 },
      )

      // The runtime context arrives with the adapter start; traffic rows the
      // Attention bridge records before that are dropped (nothing has been
      // delivered yet anyway).
      const runtimeContext: { current: ChannelRuntimeContext | null } = { current: null }
      const recordTraffic = (event: ImTrafficEvent) => {
        runtimeContext.current?.traffic.record({
          direction: event.direction,
          participant_id: event.participant_id,
          status: event.status,
          source: 'im',
          reason: event.reason,
          ...(event.actor ? { actor: event.actor } : {}),
        })
      }

      if (attention) {
        const bridge = new ImAttentionBridge({
          runtime: im,
          router: attention.router,
          mailbox: attention.mailbox,
          traffic: recordTraffic,
        })
        ctx.effect(() => () => bridge.close(), 'im:attention-bridge')
        // Read receipts flow through the attention service's subscription API
        // instead of exposing the bridge as a service token.
        if (attention.onRead) {
          ctx.effect(
            () =>
              attention.onRead!((ownerId, channel, messages) =>
                bridge.syncReadReceipt(ownerId, channel, messages),
              ),
            'im:read-receipts',
          )
        }
      }

      // Outbound traffic is recorded by the unified `ChannelRegistry.dispatch`,
      // so `ImToolService` does not duplicate outbound audit rows; inbound IM
      // frames still record through `ImAttentionBridge` above.
      const imTools = new ImToolService({
        resolveContext: (actor) =>
          im.actors().includes(actor)
            ? {
                im,
                diagnoseContext: () => {
                  const relaySnap = ctx.services.optional(RELAY_STATUS_SERVICE)?.snapshot()
                  const tunnelStatus = ctx.services.optional(TUNNEL_STATUS_SERVICE)
                  return {
                    tunnelUrl: tunnelStatus?.snapshot().url ?? null,
                    relayConnected: relaySnap?.connected === true,
                    relayUrl: relaySnap?.public_base_url || null,
                  }
                },
              }
            : null,
      })

      // The IM channel rides the unified registry: descriptor routing
      // (`peer:`/`room:` prefixes plus its address matcher), `channel_access`
      // policy, and traffic audit all come from the host.
      let running = false
      const imAdapter: ChannelAdapter = {
        async start(context) {
          runtimeContext.current = context
          running = true
          context.reportHealth({
            state: 'healthy',
            summary: im.publicIdentity.node_id,
          })
        },
        async stop() {
          running = false
          runtimeContext.current = null
        },
        capabilitiesFor: () => ({
          conversation_id: true,
          attachments: true,
          extra: true,
        }),
        async send(message) {
          // The IM runtime authenticates its own actors: `main` and sprites
          // send as themselves; anything else (system notices, bubbles) goes
          // out as the main line, matching the old destination-route binding.
          const rawActor = message.actor ?? 'main'
          const actor = rawActor === 'main' || /^sprite:[^:]+$/.test(rawActor) ? rawActor : 'main'
          return await imTools.send(
            actor,
            message.actor_name ?? actor,
            {
              participant_id: message.participant_id,
              message: message.content,
              conversation_id: message.conversation_id ?? null,
              attachments: message.attachments,
              extra: message.extra,
              actor: message.actor,
              actor_name: message.actor_name,
              workspace_root: message.workspace_root,
            },
            {
              workspaceRoot: message.workspace_root || hostEnv?.workspaceRoot || process.cwd(),
            },
          )
        },
        status: () => ({
          name: imDescriptor.id,
          running,
          health: running ? 'healthy' : 'stopped',
          details: { node_id: im.publicIdentity.node_id },
        }),
        listConnections: (context) => imTools.listConnections(context?.actor ?? 'main'),
      }
      await channels.register(imDescriptor, imAdapter, {
        promptInstructions: () => tr('prompt.channel.im'),
        promptPriority: 100,
      })

      publicHttp.registerRoute({
        method: 'POST',
        path: '/a2a',
        allowBeforeSetup: true,
        handler: ({ request, remoteAddress }) =>
          receiveImFrameRequest(request, im, {
            ...(remoteAddress ? { remoteAddress } : {}),
          }),
      })
      publicHttp.registerRoute({
        method: 'GET',
        path: '/a2a/stream',
        allowBeforeSetup: true,
        handler: ({ request }) => streamImFramesRequest(request, im),
      })
      publicHttp.registerRoute({
        method: 'POST',
        path: '/a2a/ack',
        allowBeforeSetup: true,
        handler: ({ request }) => ackImFramesRequest(request, im),
      })

      registerImAdminRoutes(adminHttp, {
        getIm: () => im,
        attentionControl: attention?.control,
        attentionOwnerExists: attention ? (owner) => attention.ownerExists(owner) : undefined,
        getImPublicEndpoint: options.getImPublicEndpoint,
        setImPublicEndpoint: options.setImPublicEndpoint,
        // Network capability views resolve lazily so the relay/tunnel plugins
        // can toggle without restarting IM.
        getRelayStatus: () => ctx.services.optional(RELAY_STATUS_SERVICE),
        getTunnelStatus: () => ctx.services.optional(TUNNEL_STATUS_SERVICE),
        resolveEndpointCandidates: async () => {
          const entries = ctx.extensionPoints.listEntries(
            NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
          )
          const out: NetworkEndpointCandidate[] = []
          for (const entry of entries) {
            try {
              out.push(...(await entry.contribution.resolve()))
            } catch {
              // A failing contributor contributes nothing.
            }
          }
          return out
        },
      })

      // Publish the IM node id on /status for every visibility branch.
      ctx.extensionPoints.contribute(
        STATUS_FIELDS_EXTENSION_POINT,
        {
          key: 'node_id',
          visibility: ['public_unauthenticated', 'public_authenticated', 'no_token'],
          resolve: () => im.publicIdentity.node_id,
        },
        { key: IM_PLUGIN_ID, priority: 0 },
      )

      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/im/src/web/index.tsx',
      })
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'console',
          surface: 'admin',
          clientBundle,
        },
        { key: 'console' },
      )

      ctx.services.provide(IM_RUNTIME_SERVICE, im)
    },
  }
}
