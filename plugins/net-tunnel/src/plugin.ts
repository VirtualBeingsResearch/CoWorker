import { createRequire } from 'node:module'
import path from 'node:path'
import {
  getLogger,
  loadAdminOverrides,
  renderQrPng,
  saveAdminOverrides,
  type RuntimeConfig,
} from '@coworker/core'
import { I18N_SERVICE } from '@coworker/i18n'
import { NET_TUNNEL_I18N_NAMESPACE, TUNNEL_RUNTIME_LOCALES, trTunnel as tr } from './i18n.js'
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
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  TUNNEL_STATUS_SERVICE,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
  type TunnelStatusService,
} from '@coworker/server-contracts'
import { TUNNEL_PLUGIN_CONFIG_DEFAULTS, type TunnelPluginConfig } from './config.js'
import { TunnelError, TunnelManager, type TunnelPhase } from './tunnelManager.js'

export {
  TunnelError,
  TunnelManager,
  type TunnelManagerOptions,
  type TunnelPhase,
  type TunnelTarget,
  quickTunnelUrl,
} from './tunnelManager.js'

const log = getLogger('server.net-tunnel')

export const NET_TUNNEL_PLUGIN_ID = 'builtin:net-tunnel'

const require = createRequire(import.meta.url)

function tunnelPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

/** Direct handle on the live tunnel supervisor for embedders and tests. */
export const TUNNEL_MANAGER_SERVICE = defineServiceToken<TunnelManager>(
  'builtin:net-tunnel.manager',
)

const tunnelConfigSchema: PluginConfigSchema<TunnelPluginConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { ...TUNNEL_PLUGIN_CONFIG_DEFAULTS } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'tunnel plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    const mode = rec['mode'] ?? TUNNEL_PLUGIN_CONFIG_DEFAULTS.mode
    if (mode !== 'off' && mode !== 'quick' && mode !== 'named') {
      return { ok: false, reason: 'mode must be "off", "quick", or "named"' }
    }
    const protocol = rec['protocol'] ?? TUNNEL_PLUGIN_CONFIG_DEFAULTS.protocol
    if (protocol !== 'auto' && protocol !== 'http2' && protocol !== 'quic') {
      return { ok: false, reason: 'protocol must be "auto", "http2", or "quic"' }
    }
    for (const key of ['token', 'public_url', 'binary'] as const) {
      if (rec[key] !== undefined && typeof rec[key] !== 'string') {
        return { ok: false, reason: `${key} must be a string` }
      }
    }
    const emails = rec['quick_allowed_emails'] ?? TUNNEL_PLUGIN_CONFIG_DEFAULTS.quick_allowed_emails
    if (!Array.isArray(emails) || emails.some((item) => typeof item !== 'string')) {
      return { ok: false, reason: 'quick_allowed_emails must be an array of strings' }
    }
    return {
      ok: true,
      value: {
        mode,
        token: (rec['token'] as string | undefined) ?? TUNNEL_PLUGIN_CONFIG_DEFAULTS.token,
        public_url:
          (rec['public_url'] as string | undefined) ?? TUNNEL_PLUGIN_CONFIG_DEFAULTS.public_url,
        protocol,
        binary: (rec['binary'] as string | undefined) ?? TUNNEL_PLUGIN_CONFIG_DEFAULTS.binary,
        quick_allowed_emails: [...emails],
      },
    }
  },
}

export interface NetTunnelPluginOptions {
  /** The live runtime config; the supervisor reads `config.tunnel`. */
  readonly config: RuntimeConfig
  /** Local server port the tunnel forwards to. */
  readonly port: number
  /** Optional data directory override hosting `tunnel_child.json` (tests/embedders). */
  readonly dataDir?: string
  /** Whether an explicit communication token is configured (tunnel prerequisite). */
  readonly isCommunicationTokenExplicit: () => boolean
  /** Whether the instance has completed first-run setup (tunnel prerequisite). */
  readonly isSetupComplete: () => boolean
  /** The public A2A endpoint encoded in `/tunnel/qr` (falls back to the tunnel URL). */
  readonly getQrEndpoint?: () => string | null
  /** Test/assembly override for the supervisor instance. */
  readonly createTunnelManager?: (deps: {
    config: RuntimeConfig
    port: number
    dataDir: string
  }) => TunnelManager
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
}

/**
 * Cloudflare tunnel plugin. Owns the `cloudflared` supervisor and the
 * `/api/admin/tunnel*` management routes (including the endpoint QR PNG);
 * stopping the plugin stops the child process and withdraws its routes and
 * status service atomically.
 */
export function createNetTunnelPlugin(
  options: NetTunnelPluginOptions,
): CoworkerPlugin<TunnelPluginConfig> {
  // Tracks the last `ctx.config` snapshot applied to `options.config.tunnel`
  // so reloading or re-enabling the plugin after `POST/DELETE /api/admin/tunnel`
  // does not overwrite fresh runtime settings with a stale startup snapshot.
  let lastObservedPluginConfig: TunnelPluginConfig | undefined
  const cloneTunnelConfig = (cfg: TunnelPluginConfig): TunnelPluginConfig => ({
    ...cfg,
    quick_allowed_emails: [...cfg.quick_allowed_emails],
  })
  const sameTunnelConfig = (a: TunnelPluginConfig, b: TunnelPluginConfig): boolean =>
    a.mode === b.mode &&
    a.token === b.token &&
    a.public_url === b.public_url &&
    a.protocol === b.protocol &&
    a.binary === b.binary &&
    a.quick_allowed_emails.length === b.quick_allowed_emails.length &&
    a.quick_allowed_emails.every((item, idx) => item === b.quick_allowed_emails[idx])

  return {
    manifest: {
      id: NET_TUNNEL_PLUGIN_ID,
      version: options.version ?? tunnelPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Tunnel',
      description: 'Cloudflare tunnel supervision with admin management routes and endpoint QR',
      category: 'network',
      localizedDisplayName: { 'zh-CN': 'Cloudflare Tunnel 隧道', en: 'Tunnel' },
      localizedDescription: {
        'zh-CN':
          '托管 cloudflared 子进程监督器，提供 Quick/Named Tunnel 连接、重连、测试与二维码端点分享。',
        en: 'Cloudflare tunnel supervision with quick/named connections, admin routes, and endpoint QR.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/net-tunnel/README.md',
      requires: [ADMIN_HTTP_SERVICE.id],
      optionalRequires: [NODE_HOST_ENV_SERVICE.id, I18N_SERVICE.id],
      secretConfigPaths: ['token'],
      providesServices: [TUNNEL_STATUS_SERVICE.id, TUNNEL_MANAGER_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema: tunnelConfigSchema,
    initialConfig: {
      mode: options.config.tunnel.mode,
      token: options.config.tunnel.token,
      public_url: options.config.tunnel.publicUrl,
      protocol: options.config.tunnel.protocol,
      binary: options.config.tunnel.binary,
      quick_allowed_emails: [...options.config.tunnel.quickAllowedEmails],
    },
    async apply(ctx) {
      ctx.i18n?.register(NET_TUNNEL_I18N_NAMESPACE, TUNNEL_RUNTIME_LOCALES)
      const syncTunnelConfig = (next: TunnelPluginConfig) => {
        options.config.tunnel.mode = next.mode
        options.config.tunnel.token = next.token.trim()
        options.config.tunnel.publicUrl = next.public_url.trim().replace(/\/+$/, '')
        options.config.tunnel.protocol = next.protocol
        options.config.tunnel.binary = next.binary.trim()
        options.config.tunnel.quickAllowedEmails = next.quick_allowed_emails
          .map((item) => item.trim())
          .filter(Boolean)
      }
      const currentPluginConfig = ctx.config.get()
      if (
        !lastObservedPluginConfig ||
        !sameTunnelConfig(currentPluginConfig, lastObservedPluginConfig)
      ) {
        syncTunnelConfig(currentPluginConfig)
        lastObservedPluginConfig = cloneTunnelConfig(currentPluginConfig)
      }
      ctx.config.onUpdate((next, _prev, controls) => {
        syncTunnelConfig(next)
        lastObservedPluginConfig = cloneTunnelConfig(next)
        controls.requestRestart()
      })
      const adminHttp = ctx.services.require(ADMIN_HTTP_SERVICE)
      const hostEnv = ctx.services.optional(NODE_HOST_ENV_SERVICE)
      const dataDir =
        options.dataDir ?? hostEnv?.pluginDataDir ?? hostEnv?.dataDir ?? options.config.dataDir
      const recordPath = path.join(dataDir, 'tunnel_child.json')
      const legacyRecordPath =
        !options.dataDir &&
        hostEnv &&
        path.resolve(path.join(hostEnv.dataDir, 'tunnel_child.json')) !== path.resolve(recordPath)
          ? path.join(hostEnv.dataDir, 'tunnel_child.json')
          : undefined
      const tunnelManager =
        options.createTunnelManager?.({
          config: options.config,
          port: options.port,
          dataDir,
        }) ??
        new TunnelManager({
          config: options.config,
          port: options.port,
          recordPath,
          ...(legacyRecordPath ? { legacyRecordPaths: [legacyRecordPath] } : {}),
        })
      ctx.effect(() => () => tunnelManager.stop(), 'net-tunnel:manager')

      const tunnelPrerequisites = () => ({
        communication_token: options.isCommunicationTokenExplicit(),
        setup_complete: options.isSetupComplete(),
      })
      const checkTunnelPrerequisites = (): string | null => {
        const pre = tunnelPrerequisites()
        if (!pre.setup_complete) {
          return tr('api.tunnel.setup_incomplete')
        }
        if (!pre.communication_token) {
          return tr('api.tunnel.communication_token_required')
        }
        return null
      }

      const persistTunnelSettings = (opts: {
        mode: 'off' | 'quick' | 'named'
        token?: string
        public_url?: string
        allowed_emails?: string[]
      }) => {
        const overrides = loadAdminOverrides(options.config.admin.configFile)
        const current =
          overrides['tunnel'] &&
          typeof overrides['tunnel'] === 'object' &&
          !Array.isArray(overrides['tunnel'])
            ? ({ ...(overrides['tunnel'] as Record<string, unknown>) } as Record<string, unknown>)
            : {}
        const emails = (opts.allowed_emails ?? []).map((s) => String(s).trim()).filter(Boolean)
        current['mode'] = opts.mode
        current['quick_allowed_emails'] = emails
        if (opts.mode === 'named') {
          current['public_url'] = (opts.public_url ?? '').trim().replace(/\/+$/, '')
          if (opts.token?.trim()) {
            current['token'] = opts.token.trim()
          }
        } else {
          current['public_url'] = ''
          delete current['token']
        }
        overrides['tunnel'] = current
        const pluginsSec =
          overrides['plugins'] &&
          typeof overrides['plugins'] === 'object' &&
          !Array.isArray(overrides['plugins'])
            ? ({ ...(overrides['plugins'] as Record<string, unknown>) } as Record<string, unknown>)
            : null
        const pluginConfigs =
          pluginsSec?.['config'] &&
          typeof pluginsSec['config'] === 'object' &&
          !Array.isArray(pluginsSec['config'])
            ? ({ ...(pluginsSec['config'] as Record<string, unknown>) } as Record<string, unknown>)
            : null
        const existingPluginCfg =
          pluginConfigs?.[NET_TUNNEL_PLUGIN_ID] &&
          typeof pluginConfigs[NET_TUNNEL_PLUGIN_ID] === 'object' &&
          !Array.isArray(pluginConfigs[NET_TUNNEL_PLUGIN_ID])
            ? ({
                ...(pluginConfigs[NET_TUNNEL_PLUGIN_ID] as Record<string, unknown>),
              } as Record<string, unknown>)
            : null
        if (pluginsSec && pluginConfigs && existingPluginCfg) {
          existingPluginCfg['mode'] = opts.mode
          existingPluginCfg['quick_allowed_emails'] = emails
          if (opts.mode === 'named') {
            existingPluginCfg['public_url'] = current['public_url']
            if (opts.token?.trim()) {
              existingPluginCfg['token'] = opts.token.trim()
            }
          } else {
            existingPluginCfg['public_url'] = ''
            delete existingPluginCfg['token']
          }
          pluginConfigs[NET_TUNNEL_PLUGIN_ID] = existingPluginCfg
          pluginsSec['config'] = pluginConfigs
          overrides['plugins'] = pluginsSec
        }
        saveAdminOverrides(options.config.admin.configFile, overrides)
        options.config.tunnel.mode = opts.mode
        options.config.tunnel.publicUrl = String(current['public_url'] ?? '')
        options.config.tunnel.quickAllowedEmails = emails
        if (opts.mode === 'named' && opts.token?.trim()) {
          options.config.tunnel.token = opts.token.trim()
        } else if (opts.mode !== 'named') {
          options.config.tunnel.token = ''
        }
      }

      const asTunnelStatus = (): TunnelStatusService => ({
        snapshot: () => {
          const snap = tunnelManager.snapshot()
          const rawUrl = typeof snap['url'] === 'string' ? snap['url'].trim() : ''
          const rawPublicUrl =
            typeof snap['public_url'] === 'string' ? snap['public_url'].trim() : ''
          return {
            mode: (snap['mode'] as 'off' | 'quick' | 'named') ?? 'off',
            configured: Boolean(snap['configured']),
            phase: String(snap['phase'] ?? 'stopped') as TunnelPhase,
            url: rawUrl || null,
            public_url: rawPublicUrl || null,
            token_configured: Boolean(snap['token_configured']),
            protocol: (snap['protocol'] as 'auto' | 'http2' | 'quic') ?? 'auto',
          }
        },
      })

      const register = (route: Parameters<typeof adminHttp.registerRoute>[0]) => {
        ctx.effect(() => adminHttp.registerRoute(route), `net-tunnel:${route.method}:${route.path}`)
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
        path: '/tunnel',
        handler: async () => {
          await tunnelManager.refreshBinary()
          return json({
            ...tunnelManager.snapshot(),
            prerequisites: tunnelPrerequisites(),
          })
        },
      })
      register({
        method: 'POST',
        path: '/tunnel/connect',
        handler: async ({ request, audit }) => {
          const prereqErr = checkTunnelPrerequisites()
          if (prereqErr) {
            return json({ detail: prereqErr }, 409)
          }
          const body = (await readBody(request)) as {
            mode?: string
            token?: string
            public_url?: string
            allowed_emails?: unknown
          } | null
          const mode = body?.mode === 'quick' || body?.mode === 'named' ? body.mode : null
          if (!mode) {
            return json({ detail: 'mode must be quick or named' }, 422)
          }
          const token = String(body?.token ?? '').trim() || options.config.tunnel.token.trim()
          const publicUrl = String(body?.public_url ?? '').trim() || options.config.tunnel.publicUrl
          const allowedEmails = Array.isArray(body?.allowed_emails)
            ? body.allowed_emails.map((s) => String(s).trim()).filter(Boolean)
            : []
          try {
            const snapshot = await tunnelManager.connect({
              mode,
              token,
              publicUrl,
              allowedEmails,
            })
            persistTunnelSettings({
              mode,
              token,
              public_url: publicUrl,
              allowed_emails: allowedEmails,
            })
            audit?.('tunnel.connect', mode)
            return json({ ...snapshot, prerequisites: tunnelPrerequisites() })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            audit?.('tunnel.connect', mode, 'failed', msg)
            return json({ detail: msg }, err instanceof TunnelError ? 409 : 500)
          }
        },
      })
      register({
        method: 'POST',
        path: '/tunnel/reconnect',
        handler: async ({ audit }) => {
          const prereqErr = checkTunnelPrerequisites()
          if (prereqErr) {
            return json({ detail: prereqErr }, 409)
          }
          try {
            const snapshot = await tunnelManager.reconnect()
            audit?.('tunnel.reconnect', 'tunnel')
            return json({ accepted: true, ...snapshot }, 202)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            audit?.('tunnel.reconnect', 'tunnel', 'failed', msg)
            return json({ detail: msg }, err instanceof TunnelError ? 409 : 500)
          }
        },
      })
      register({
        method: 'POST',
        path: '/tunnel/test',
        handler: async ({ audit }) => {
          try {
            const result = await tunnelManager.test()
            audit?.('tunnel.test', String(result['url'] ?? 'tunnel'))
            return json(result)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            return json({ detail: msg }, err instanceof TunnelError ? 409 : 500)
          }
        },
      })
      register({
        method: 'DELETE',
        path: '/tunnel',
        handler: async ({ audit }) => {
          await tunnelManager.stop()
          persistTunnelSettings({ mode: 'off' })
          audit?.('tunnel.disconnect', 'tunnel')
          return new Response(null, { status: 204 })
        },
      })
      const serveQr = (request: Request): Promise<Response> => {
        const url = (tunnelManager.url || options.getQrEndpoint?.() || '').trim()
        if (!url) {
          return Promise.resolve(json({ detail: 'Tunnel URL is not active' }, 404))
        }
        const wantsJson =
          new URL(request.url).searchParams.get('format') === 'json' ||
          Boolean(request.headers.get('accept')?.includes('application/json'))
        return renderQrPng(url).then((png) =>
          wantsJson
            ? new Response(
                JSON.stringify({
                  data_url: `data:image/png;base64,${png.toString('base64')}`,
                }),
                {
                  status: 200,
                  headers: {
                    'content-type': 'application/json',
                    'cache-control': 'no-store',
                  },
                },
              )
            : new Response(new Uint8Array(png), {
                status: 200,
                headers: {
                  'content-type': 'image/png',
                  'content-length': String(png.length),
                  'cache-control': 'no-store',
                },
              }),
        )
      }
      register({ method: 'GET', path: '/tunnel/qr', handler: ({ request }) => serveQr(request) })
      register({
        method: 'GET',
        path: '/tunnel/qr.png',
        handler: ({ request }) => serveQr(request),
      })

      ctx.services.provide(TUNNEL_STATUS_SERVICE, asTunnelStatus())
      ctx.services.provide(TUNNEL_MANAGER_SERVICE, tunnelManager)

      // Surface the tunnel supervisor on /api/debug/tasks.
      ctx.extensionPoints.contribute(
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
        {
          id: 'cloudflare-tunnel',
          category: 'tunnel',
          resolve: () => tunnelManager.snapshot(),
        },
        { key: NET_TUNNEL_PLUGIN_ID, priority: 0 },
      )

      // Publish the active tunnel as a generic endpoint candidate so remote
      // access views see it without importing host internals. The IM network
      // view normalizes this URL onto its A2A surface itself.
      ctx.extensionPoints.contribute(
        NETWORK_ENDPOINT_CANDIDATES_EXTENSION_POINT,
        {
          id: NET_TUNNEL_PLUGIN_ID,
          resolve: () => {
            const snap = tunnelManager.snapshot()
            const url = typeof snap['url'] === 'string' ? snap['url'].trim() : ''
            const phase = String(snap['phase'] ?? 'stopped')
            if (!url || (phase !== 'running' && phase !== 'starting')) return []
            return [{ kind: 'tunnel', label: 'Cloudflare Tunnel', url }]
          },
        },
        { key: NET_TUNNEL_PLUGIN_ID, priority: 0 },
      )
      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/net-tunnel/src/web/index.tsx',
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
      log.debug?.('net-tunnel plugin applied')

      // Start from config on every activation (initial boot, re-enable, reload);
      // `startFromConfig` no-ops when no tunnel is configured and reports its
      // own failures non-fatally.
      void ctx
        .task(() => tunnelManager.startFromConfig(), 'net-tunnel:start')
        .catch((error: unknown) => {
          ctx.logger.warn(
            `Tunnel start failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
    },
  }
}
