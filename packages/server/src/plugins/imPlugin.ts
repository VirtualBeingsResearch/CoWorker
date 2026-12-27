import {
  ImProtoAttentionBridge,
  ImToolService,
  coworkerVersion,
  createImRuntime,
  type ImRuntime,
  type ImTrafficRecorder,
  type RelayClient,
  type TunnelManager,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  defineServiceToken,
  type CoworkerPlugin,
} from '@coworker/plugin-sdk'
import { ackImFramesRequest, receiveImFrameRequest, streamImFramesRequest } from '../imRoutes.js'
import type { detectTailscaleHttpsCandidates } from '../tailscale.js'
import { registerImAdminRoutes } from './imAdminRoutes.js'

export const IM_PLUGIN_ID = 'builtin:im'
export const IM_RUNTIME_SERVICE = defineServiceToken<ImRuntime>('builtin:im.runtime')
export const IM_TOOLS_SERVICE = defineServiceToken<ImToolService>('builtin:im.tools')
export const IM_BRIDGE_SERVICE = defineServiceToken<ImProtoAttentionBridge>('builtin:im.bridge')

export interface ImPluginOptions {
  /** Root CoWorker data directory (keeps existing IM identity and SQLite paths unchanged). */
  readonly imDataDir: string
  readonly traffic?: ImTrafficRecorder
  readonly getRelayClient?: () => RelayClient | undefined
  readonly getTunnelManager?: () => TunnelManager | undefined
  readonly getTunnelUrl?: () => string
  readonly getImPublicEndpoint?: () => string | null
  readonly setImPublicEndpoint?: (endpoint: string | null) => void
  readonly detectEndpointCandidates?: typeof detectTailscaleHttpsCandidates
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
      providesServices: [IM_RUNTIME_SERVICE.id, IM_TOOLS_SERVICE.id, IM_BRIDGE_SERVICE.id],
      defaultEnabled: true,
    },
    async apply(ctx) {
      const im = await createImRuntime({
        dataDir: options.imDataDir,
        name: ctx.core.identityName(),
        listSpriteIds: ctx.core.listActiveSpriteIds,
        endpoints: ctx.core.publicEndpoints,
      })
      ctx.effect(() => () => im.close(), 'im:runtime')

      if (ctx.core.attention) {
        const bridge = new ImProtoAttentionBridge({
          runtime: im,
          router: ctx.core.attention.router,
          mailbox: ctx.core.attention.mailbox,
          ...(options.traffic ? { traffic: options.traffic } : {}),
        })
        ctx.effect(() => () => bridge.close(), 'im:attention-bridge')
        ctx.services.provide(IM_BRIDGE_SERVICE, bridge)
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

      ctx.communicate.registerDestination({
        id: IM_PLUGIN_ID,
        priority: 100,
        matches: (participantId) => imTools.isDestination(participantId),
        send: (actor, request) =>
          imTools.send(actor, request.actor_name ?? actor, request, {
            workspaceRoot: request.workspace_root || ctx.workspaceRoot,
          }),
        listConnections: (actor) => imTools.listConnections(actor),
      })

      ctx.http.registerRoute({
        method: 'POST',
        path: '/a2a',
        allowBeforeSetup: true,
        handler: ({ request, remoteAddress }) =>
          receiveImFrameRequest(request, im, {
            ...(remoteAddress ? { remoteAddress } : {}),
          }),
      })
      ctx.http.registerRoute({
        method: 'GET',
        path: '/a2a/stream',
        allowBeforeSetup: true,
        handler: ({ request }) => streamImFramesRequest(request, im),
      })
      ctx.http.registerRoute({
        method: 'POST',
        path: '/a2a/ack',
        allowBeforeSetup: true,
        handler: ({ request }) => ackImFramesRequest(request, im),
      })

      registerImAdminRoutes(ctx.admin, {
        getIm: () => im,
        attentionControl: ctx.core.attention?.control,
        attentionOwnerExists: ctx.core.attentionOwnerExists,
        getRelayClient: options.getRelayClient,
        getTunnelManager: options.getTunnelManager,
        getTunnelUrl: options.getTunnelUrl,
        getImPublicEndpoint: options.getImPublicEndpoint,
        setImPublicEndpoint: options.setImPublicEndpoint,
        detectEndpointCandidates: options.detectEndpointCandidates,
      })

      ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
        id: IM_PLUGIN_ID,
        resolve: () => tr('prompt.channel.im'),
      })

      ctx.services.provide(IM_RUNTIME_SERVICE, im)
      ctx.services.provide(IM_TOOLS_SERVICE, imTools)
    },
  }
}
