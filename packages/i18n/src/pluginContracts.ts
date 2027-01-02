import { createRequire } from 'node:module'
import {
  PLUGIN_API_VERSION,
  defineServiceToken,
  type CoworkerPlugin,
  type Dispose,
  type PluginHostContext,
} from '@coworker/plugin-sdk'
import { registerPluginCatalog, trPlugin } from './index.js'

export interface I18nService {
  register(
    namespace: string,
    dictionaries: { 'zh-CN': Record<string, string>; en: Record<string, string> },
  ): Dispose
  t(namespace: string, key: string, params?: Record<string, unknown>): string
}

export const I18N_SERVICE = defineServiceToken<I18nService>('i18n:registry')
export const I18N_SERVICE_SHORTCUT = 'i18n' as const
export const I18N_PROVIDER_PLUGIN_ID = 'builtin:i18n-provider'

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly i18n?: I18nService
  }
}

export interface I18nProviderOptions {
  readonly service?: I18nService
  readonly version?: string
}

let cachedI18nVersion: string | null = null

function i18nPackageVersion(): string {
  if (cachedI18nVersion !== null) return cachedI18nVersion
  const require = createRequire(import.meta.url)
  for (const candidate of ['../package.json', './package.json']) {
    try {
      const pkg = require(candidate) as { version?: unknown }
      if (typeof pkg.version === 'string' && pkg.version.trim()) {
        cachedI18nVersion = pkg.version.trim()
        return cachedI18nVersion
      }
    } catch {
      // Try next relative path.
    }
  }
  cachedI18nVersion = '0.0.0'
  return cachedI18nVersion
}

/**
 * Provides `i18n:registry` via `provideBound` so plugin dictionaries are
 * registered inside `callerCtx.effect()` and removed with the calling plugin.
 */
export function provideI18nService(ctx: PluginHostContext, service: I18nService): string {
  ctx.services.provideBound(
    I18N_SERVICE,
    (callerCtx) => ({
      register: (namespace, dictionaries) =>
        callerCtx.effect(() => service.register(namespace, dictionaries), `i18n:${namespace}`),
      t: (namespace, key, params) => service.t(namespace, key, params),
    }),
    { shortcut: I18N_SERVICE_SHORTCUT },
  )
  return I18N_SERVICE.id
}

/**
 * I18n-owned built-in provider plugin exposing caller-bound `i18n:registry`.
 */
export function createI18nProvider(options: I18nProviderOptions = {}): CoworkerPlugin {
  const service: I18nService = options.service ?? {
    register: (namespace, dictionaries) => registerPluginCatalog(namespace, dictionaries),
    t: (namespace, key, params) => trPlugin(namespace, key, params),
  }

  return {
    manifest: {
      id: I18N_PROVIDER_PLUGIN_ID,
      version: options.version ?? i18nPackageVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'CoWorker I18n Services',
      description: 'Provides caller-bound plugin localization catalog registration and translation',
      category: 'core',
      localizedDisplayName: { 'zh-CN': 'CoWorker 国际化服务', en: 'CoWorker I18n Services' },
      localizedDescription: {
        'zh-CN': '提供按调用方绑定的插件本地化字典注册与翻译。',
        en: 'Provides caller-bound plugin localization catalog registration and translation.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/docs/development/plugins.md',
      providesServices: [I18N_SERVICE.id],
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      provideI18nService(ctx, service)
    },
  }
}
