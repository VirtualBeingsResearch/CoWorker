import { coworkerVersion } from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  type NetworkEndpointCandidate,
} from '@coworker/server-contracts'
import { detectTailscaleHttpsCandidates, type EndpointCandidate } from './tailscale.js'

export { detectTailscaleHttpsCandidates, type EndpointCandidate } from './tailscale.js'

export const NET_TAILSCALE_PLUGIN_ID = 'builtin:net-tailscale'

const REFRESH_INTERVAL_MS = 30_000

export interface NetTailscalePluginOptions {
  /** Overrides the manifest version; defaults to the workspace version. */
  readonly version?: string
  /** Test/assembly override for the discovery probe. */
  readonly detectCandidates?: () => Promise<EndpointCandidate[]>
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
      let latest: NetworkEndpointCandidate[] = []
      let stopped = false
      const detect = options.detectCandidates ?? detectTailscaleHttpsCandidates
      const refresh = async () => {
        const candidates = await detect()
        if (stopped) return
        // Publish every discovered candidate, best first; consumers rank or
        // dedupe as needed.
        latest = candidates.map((candidate) => ({
          kind: 'tailscale',
          label: candidate.label,
          url: candidate.url,
        }))
      }
      const timer = setInterval(() => {
        if (stopped) return
        void refresh().catch(() => {})
      }, REFRESH_INTERVAL_MS)
      // An unref'd timer must not keep the process alive on its own; teardown
      // still clears it explicitly.
      timer.unref?.()
      ctx.effect(
        () => () => {
          stopped = true
          clearInterval(timer)
        },
        'net-tailscale:poller',
      )
      let initialRefreshDone = false
      const initialRefresh = refresh()
        .catch(() => {})
        .finally(() => {
          initialRefreshDone = true
        })

      ctx.extensionPoints.contribute(
        NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
        {
          id: NET_TAILSCALE_PLUGIN_ID,
          resolve: async () => {
            if (stopped) return []
            if (!initialRefreshDone) await initialRefresh
            return stopped ? [] : [...latest]
          },
        },
        { key: NET_TAILSCALE_PLUGIN_ID, priority: 0 },
      )
    },
  }
}
