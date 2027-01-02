import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  type ChannelAdapter,
  type ChannelDescriptor,
  CHANNEL_SERVICE,
} from '@coworker/channel-contracts'
import { I18N_SERVICE } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  NODE_HOST_ENV_SERVICE,
  resolvePluginWebBundle,
  WEB_UI_EXTENSION_POINT,
} from '@coworker/server-contracts'
import { WEIXIN_PLUGIN_CONFIG_DEFAULTS, type WeixinPluginRuntimeConfig } from './config.js'
import { WEIXIN_I18N_NAMESPACE, WEIXIN_RUNTIME_LOCALES, trWeixin } from './i18n.js'
import { WeixinChannelManager } from './weixin/weixinManager.js'

export { WEIXIN_PLUGIN_CONFIG_DEFAULTS, weixinConfigFromSection } from './config.js'
export type { WeixinPluginRuntimeConfig } from './config.js'

export const WEIXIN_PLUGIN_ID = 'builtin:channel-weixin'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

function weixinPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

const weixinConfigSchema: PluginConfigSchema<WeixinPluginRuntimeConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { ...WEIXIN_PLUGIN_CONFIG_DEFAULTS } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'weixin plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    const numberField = (key: string, fallback: number): number | string => {
      const value = rec[key]
      if (value === undefined) return fallback
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        return `${key} must be a finite number >= 1`
      }
      return value
    }
    const enabled =
      rec['enabled'] === undefined ? WEIXIN_PLUGIN_CONFIG_DEFAULTS.enabled : rec['enabled']
    if (typeof enabled !== 'boolean') {
      return { ok: false, reason: 'enabled must be a boolean' }
    }
    const maxDownloadMb = numberField('maxDownloadMb', WEIXIN_PLUGIN_CONFIG_DEFAULTS.maxDownloadMb)
    if (typeof maxDownloadMb === 'string') return { ok: false, reason: maxDownloadMb }
    const maxUploadMb = numberField('maxUploadMb', WEIXIN_PLUGIN_CONFIG_DEFAULTS.maxUploadMb)
    if (typeof maxUploadMb === 'string') return { ok: false, reason: maxUploadMb }
    const uploadTimeoutSeconds = numberField(
      'uploadTimeoutSeconds',
      WEIXIN_PLUGIN_CONFIG_DEFAULTS.uploadTimeoutSeconds,
    )
    if (typeof uploadTimeoutSeconds === 'string') {
      return { ok: false, reason: uploadTimeoutSeconds }
    }
    return {
      ok: true,
      value: { enabled, maxDownloadMb, maxUploadMb, uploadTimeoutSeconds },
    }
  },
}

export interface WeixinPluginOptions {
  /** Optional data root override (tests/embedders); defaults to hostEnv storage resolution. */
  readonly dataDir?: string
  /** Optional legacy state directory hint/override for channel state files. */
  readonly stateDir?: string
  /** Optional workspace root override; defaults to hostEnv.workspaceRoot. */
  readonly workspaceRoot?: string
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
}

export interface WeixinStoragePaths {
  readonly dataDir: string
  readonly stateDir: string | undefined
  readonly workspaceRoot: string | undefined
  readonly legacy: boolean
}

export function resolveWeixinStoragePaths(
  options: Pick<WeixinPluginOptions, 'dataDir' | 'stateDir' | 'workspaceRoot'>,
  hostEnv:
    | {
        readonly dataDir: string
        readonly pluginDataDir?: string
        readonly workspaceRoot: string
      }
    | undefined,
): WeixinStoragePaths {
  if (options.dataDir !== undefined) {
    return {
      dataDir: options.dataDir,
      stateDir: options.stateDir,
      workspaceRoot: options.workspaceRoot,
      legacy: false,
    }
  }
  if (!hostEnv) {
    return {
      dataDir: process.cwd(),
      stateDir: options.stateDir,
      workspaceRoot: options.workspaceRoot,
      legacy: false,
    }
  }
  const legacyStateDir = options.stateDir ?? path.join(hostEnv.dataDir, 'memory')
  const legacyStatePresent = ['weixin_connections.json', 'weixin_state.json'].some((file) =>
    existsSync(path.join(legacyStateDir, file)),
  )
  const workspaceRoot = options.workspaceRoot ?? hostEnv.workspaceRoot
  if (legacyStatePresent) {
    return { dataDir: hostEnv.dataDir, stateDir: legacyStateDir, workspaceRoot, legacy: true }
  }
  const dataDir = hostEnv.pluginDataDir || hostEnv.dataDir
  return {
    dataDir,
    stateDir: path.join(dataDir, 'memory'),
    workspaceRoot,
    legacy: false,
  }
}

export const weixinDescriptor: ChannelDescriptor = {
  id: 'weixin',
  displayName: { 'zh-CN': '微信 Claw', en: 'Weixin Claw' },
  prefixes: ['weixin:'],
  requiresKnownParticipant: true,
  controlParticipants: ['weixin:control'],
  defaultHandoffTransparency: true,
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** JSON body of a POST, or `{}` when the request carried none. */
async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  return (await request.json().catch(() => ({}))) as Record<string, unknown>
}

/**
 * Weixin iLink channel plugin. Registration into the channel registry is
 * caller-bound: stopping this plugin revokes the channel and its long-poll
 * accounts. The QR-pairing management surface is registered directly on the
 * admin HTTP service under the plugin-owned `/channels/weixin` prefix.
 */
export function createWeixinPlugin(
  options: WeixinPluginOptions = {},
): CoworkerPlugin<WeixinPluginRuntimeConfig> {
  return {
    manifest: {
      id: WEIXIN_PLUGIN_ID,
      version: options.version ?? weixinPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Weixin Claw Channel',
      description: 'Weixin iLink long-polling channel adapter and QR pairing management',
      category: 'channels',
      localizedDisplayName: { 'zh-CN': '微信 Claw 频道', en: 'Weixin Claw Channel' },
      localizedDescription: {
        'zh-CN':
          '托管微信 Claw（iLink）长轮询频道适配器，提供扫码登录配对、连接管理与独立的配对管理路由。',
        en: 'Weixin Claw (iLink) long-polling channel with QR pairing, connection management, and admin routes.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/channel-weixin/README.md',
      requires: [CHANNEL_SERVICE.id, ADMIN_HTTP_SERVICE.id],
      optionalRequires: [NODE_HOST_ENV_SERVICE.id, I18N_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema: weixinConfigSchema,
    async apply(ctx) {
      ctx.i18n?.register(WEIXIN_I18N_NAMESPACE, WEIXIN_RUNTIME_LOCALES)
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const adminHttp = ctx.services.require(ADMIN_HTTP_SERVICE)
      const live = ctx.config.get()
      const hostEnv = ctx.services.optional(NODE_HOST_ENV_SERVICE)
      const paths = resolveWeixinStoragePaths(options, hostEnv)
      const { dataDir, stateDir, workspaceRoot } = paths
      if (paths.legacy) {
        ctx.logger.info(`Weixin channel keeps legacy storage: data=${dataDir} state=${stateDir}`)
      }
      const manager: ChannelAdapter & {
        reconfigure(config: WeixinPluginRuntimeConfig): void
        managementSnapshot(): unknown
        executeManagementCommand(command: string, body: Record<string, unknown>): Promise<unknown>
      } = new WeixinChannelManager({
        dataDir,
        stateDir,
        workspaceRoot,
        enabled: live.enabled,
        maxDownloadMb: live.maxDownloadMb,
        maxUploadMb: live.maxUploadMb,
        uploadTimeoutSeconds: live.uploadTimeoutSeconds,
      })

      // The channels provider wraps registration in a caller-bound effect, so
      // the adapter and its admin routes are revoked with this context.
      await channels.register(weixinDescriptor, manager, {
        promptInstructions: () => trWeixin('prompt.channel.weixin'),
      })
      ctx.config.onUpdate((next) => {
        manager.reconfigure(next)
      })

      // The pairing management surface keeps its historic URLs:
      // `/api/admin/channels/weixin/management` (snapshot) and
      // `/api/admin/channels/weixin/management/:command` (execute).
      adminHttp.registerRoute({
        method: 'GET',
        path: '/channels/weixin/management',
        handler: () => json(manager.managementSnapshot()),
      })
      adminHttp.registerRoute({
        method: 'POST',
        path: '/channels/weixin/management/:command',
        handler: async ({ request, params, audit }) => {
          const command = params['command'] ?? ''
          const body = await readJsonBody(request)
          try {
            const result = await manager.executeManagementCommand(command, body ?? {})
            audit?.(`channel.weixin.${command}`, 'weixin')
            return json(result)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            audit?.(`channel.weixin.${command}`, 'weixin', 'failed', msg)
            return json({ detail: msg }, 400)
          }
        },
      })

      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/channel-weixin/src/web/index.tsx',
      })
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'channel',
          surface: 'admin',
          clientBundle,
          channelMeta: {
            channelId: 'weixin',
            labelKey: 'channel.label',
            iconName: 'MessagesSquare',
          },
          locales: UI_LOCALES,
        },
        { key: 'channel' },
      )
    },
  }
}
