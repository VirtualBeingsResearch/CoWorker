import { CHANNEL_SERVICE, type ChannelDescriptor } from '@coworker/channel-contracts'
import { coworkerVersion } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import type { StreamChannelAdapter } from '../streamHub.js'

export const STREAM_CHANNEL_PLUGIN_ID = 'builtin:channel-stream'

/**
 * The protected system channel owning every host-side transport: WebSocket /
 * SSE streams, the Desktop bridge, and plain REST posts. Registered with
 * `isFallback` so participants no other channel claims resolve here, and
 * `critical` because the local console and the desktop app depend on it.
 */
export const streamChannelDescriptor: ChannelDescriptor = {
  id: 'stream',
  displayName: { 'zh-CN': '桌面 / Stream', en: 'Desktop / Stream' },
  isFallback: true,
  // Desktop participants keep their own policy namespace; everything else the
  // fallback answers for is gated under `stream`.
  accessChannelFor: (participantId) =>
    participantId.startsWith('coworker-desktop:') ? 'desktop' : 'stream',
  defaultHandoffTransparency: false,
}

export interface StreamChannelPluginOptions {
  /** The shared stream adapter instance (desktop registry wired by the CLI). */
  readonly adapter: StreamChannelAdapter
  /** Overrides the manifest version; defaults to the host version. */
  readonly version?: string
}

/**
 * Wraps the stream/desktop/REST transports as a builtin channel plugin. The
 * adapter instance stays assembly-owned (the CLI hands it the desktop
 * registry once that exists); the plugin only owns registration into the
 * `CHANNEL_SERVICE` so stopping the plugin revokes the fallback.
 */
export function createStreamChannelPlugin(options: StreamChannelPluginOptions): CoworkerPlugin {
  return {
    manifest: {
      id: STREAM_CHANNEL_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Desktop / Stream Channel',
      description: 'Protected system channel for the WebSocket, SSE, Desktop, and REST transports',
      category: 'core',
      localizedDisplayName: { 'zh-CN': '桌面 / Stream 频道', en: 'Desktop / Stream Channel' },
      localizedDescription: {
        'zh-CN': '受保护的系统内置频道，承载 WebSocket、SSE、桌面端与 REST 传输。',
        en: 'Protected system channel for the WebSocket, SSE, Desktop, and REST transports.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/docs/development/plugins.md',
      requires: [CHANNEL_SERVICE.id],
      critical: true,
      defaultEnabled: true,
    },
    async apply(ctx) {
      const channels = ctx.services.require(CHANNEL_SERVICE)
      await channels.register(streamChannelDescriptor, options.adapter, {
        promptInstructions: () => tr('prompt.channel.stream'),
      })
    },
  }
}
