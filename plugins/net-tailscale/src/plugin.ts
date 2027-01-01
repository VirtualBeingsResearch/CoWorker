import { createRequire } from 'node:module'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  WEB_UI_EXTENSION_POINT,
  type NetworkEndpointCandidate,
} from '@coworker/server-contracts'
import { detectTailscaleHttpsCandidates, type EndpointCandidate } from './tailscale.js'

export { detectTailscaleHttpsCandidates, type EndpointCandidate } from './tailscale.js'

export const NET_TAILSCALE_PLUGIN_ID = 'builtin:net-tailscale'

const require = createRequire(import.meta.url)

function tailscalePluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

const REFRESH_INTERVAL_MS = 30_000

export interface NetTailscalePluginOptions {
  /** Overrides the manifest version; defaults to the plugin package version. */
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
      version: options.version ?? tailscalePluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Tailscale Endpoints',
      description: 'Publishes Tailscale HTTPS endpoint candidates for remote access',
      category: 'network',
      localizedDisplayName: { 'zh-CN': 'Tailscale 端点发现', en: 'Tailscale Endpoints' },
      localizedDescription: {
        'zh-CN': '周期探测本机 Tailscale MagicDNS 主机名与 HTTPS 端点，并发布远程访问候选地址。',
        en: 'Periodically probes local Tailscale HTTPS endpoints and publishes remote-access candidates.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/net-tailscale/README.md',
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

      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          declarativeConfig: {
            binding: { mode: 'plugin_config', pluginId: NET_TAILSCALE_PLUGIN_ID },
            settingsGroup: 'network',
            navId: 'net-tailscale',
            titleKey: 'title',
            descriptionKey: 'description',
            order: 30,
            cards: [
              {
                id: 'discovery',
                titleKey: 'card.discovery.title',
                descriptionKey: 'card.discovery.description',
                fields: [],
              },
            ],
          },
          locales: {
            'zh-CN': {
              title: 'Tailscale 端点发现',
              description: '自动探测本机 Tailscale HTTPS 端点并发布为远程访问候选地址。',
              'card.discovery.title': '自动探测状态',
              'card.discovery.description':
                '每 30 秒执行一次 tailscale status --json；无需额外配置，停用后立即停止探测并清空候选列表。',
            },
            en: {
              title: 'Tailscale Discovery',
              description:
                'Automatically probes local Tailscale HTTPS endpoints and publishes remote access candidates.',
              'card.discovery.title': 'Discovery Status',
              'card.discovery.description':
                'Runs tailscale status --json every 30 seconds; no extra configuration is required. Disabling stops probing and clears published candidates.',
            },
          },
        },
        { key: 'settings' },
      )
    },
  }
}
