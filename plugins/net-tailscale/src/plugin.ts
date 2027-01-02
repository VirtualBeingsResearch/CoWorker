import { createRequire } from 'node:module'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
  WEB_UI_EXTENSION_POINT,
  type NetworkEndpointCandidate,
} from '@coworker/server-contracts'
import { detectTailscaleHttpsCandidates, type EndpointCandidate } from './tailscale.js'

export { detectTailscaleHttpsCandidates, type EndpointCandidate } from './tailscale.js'

export const NET_TAILSCALE_PLUGIN_ID = 'builtin:net-tailscale'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

function tailscalePluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

const REFRESH_INTERVAL_MS = 30_000

interface NetTailscalePluginConfig {
  readonly refreshIntervalMs: number
}

const netTailscaleConfigSchema: PluginConfigSchema<NetTailscalePluginConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { refreshIntervalMs: REFRESH_INTERVAL_MS } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'net-tailscale plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    const value = rec['refreshIntervalMs'] ?? REFRESH_INTERVAL_MS
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 1_000 ||
      value > 3_600_000
    ) {
      return {
        ok: false,
        reason: 'refreshIntervalMs must be an integer between 1000 and 3600000',
      }
    }
    return { ok: true, value: { refreshIntervalMs: value } }
  },
}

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
export function createNetTailscalePlugin(
  options: NetTailscalePluginOptions = {},
): CoworkerPlugin<NetTailscalePluginConfig> {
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
    configSchema: netTailscaleConfigSchema,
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
      const scheduleTimer = (intervalMs: number) => {
        const next = setInterval(() => {
          if (stopped) return
          void refresh().catch(() => {})
        }, intervalMs)
        // An unref'd timer must not keep the process alive on its own; teardown
        // still clears it explicitly.
        next.unref?.()
        return next
      }
      let timer = scheduleTimer(ctx.config.get().refreshIntervalMs)
      ctx.config.onUpdate((next) => {
        const intervalMs = next.refreshIntervalMs
        if (intervalMs === undefined) return
        clearInterval(timer)
        timer = scheduleTimer(intervalMs)
      })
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
          locales: UI_LOCALES,
        },
        { key: 'settings' },
      )
    },
  }
}
