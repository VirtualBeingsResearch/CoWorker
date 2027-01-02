import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
} from '@coworker/server-contracts'

export const FULLSTACK_EXAMPLE_PLUGIN_ID = 'local:fullstack-example'

export const STRICT_STANDALONE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"

export interface FullstackExampleConfig {
  readonly greeting?: string
  readonly mode?: 'compact' | 'detailed'
  readonly useCustomEndpoint?: boolean
  readonly endpointUrl?: string
  readonly apiKey?: string
}

const configSchema: PluginConfigSchema<FullstackExampleConfig> = {
  validate(raw) {
    if (raw === undefined || raw === null) return { ok: true, value: {} }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'Configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    if (rec['greeting'] !== undefined && typeof rec['greeting'] !== 'string') {
      return { ok: false, reason: 'greeting must be a string' }
    }
    if (rec['mode'] !== undefined && rec['mode'] !== 'compact' && rec['mode'] !== 'detailed') {
      return { ok: false, reason: 'mode must be "compact" or "detailed"' }
    }
    if (rec['useCustomEndpoint'] !== undefined && typeof rec['useCustomEndpoint'] !== 'boolean') {
      return { ok: false, reason: 'useCustomEndpoint must be a boolean' }
    }
    if (rec['endpointUrl'] !== undefined && typeof rec['endpointUrl'] !== 'string') {
      return { ok: false, reason: 'endpointUrl must be a string' }
    }
    if (rec['apiKey'] !== undefined && typeof rec['apiKey'] !== 'string') {
      return { ok: false, reason: 'apiKey must be a string' }
    }
    return { ok: true, value: { ...rec } as FullstackExampleConfig }
  },
}

export interface FullstackExamplePluginOptions {
  /** Override package root when resolving `locales/` and `standalone/` (primarily for tests). */
  readonly packageRoot?: string
  /** Override `resolvePluginWebBundle()` when testing Node registration before a web build. */
  readonly skipClientBundle?: boolean
}

function readLocaleFile(packageRoot: string, lang: 'zh-CN' | 'en'): Record<string, string> {
  return JSON.parse(
    readFileSync(path.join(packageRoot, 'locales', `${lang}.json`), 'utf8'),
  ) as Record<string, string>
}

export function createFullstackExamplePlugin(
  options: FullstackExamplePluginOptions = {},
): CoworkerPlugin<FullstackExampleConfig> {
  const packageRoot =
    options.packageRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

  return {
    manifest: {
      id: FULLSTACK_EXAMPLE_PLUGIN_ID,
      version: '0.1.0',
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'local',
      target: 'node',
      displayName: 'Full-Stack Example Plugin',
      description: 'Reference external plugin covering Tier 1, Tier 2 (/admin & /), and Tier 3.',
      category: 'tools',
      localizedDisplayName: {
        'zh-CN': '全栈示例插件',
        en: 'Full-Stack Example Plugin',
      },
      localizedDescription: {
        'zh-CN': '展示 Tier 1 声明式配置、Tier 2 动态 ESM 前端与 Tier 3 独立页面的外部参考插件。',
        en: 'Reference external plugin covering Tier 1, Tier 2 (/admin & /), and Tier 3.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/examples/fullstack-plugin/README.md',
      optionalRequires: [ADMIN_HTTP_SERVICE.id],
      secretConfigPaths: ['apiKey'],
      defaultEnabled: true,
    },
    configSchema,
    apply(ctx) {
      let liveConfig: FullstackExampleConfig = ctx.config.get()
      ctx.config.onUpdate((next) => {
        liveConfig = next
      })

      // Optional admin JSON endpoint scoped strictly to this plugin and the
      // `server:admin` provider lifecycle via `services.inject()`.
      ctx.services.inject([ADMIN_HTTP_SERVICE], (subCtx) => {
        const adminHttp = subCtx.services.require(ADMIN_HTTP_SERVICE)
        adminHttp.registerRoute({
          method: 'GET',
          path: '/fullstack-example/status',
          handler: () =>
            new Response(
              JSON.stringify({
                pluginId: FULLSTACK_EXAMPLE_PLUGIN_ID,
                status: 'ok',
                greeting: liveConfig.greeting ?? 'Hello from external plugin',
                mode: liveConfig.mode ?? 'compact',
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json; charset=utf-8' },
              },
            ),
        })
      })

      const locales = {
        'zh-CN': readLocaleFile(packageRoot, 'zh-CN'),
        en: readLocaleFile(packageRoot, 'en'),
      }

      // Tier 1: declarative settings form stored under plugins.config.local:fullstack-example.
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          declarativeConfig: {
            binding: { mode: 'plugin_config', pluginId: FULLSTACK_EXAMPLE_PLUGIN_ID },
            settingsGroup: 'plugins',
            navId: 'fullstack-example',
            titleKey: 'settings.title',
            descriptionKey: 'settings.description',
            order: 90,
            cards: [
              {
                id: 'general',
                titleKey: 'settings.card.general.title',
                descriptionKey: 'settings.card.general.description',
                fields: [
                  {
                    key: 'greeting',
                    type: 'string',
                    labelKey: 'settings.field.greeting.label',
                    hintKey: 'settings.field.greeting.hint',
                    placeholderKey: 'settings.field.greeting.placeholder',
                    hotReload: true,
                  },
                  {
                    key: 'mode',
                    type: 'select',
                    labelKey: 'settings.field.mode.label',
                    hotReload: true,
                    options: [
                      { value: 'compact', labelKey: 'settings.field.mode.option.compact' },
                      { value: 'detailed', labelKey: 'settings.field.mode.option.detailed' },
                    ],
                  },
                  {
                    key: 'useCustomEndpoint',
                    type: 'boolean',
                    labelKey: 'settings.field.customEndpoint.label',
                    hotReload: true,
                  },
                  {
                    key: 'endpointUrl',
                    type: 'string',
                    labelKey: 'settings.field.endpointUrl.label',
                    placeholderKey: 'settings.field.endpointUrl.placeholder',
                    hotReload: true,
                    visibleWhen: { key: 'useCustomEndpoint', equals: true },
                  },
                  {
                    key: 'apiKey',
                    type: 'secret',
                    labelKey: 'settings.field.apiKey.label',
                    hintKey: 'settings.field.apiKey.hint',
                    hotReload: true,
                  },
                ],
              },
            ],
          },
          locales,
        },
        { key: 'settings' },
      )

      // Tier 2 (embedded ESM on /admin and /) + Tier 3 (standalone page at /p/fullstack-example).
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'app',
          surface: 'both',
          principals: ['anonymous', 'authenticated', 'admin'],
          ...(options.skipClientBundle
            ? {}
            : { clientBundle: resolvePluginWebBundle(import.meta.url) }),
          standalonePage: {
            slug: 'fullstack-example',
            rootDir: path.join(packageRoot, 'standalone'),
            principals: ['anonymous', 'authenticated', 'admin'],
            csp: STRICT_STANDALONE_CSP,
            entryLink: {
              surface: 'both',
              labelKey: 'standalone.link',
              order: 90,
            },
          },
          locales,
        },
        { key: 'app' },
      )
    },
  }
}
