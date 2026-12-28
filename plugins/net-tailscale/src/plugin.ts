import { coworkerVersion } from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  type NetworkEndpointCandidate,
} from '@coworker/server-contracts'
import { detectTailscaleHttpsCandidates } from './tailscale.js'

export { detectTailscaleHttpsCandidates, type EndpointCandidate } from './tailscale.js'

export const NET_TAILSCALE_PLUGIN_ID = 'builtin:net-tailscale'

const REFRESH_INTERVAL_MS = 30_000

export interface NetTailscalePluginOptions {
  /** Overrides the manifest version; defaults to the workspace version. */
  readonly version?: string
}

/**
 * Tailscale HTTPS endpoint discovery plugin. Periodically probes
 * `tailscale status --json` and publishes the latest candidates on the
 * `server:network.endpoint_candidates` extension point so consumers (such as
 * the IM network view) see them without importing host internals.
 */
export function createNetTailscalePlugin(options: NetTailscalePluginOptions = {}): CoworkerPlugin {
  return {
    manifest: {
      id: NET_TAILSCALE_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'Tailscale Endpoints',
      description: 'Publishes Tailscale HTTPS endpoint candidates for remote access',
      defaultEnabled: true,
    },
    async apply(ctx) {
      let latest: NetworkEndpointCandidate | null = null
      let stopped = false
      const refresh = async () => {
        const candidates = await detectTailscaleHttpsCandidates()
        latest = candidates[0] ?? null
      }
      const timer = setInterval(() => {
        void refresh().catch(() => {})
      }, REFRESH_INTERVAL_MS)
      ctx.effect(
        () => () => {
          stopped = true
          clearInterval(timer)
        },
        'net-tailscale:poller',
      )
      void refresh().catch(() => {})

      ctx.extensionPoints.contribute(
        NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
        {
          id: NET_TAILSCALE_PLUGIN_ID,
          resolve: () => {
            void stopped
            return latest ? [latest] : []
          },
        },
        { key: NET_TAILSCALE_PLUGIN_ID, priority: 0 },
      )
    },
  }
}
