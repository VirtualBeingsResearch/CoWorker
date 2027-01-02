import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { type ChannelDescriptor, CHANNEL_SERVICE } from '@coworker/channel-contracts'
import { I18N_SERVICE } from '@coworker/i18n'
import {
  TOOL_SERVICE,
  type AgentRuntime,
  type CommunicationTokenRegistry,
  type PersonStore,
  type ShortTermMemory,
} from '@coworker/core'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  NODE_HOST_ENV_SERVICE,
  PUBLIC_HTTP_SERVICE,
  SERVER_RUNTIME_INFO_SERVICE,
  WEB_UI_EXTENSION_POINT,
} from '@coworker/server-contracts'
import {
  OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS,
  type OpenAiCompatPluginRuntimeConfig,
} from './config.js'
import { OpenAIChannel, createClientTool } from './openai/openai.js'
import type { ExtraTokenStore } from './openai/openaiTokens.js'
import { createOpenAICompatService } from './openaiCompat.js'
import {
  OPENAI_COMPAT_I18N_NAMESPACE,
  OPENAI_COMPAT_RUNTIME_LOCALES,
  trOpenAiCompat,
} from './i18n.js'

export { OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS, openaiCompatConfigFromApiSection } from './config.js'
export type { OpenAiCompatPluginRuntimeConfig } from './config.js'

export const OPENAI_COMPAT_PLUGIN_ID = 'builtin:channel-openai-compat'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

function openAiCompatPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

export const openaiCompatDescriptor: ChannelDescriptor = {
  id: 'openai',
  displayName: { 'zh-CN': 'OpenAI 兼容 API', en: 'OpenAI-Compatible API' },
  prefixes: ['openai:'],
  requiresKnownParticipant: true,
  controlParticipants: ['openai:control'],
}

const openaiCompatConfigSchema: PluginConfigSchema<OpenAiCompatPluginRuntimeConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { ...OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'openai-compat plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    const pick = (key: string, fallback: number, min: number, max: number): number | string => {
      const value = rec[key]
      if (value === undefined) return fallback
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        return `${key} must be a finite number between ${min} and ${max}`
      }
      return Math.floor(value)
    }
    const timeoutSeconds = pick(
      'timeoutSeconds',
      OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS.timeoutSeconds,
      1,
      3600,
    )
    if (typeof timeoutSeconds === 'string') return { ok: false, reason: timeoutSeconds }
    const toolResultFoldChars = pick(
      'toolResultFoldChars',
      OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS.toolResultFoldChars,
      1,
      1_000_000,
    )
    if (typeof toolResultFoldChars === 'string') return { ok: false, reason: toolResultFoldChars }
    return { ok: true, value: { timeoutSeconds, toolResultFoldChars } }
  },
}

function hasExistingData(dir: string): boolean {
  try {
    return existsSync(dir) && readdirSync(dir).length > 0
  } catch {
    return false
  }
}

export interface OpenAiCompatPluginOptions {
  /** The agent runtime serving `/v1` turns (pinned slices, usage, stepping). */
  readonly runtime: AgentRuntime
  /** Communication-token registry used for `/v1` bearer auth. */
  readonly tokens: CommunicationTokenRegistry
  /** Optional instance data directory override (tests/embedders). */
  readonly dataDir?: string
  /** Optional legacy state directory hint/override for persisted channel state. */
  readonly stateDir?: string
  /** The agent's short-term memory; request slices are pinned there. */
  readonly getShortTerm?: () => ShortTermMemory | null
  /** People store backing `openai:control` token bindings. */
  readonly getPersonStore?: () => PersonStore | null
  /** Builds the extra communication-token store the channel may write. */
  readonly createExtraTokenStore?: () => ExtraTokenStore
  /** Overrides the manifest version; defaults to the plugin package version. */
  readonly version?: string
}

export interface OpenAiCompatStoragePaths {
  readonly detailsDir: string
  readonly attachmentsDir: string
  readonly legacy: boolean
}

export function resolveOpenAiCompatStoragePaths(
  options: Pick<OpenAiCompatPluginOptions, 'dataDir' | 'stateDir'>,
  hostEnv:
    | {
        readonly dataDir: string
        readonly pluginDataDir?: string
      }
    | undefined,
): OpenAiCompatStoragePaths {
  if (options.dataDir !== undefined) {
    const dataDir = options.dataDir
    return {
      detailsDir: path.join(options.stateDir ?? path.join(dataDir, 'memory'), 'openai_details'),
      attachmentsDir: path.join(dataDir, 'attachments'),
      legacy: false,
    }
  }
  if (!hostEnv) {
    const dataDir = process.cwd()
    return {
      detailsDir: path.join(options.stateDir ?? path.join(dataDir, 'memory'), 'openai_details'),
      attachmentsDir: path.join(dataDir, 'attachments'),
      legacy: false,
    }
  }
  const legacyStateDir = options.stateDir ?? path.join(hostEnv.dataDir, 'memory')
  const legacyDetailsDir = path.join(legacyStateDir, 'openai_details')
  const legacyAttachmentsDir = path.join(hostEnv.dataDir, 'attachments')
  const pluginDataDir = hostEnv.pluginDataDir || hostEnv.dataDir
  const keepLegacyDetails = hasExistingData(legacyDetailsDir)
  // The legacy attachments directory is shared across channels/core, so a
  // non-empty folder there is not evidence of an older OpenAI-compat install.
  const keepLegacyAttachments = keepLegacyDetails
  return {
    detailsDir: keepLegacyDetails ? legacyDetailsDir : path.join(pluginDataDir, 'openai_details'),
    attachmentsDir: keepLegacyAttachments
      ? legacyAttachmentsDir
      : path.join(pluginDataDir, 'attachments'),
    legacy: keepLegacyDetails || keepLegacyAttachments,
  }
}

/**
 * OpenAI-compatible `/v1` endpoint plugin. It owns the `OpenAIChannel` that
 * serves both the HTTP API and the `call_client_tool` tool across the
 * `main`/`sprite` tool scopes; stopping the plugin revokes the channel, the
 * `/v1` routes, and the client tool from every domain.
 */
export function createOpenAiCompatChannelPlugin(
  options: OpenAiCompatPluginOptions,
): CoworkerPlugin<OpenAiCompatPluginRuntimeConfig> {
  return {
    manifest: {
      id: OPENAI_COMPAT_PLUGIN_ID,
      version: options.version ?? openAiCompatPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'OpenAI-Compatible API',
      description: 'OpenAI-compatible /v1 chat completions endpoint with client tool bridge',
      category: 'channels',
      localizedDisplayName: { 'zh-CN': 'OpenAI 兼容 API', en: 'OpenAI-Compatible API' },
      localizedDescription: {
        'zh-CN':
          '提供兼容 OpenAI Chat Completions 协议的 /v1 端点，并向工具作用域提供 call_client_tool 桥接。',
        en: 'Serves /v1 OpenAI-compatible Chat Completions endpoints and the call_client_tool bridge.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/channel-openai-compat/README.md',
      requires: [CHANNEL_SERVICE.id, TOOL_SERVICE.id, PUBLIC_HTTP_SERVICE.id],
      optionalRequires: [
        // Host data directories; explicit plugin options take precedence and
        // pure unit-test hosts fall back to the process working directory.
        NODE_HOST_ENV_SERVICE.id,
        // Setup-mode gating of the public `/v1` routes; a bare test host
        // without the runtime-info service never gates.
        SERVER_RUNTIME_INFO_SERVICE.id,
        I18N_SERVICE.id,
      ],
      defaultEnabled: true,
    },
    configSchema: openaiCompatConfigSchema,
    async apply(ctx) {
      ctx.i18n?.register(OPENAI_COMPAT_I18N_NAMESPACE, OPENAI_COMPAT_RUNTIME_LOCALES)
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const tools = ctx.services.require(TOOL_SERVICE)
      const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
      const live = ctx.config.get()

      const hostEnv = ctx.services.optional(NODE_HOST_ENV_SERVICE)
      const storage = resolveOpenAiCompatStoragePaths(options, hostEnv)
      if (storage.legacy) {
        ctx.logger.info(
          `OpenAI-compatible channel keeps legacy storage: details=${storage.detailsDir} attachments=${storage.attachmentsDir}`,
        )
      }

      const channel = new OpenAIChannel({
        timeoutMs: Math.max(1, live.timeoutSeconds) * 1000,
        toolResultFoldChars: live.toolResultFoldChars,
        detailsDir: storage.detailsDir,
      })
      // Images sent with a request are stored under the data directory, not
      // the system temporary directory.
      channel.setAttachmentsDir(storage.attachmentsDir)
      const shortTerm = options.getShortTerm?.()
      if (shortTerm) channel.setShortTerm(shortTerm)
      channel.setPersonStore(options.getPersonStore?.() ?? null)
      const extraTokenStore = options.createExtraTokenStore?.()
      if (extraTokenStore) channel.setExtraTokenStore(extraTokenStore)

      // The channels provider wraps registration in a caller-bound effect, so
      // the adapter is revoked with this context.
      await channels.register(openaiCompatDescriptor, channel, {
        promptInstructions: () => trOpenAiCompat('prompt.channel.openai'),
      })
      ctx.config.onUpdate((next) => {
        channel.setTimeoutSeconds(next.timeoutSeconds)
        channel.setToolResultFoldChars(next.toolResultFoldChars)
      })

      // The `/v1` prefix is reserved for this plugin; the server assembly
      // grants the ownership rule on the public dispatcher. The routes answer
      // for themselves during first-run setup (`allowBeforeSetup`): an
      // OpenAI-style `503 setup_required` JSON error instead of the console
      // redirect the host middleware would send.
      const service = createOpenAICompatService({
        runtime: options.runtime,
        tokens: options.tokens,
        openaiChannel: channel,
      })
      const serverInfo = ctx.services.optional(SERVER_RUNTIME_INFO_SERVICE)
      publicHttp.registerRoute({
        method: 'ALL',
        path: '/v1/*',
        allowBeforeSetup: true,
        handler: ({ request }) => {
          if (request.method !== 'OPTIONS' && serverInfo?.isSetupMode() === true) {
            return Response.json(
              {
                error: {
                  message: trOpenAiCompat('api.openai.setup_required'),
                  type: 'invalid_request_error',
                  code: 'setup_required',
                },
              },
              { status: 503 },
            )
          }
          return service.fetch(request)
        },
      })

      // `call_client_tool` exists per tool scope; its native-name guard reads
      // the scope's own registry through the injected `toolNames` accessor.
      if (!tools.registerScopedFactory) {
        throw new Error('TOOL_SERVICE does not expose registerScopedFactory')
      }
      tools.registerScopedFactory((scope) => {
        if (scope.kind === 'bubble') {
          // Bubbles derive the main line's registry and inherit its tool.
          return null
        }
        const clientTool = createClientTool(channel, () => new Set(scope.toolNames?.() ?? []))
        return { tools: [clientTool] }
      })

      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          declarativeConfig: {
            binding: { mode: 'plugin_config', pluginId: OPENAI_COMPAT_PLUGIN_ID },
            settingsGroup: 'channels',
            navId: 'openai-compat',
            titleKey: 'title',
            descriptionKey: 'description',
            order: 40,
            cards: [
              {
                id: 'compat',
                titleKey: 'card.compat.title',
                descriptionKey: 'card.compat.description',
                fields: [
                  {
                    key: 'timeoutSeconds',
                    type: 'integer',
                    defaultValue: 180,
                    labelKey: 'field.compat_timeout_seconds.label',
                    hintKey: 'field.compat_timeout_seconds.hint',
                    hotReload: true,
                    min: 1,
                    max: 3600,
                    step: 1,
                  },
                  {
                    key: 'toolResultFoldChars',
                    type: 'integer',
                    defaultValue: 2000,
                    labelKey: 'field.compat_tool_result_fold_chars.label',
                    hintKey: 'field.compat_tool_result_fold_chars.hint',
                    hotReload: true,
                    min: 1,
                    max: 1_000_000,
                    step: 1,
                  },
                ],
              },
            ],
          },
          channelMeta: {
            channelId: 'openai',
            labelKey: 'channel.label',
            iconName: 'Plug',
          },
          locales: UI_LOCALES,
        },
        { key: 'settings' },
      )
    },
  }
}
