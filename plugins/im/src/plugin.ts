import {
  ATTENTION_SERVICE,
  COMMUNICATE_SERVICE,
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  coworkerVersion,
  type RelayClient,
  type TunnelManager,
} from '@coworker/core'
import type { execFile } from 'node:child_process'
import { createImRuntime, type ImRuntime } from '@coworker/im-runtime'
import { tr } from '@coworker/i18n'
import { PLUGIN_API_VERSION, defineServiceToken, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  PUBLIC_HTTP_SERVICE,
  SERVER_RUNTIME_INFO_SERVICE,
  STATUS_FIELDS_EXTENSION_POINT,
  type NetworkEndpointCandidate,
} from '@coworker/server-contracts'
import { ImAttentionBridge } from './attentionBridge.js'
import { ImToolService, type ImTrafficRecorder } from './imTools.js'
import { ackImFramesRequest, receiveImFrameRequest, streamImFramesRequest } from './imRoutes.js'
import { registerImAdminRoutes } from './imAdminRoutes.js'

export const IM_PLUGIN_ID = 'builtin:im'
export const IM_RUNTIME_SERVICE = defineServiceToken<ImRuntime>('builtin:im.runtime')
export interface ImPluginOptions {
  /** Root CoWorker data directory (keeps existing IM identity and SQLite paths unchanged). */
  readonly imDataDir: string
  readonly traffic?: ImTrafficRecorder
  readonly getRelayClient?: () => RelayClient | undefined
  readonly getTunnelManager?: () => TunnelManager | undefined
  readonly getTunnelUrl?: () => string
  readonly getImPublicEndpoint?: () => string | null
  readonly setImPublicEndpoint?: (endpoint: string | null) => void
  /** Probes extra public endpoint candidates (e.g. Tailscale HTTPS) for the network panel. */
  readonly detectEndpointCandidates?: (
    execFileImpl?: typeof execFile,
  ) => Promise<NetworkEndpointCandidate[]>
}

export function createImPlugin(options: ImPluginOptions): CoworkerPlugin {
  return {
    manifest: {
      id: IM_PLUGIN_ID,
      version: coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'Coworker IM',
      description: 'Peer-to-peer E2EE IM protocol, rooms, reverse SSE stream, and Attention bridge',
      requires: [
        SERVER_RUNTIME_INFO_SERVICE.id,
        PUBLIC_HTTP_SERVICE.id,
        ADMIN_HTTP_SERVICE.id,
        COMMUNICATE_SERVICE.id,
      ],
      optionalRequires: [ATTENTION_SERVICE.id],
      providesServices: [IM_RUNTIME_SERVICE.id],
      defaultEnabled: true,
    },
    async apply(ctx) {
      const serverInfo = ctx.services.require(SERVER_RUNTIME_INFO_SERVICE)
      const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
      const adminHttp = ctx.services.require(ADMIN_HTTP_SERVICE)
      const communicate = ctx.services.require(COMMUNICATE_SERVICE)
      const attention = ctx.services.optional(ATTENTION_SERVICE)

      const im = await createImRuntime({
        dataDir: options.imDataDir,
        name: serverInfo.identityName(),
        listSpriteIds: serverInfo.listActiveSpriteIds,
        endpoints: serverInfo.publicEndpoints,
      })
      ctx.effect(() => () => im.close(), 'im:runtime')

      if (attention) {
        const bridge = new ImAttentionBridge({
          runtime: im,
          router: attention.router,
          mailbox: attention.mailbox,
          ...(options.traffic ? { traffic: options.traffic } : {}),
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

      const imTools = new ImToolService({
        ...(options.traffic ? { traffic: options.traffic } : {}),
        resolveContext: (actor) =>
          im.actors().includes(actor)
            ? {
                im,
                diagnoseContext: () => {
                  const snap = options.getRelayClient?.()?.snapshot(false)
                  return {
                    tunnelUrl: options.getTunnelUrl?.() || null,
                    relayConnected: snap?.['status'] === 'connected',
                    relayUrl:
                      typeof snap?.['public_base_url'] === 'string' && snap['public_base_url']
                        ? snap['public_base_url']
                        : null,
                  }
                },
              }
            : null,
      })

      communicate.registerDestination({
        id: IM_PLUGIN_ID,
        priority: 100,
        matches: (participantId) => imTools.isDestination(participantId),
        send: (actor, request) =>
          imTools.send(actor, request.actor_name ?? actor, request, {
            workspaceRoot: request.workspace_root || ctx.workspaceRoot,
          }),
        listConnections: (actor) => imTools.listConnections(actor),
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
        getRelayClient: options.getRelayClient,
        getTunnelManager: options.getTunnelManager,
        getTunnelUrl: options.getTunnelUrl,
        getImPublicEndpoint: options.getImPublicEndpoint,
        setImPublicEndpoint: options.setImPublicEndpoint,
        detectEndpointCandidates:
          options.detectEndpointCandidates ?? (async () => [] as NetworkEndpointCandidate[]),
      })

      ctx.extensionPoints.contribute(
        PROMPT_INSTRUCTIONS_EXTENSION_POINT,
        {
          id: IM_PLUGIN_ID,
          resolve: () => tr('prompt.channel.im'),
        },
        { key: IM_PLUGIN_ID, priority: 0 },
      )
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

      ctx.services.provide(IM_RUNTIME_SERVICE, im)
    },
  }
}
