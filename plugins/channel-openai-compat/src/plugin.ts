import { createRequire } from 'node:module'
import path from 'node:path'
import { type ChannelDescriptor, CHANNEL_SERVICE } from '@coworker/channel-contracts'
import { tr } from '@coworker/i18n'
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

export { OPENAI_COMPAT_PLUGIN_CONFIG_DEFAULTS, openaiCompatConfigFromApiSection } from './config.js'
export type { OpenAiCompatPluginRuntimeConfig } from './config.js'

export const OPENAI_COMPAT_PLUGIN_ID = 'builtin:channel-openai-compat'

const require = createRequire(import.meta.url)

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

export interface OpenAiCompatPluginOptions {
  /** The agent runtime serving `/v1` turns (pinned slices, usage, stepping). */
  readonly runtime: AgentRuntime
  /** Communication-token registry used for `/v1` bearer auth. */
  readonly tokens: CommunicationTokenRegistry
  /** Instance data directory hosting the request attachment store. */
  readonly dataDir?: string
  /** Directory for persisted channel state; `<dataDir>/memory` unless set. */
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
      ],
      defaultEnabled: true,
    },
    configSchema: openaiCompatConfigSchema,
    async apply(ctx) {
      const channels = ctx.services.require(CHANNEL_SERVICE)
      const tools = ctx.services.require(TOOL_SERVICE)
      const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
      const live = ctx.config.get()

      // Persisted compatibility paths: fold details live next to the memory
      // database (`<memoryDb>/openai_details`, as before the plugin migration)
      // and uploaded attachments under the instance data directory.
      const hostEnv = ctx.services.optional(NODE_HOST_ENV_SERVICE)
      const dataDir = options.dataDir ?? hostEnv?.dataDir ?? process.cwd()
      const channel = new OpenAIChannel({
        timeoutMs: Math.max(1, live.timeoutSeconds) * 1000,
        toolResultFoldChars: live.toolResultFoldChars,
        detailsDir: path.join(options.stateDir ?? path.join(dataDir, 'memory'), 'openai_details'),
      })
      // Images sent with a request are stored under the data directory, not
      // the system temporary directory.
      channel.setAttachmentsDir(path.join(dataDir, 'attachments'))
      const shortTerm = options.getShortTerm?.()
      if (shortTerm) channel.setShortTerm(shortTerm)
      channel.setPersonStore(options.getPersonStore?.() ?? null)
      const extraTokenStore = options.createExtraTokenStore?.()
      if (extraTokenStore) channel.setExtraTokenStore(extraTokenStore)

      // The channels provider wraps registration in a caller-bound effect, so
      // the adapter is revoked with this context.
      await channels.register(openaiCompatDescriptor, channel, {
        promptInstructions: () => tr('prompt.channel.openai'),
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
                  message: tr('api.openai.setup_required'),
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
            binding: {
              mode: 'legacy_group',
              group: 'api',
              keys: ['compat_timeout_seconds', 'compat_tool_result_fold_chars'],
            },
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
                    key: 'compat_timeout_seconds',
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
                    key: 'compat_tool_result_fold_chars',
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
          locales: {
            'zh-CN': {
              title: 'OpenAI 兼容接口',
              description: '管理 /v1 Chat Completions 兼容端点与 call_client_tool 桥接参数。',
              'channel.label': 'OpenAI 兼容 API',
              'card.compat.title': '兼容接口参数',
              'card.compat.description': '请求超时与工具结果折叠阈值，保存后立即生效。',
              'field.compat_timeout_seconds.label': 'OpenAI 兼容请求超时（秒）',
              'field.compat_timeout_seconds.hint':
                '单次 /v1 兼容请求等待完成的最长秒数（1–3600）。',
              'field.compat_tool_result_fold_chars.label': '工具结果折叠阈值（字符）',
              'field.compat_tool_result_fold_chars.hint':
                '单个工具结果超过该字符数时折叠为可读的详情文件，避免占满上下文。',
            },
            en: {
              title: 'OpenAI-Compatible API',
              description:
                'Configure the /v1 Chat Completions compatibility endpoint and call_client_tool bridge.',
              'channel.label': 'OpenAI-Compatible API',
              'card.compat.title': 'Compatibility Parameters',
              'card.compat.description':
                'Request timeout and tool-result folding threshold; applied immediately on save.',
              'field.compat_timeout_seconds.label': 'OpenAI-compatible request timeout (seconds)',
              'field.compat_timeout_seconds.hint':
                'Maximum seconds a /v1 compatibility request waits to complete (1–3600).',
              'field.compat_tool_result_fold_chars.label': 'Tool result folding threshold (chars)',
              'field.compat_tool_result_fold_chars.hint':
                'Tool results longer than this character count fold into a readable detail file to preserve context.',
            },
          },
        },
        { key: 'settings' },
      )
    },
  }
}
