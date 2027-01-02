import { createRequire } from 'node:module'
import WebSocket from 'ws'
import { type CommunicationTokenRegistry, type RuntimeConfig } from '@coworker/core'
import { I18N_SERVICE } from '@coworker/i18n'
import { NET_RELAY_I18N_NAMESPACE, RELAY_RUNTIME_LOCALES, trRelay as tr } from './i18n.js'
import {
  PLUGIN_API_VERSION,
  defineServiceToken,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  RELAY_STATUS_SERVICE,
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
  type RelayStatusService,
} from '@coworker/server-contracts'
import { RELAY_PLUGIN_CONFIG_DEFAULTS, type RelayPluginConfig } from './config.js'
import { RelayClient, type RelayWebSocketLike } from './relay/client.js'

export { RelayClient, type RelayClientOptions } from './relay/client.js'
export { relayRouteAllowed, resolveRelayRequestUrl } from './relay/policy.js'
export * from './relay/protocol.js'
export * from './relay/crypto.js'

export const NET_RELAY_PLUGIN_ID = 'builtin:net-relay'

const require = createRequire(import.meta.url)

function relayPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

/** Direct handle on the live relay client for embedders and tests. */
export const RELAY_CLIENT_SERVICE = defineServiceToken<RelayClient>('builtin:net-relay.client')

const relayConfigSchema: PluginConfigSchema<RelayPluginConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { ...RELAY_PLUGIN_CONFIG_DEFAULTS } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'relay plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    const enabled = rec['enabled'] ?? RELAY_PLUGIN_CONFIG_DEFAULTS.enabled
    if (typeof enabled !== 'boolean') {
      return { ok: false, reason: 'enabled must be a boolean' }
    }
    for (const key of ['url', 'instance_id', 'instance_private_key', 'relay_public_key'] as const) {
      if (rec[key] !== undefined && typeof rec[key] !== 'string') {
        return { ok: false, reason: `${key} must be a string` }
      }
    }
    const authEpoch = rec['auth_epoch'] ?? RELAY_PLUGIN_CONFIG_DEFAULTS.auth_epoch
    if (typeof authEpoch !== 'number' || !Number.isInteger(authEpoch) || authEpoch < 0) {
      return { ok: false, reason: 'auth_epoch must be a non-negative integer' }
    }
    return {
      ok: true,
      value: {
        enabled,
        url: (rec['url'] as string | undefined) ?? RELAY_PLUGIN_CONFIG_DEFAULTS.url,
        instance_id:
          (rec['instance_id'] as string | undefined) ?? RELAY_PLUGIN_CONFIG_DEFAULTS.instance_id,
        instance_private_key:
          (rec['instance_private_key'] as string | undefined) ??
          RELAY_PLUGIN_CONFIG_DEFAULTS.instance_private_key,
        relay_public_key:
          (rec['relay_public_key'] as string | undefined) ??
          RELAY_PLUGIN_CONFIG_DEFAULTS.relay_public_key,
        auth_epoch: authEpoch,
      },
    }
  },
}

export interface NetRelayPluginOptions {
  /** The live runtime config; the relay client reads `config.relay` and `config.api`. */
  readonly config: RuntimeConfig
  /** Rotating the relay identity token promotes it to the primary communication token. */
  readonly tokens: CommunicationTokenRegistry
  /**
   * Dispatches relay-forwarded HTTP requests into the local app. Handed to the
   * client on every activation so hot re-enable keeps forwarding working.
   */
  readonly dispatchRequest?: (request: Request) => Promise<Response>
  /** Test/assembly override for the client instance. */
  readonly createRelayClient?: (deps: { config: RuntimeConfig }) => RelayClient
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
}

function asRelayStatus(client: RelayClient): RelayStatusService {
  return {
    snapshot: () => {
      const snap = client.snapshot(false)
      return {
        enabled: Boolean(snap['enabled']),
        status: String(snap['status'] ?? 'disabled'),
        relay_url: String(snap['relay_url'] ?? ''),
        public_base_url: String(snap['public_base_url'] ?? ''),
        connected: snap['status'] === 'connected',
      }
    },
  }
}

/**
 * Outbound E2EE relay client plugin. Owns the relay WebSocket session and the
 * `/api/admin/relay*` management routes; stopping the plugin stops the active
 * session (preserving persisted enrollment credentials) and withdraws its
 * routes and status service atomically.
 */
export function createNetRelayPlugin(
  options: NetRelayPluginOptions,
): CoworkerPlugin<RelayPluginConfig> {
  // Tracks the last `ctx.config` snapshot applied to `options.config.relay`
  // so reloading or re-enabling the plugin after `POST/DELETE /api/admin/relay`
  // does not overwrite fresh runtime settings with a stale startup snapshot.
  let lastObservedPluginConfig: RelayPluginConfig | undefined
  const sameRelayConfig = (a: RelayPluginConfig, b: RelayPluginConfig): boolean =>
    a.enabled === b.enabled &&
    a.url === b.url &&
    a.instance_id === b.instance_id &&
    a.instance_private_key === b.instance_private_key &&
    a.relay_public_key === b.relay_public_key &&
    a.auth_epoch === b.auth_epoch

  return {
    manifest: {
      id: NET_RELAY_PLUGIN_ID,
      version: options.version ?? relayPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Relay Client',
      description: 'Outbound end-to-end encrypted relay session with admin management routes',
      category: 'network',
      localizedDisplayName: { 'zh-CN': 'Relay 客户端', en: 'Relay Client' },
      localizedDescription: {
        'zh-CN':
          '托管出站端到端加密 Relay 会话，将远程 HTTP 请求转发到本机白名单路由并提供管理接口与面板。',
        en: 'Outbound E2EE relay session with admin management routes and an admin panel.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/net-relay/README.md',
      requires: [ADMIN_HTTP_SERVICE.id],
      optionalRequires: [I18N_SERVICE.id],
      secretConfigPaths: ['instance_private_key'],
      providesServices: [RELAY_STATUS_SERVICE.id, RELAY_CLIENT_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema: relayConfigSchema,
    initialConfig: {
      enabled: Boolean(options.config.relay.enabled),
      url: options.config.relay.url,
      instance_id: options.config.relay.instanceId,
      instance_private_key: options.config.relay.instancePrivateKey,
      relay_public_key: options.config.relay.relayPublicKey,
      auth_epoch: options.config.relay.authEpoch,
    },
    async apply(ctx) {
      ctx.i18n?.register(NET_RELAY_I18N_NAMESPACE, RELAY_RUNTIME_LOCALES)
      const syncRelayConfig = (next: RelayPluginConfig) => {
        options.config.relay.enabled = Boolean(next.enabled)
        options.config.relay.url = next.url.trim().replace(/\/+$/, '')
        options.config.relay.instanceId = next.instance_id.trim()
        options.config.relay.instancePrivateKey = next.instance_private_key.trim()
        options.config.relay.relayPublicKey = next.relay_public_key.trim()
        options.config.relay.authEpoch = next.auth_epoch
      }
      const currentPluginConfig = ctx.config.get()
      if (
        !lastObservedPluginConfig ||
        !sameRelayConfig(currentPluginConfig, lastObservedPluginConfig)
      ) {
        syncRelayConfig(currentPluginConfig)
        lastObservedPluginConfig = { ...currentPluginConfig }
      }
      ctx.config.onUpdate((next, _prev, controls) => {
        syncRelayConfig(next)
        lastObservedPluginConfig = { ...next }
        controls.requestRestart()
      })
      const adminHttp = ctx.services.require(ADMIN_HTTP_SERVICE)
      const relayClient =
        options.createRelayClient?.({ config: options.config }) ??
        new RelayClient({
          config: options.config,
          onCommunicationTokenUpdated: (token) => {
            options.tokens.setPrimary(token, true)
          },
          createWebSocket: (url) => new WebSocket(url) as unknown as RelayWebSocketLike,
        })
      ctx.effect(() => () => relayClient.stop(), 'net-relay:client')
      // Wire forwarding on every activation (initial boot, re-enable, reload) so
      // a freshly created client never runs without its dispatch target.
      if (options.dispatchRequest) {
        relayClient.setDispatchRequest(options.dispatchRequest)
      }

      const register = (route: Parameters<typeof adminHttp.registerRoute>[0]) => {
        ctx.effect(() => adminHttp.registerRoute(route), `net-relay:${route.method}:${route.path}`)
      }
      const json = (body: unknown, status = 200): Response =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      const readBody = async (request: Request): Promise<unknown> => {
        try {
          return await request.json()
        } catch {
          return null
        }
      }

      register({
        method: 'GET',
        path: '/relay',
        handler: () => json(relayClient.snapshot()),
      })
      register({
        method: 'GET',
        path: '/relay/token',
        handler: ({ audit }) => {
          audit?.('relay.token.read', 'relay')
          const snap = relayClient.snapshot(true)
          return new Response(
            JSON.stringify({ communication_token: snap['communication_token'] ?? '' }),
            {
              status: 200,
              headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
            },
          )
        },
      })
      register({
        method: 'POST',
        path: '/relay/connect',
        handler: async ({ request, audit }) => {
          const body = (await readBody(request)) as {
            relay_url?: string
            pairing_code?: string
          } | null
          const relayUrl = String(body?.relay_url ?? '').trim()
          const pairingCode = String(body?.pairing_code ?? '').trim()
          if (!relayUrl || !pairingCode) {
            return json({ detail: 'relay_url and pairing_code are required' }, 422)
          }
          try {
            const result = await relayClient.enroll(relayUrl, pairingCode)
            audit?.('relay.connect', String(result['instance_id'] ?? 'relay'))
            return json(result)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            audit?.('relay.connect', 'relay', 'failed', msg)
            return json({ detail: tr('api.relay.connect_failed', { error: msg }) }, 502)
          }
        },
      })
      register({
        method: 'POST',
        path: '/relay/test',
        handler: async ({ audit }) => {
          try {
            const result = await relayClient.test()
            audit?.('relay.test', 'relay')
            return json(result)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            return json({ detail: tr('api.relay.test_failed', { error: msg }) }, 502)
          }
        },
      })
      register({
        method: 'POST',
        path: '/relay/reconnect',
        handler: async ({ audit }) => {
          await relayClient.reconnect()
          audit?.('relay.reconnect', 'relay')
          return json({ accepted: true, ...relayClient.snapshot() }, 202)
        },
      })
      register({
        method: 'POST',
        path: '/relay/rotate-token',
        handler: async ({ audit }) => {
          try {
            const result = await relayClient.rotateToken()
            audit?.('relay.token.rotate', String(result['instance_id'] ?? 'relay'))
            return json(result)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            audit?.('relay.token.rotate', 'relay', 'failed', msg)
            return json({ detail: tr('api.relay.token_rotation_failed', { error: msg }) }, 502)
          }
        },
      })
      register({
        method: 'DELETE',
        path: '/relay',
        handler: async ({ audit }) => {
          const prevId = String(relayClient.snapshot()['instance_id'] ?? '')
          await relayClient.disconnect()
          audit?.('relay.disconnect', prevId || 'relay')
          return new Response(null, { status: 204 })
        },
      })

      ctx.services.provide(RELAY_STATUS_SERVICE, asRelayStatus(relayClient))
      ctx.services.provide(RELAY_CLIENT_SERVICE, relayClient)

      // Surface the relay session on /api/debug/tasks.
      ctx.extensionPoints.contribute(
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
        {
          id: 'relay-e2ee-client',
          category: 'relay',
          resolve: () => relayClient.snapshot(false),
        },
        { key: NET_RELAY_PLUGIN_ID, priority: 0 },
      )
      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/net-relay/src/web/index.tsx',
      })
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          clientBundle,
        },
        { key: 'settings' },
      )

      // Start the session on every activation; `start()` no-ops when relay is
      // disabled by config and `startFromConfig`-style gating happens inside.
      void ctx
        .task(() => relayClient.start(), 'net-relay:start')
        .catch((error: unknown) => {
          ctx.logger.warn(
            `Relay client start failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
    },
  }
}
