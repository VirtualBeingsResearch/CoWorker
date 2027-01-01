import {
  weixinConfigFromSection,
  weixinEnvRuntimeConfig,
  weixinInheritedSection,
} from './config.js'

/**
 * Assembly-injected legacy section bridge for the weixin channel plugin.
 * Keeps legacy `weixin.*` parsing, env folding and secret ownership inside the
 * plugin package; `packages/server` only aggregates the exported factories.
 */
export function createWeixinLegacyBridge(env: NodeJS.ProcessEnv = process.env) {
  return {
    pluginId: 'builtin:channel-weixin',
    triggers: ['weixin'] as const,
    map: (desired: Record<string, unknown>) => ({
      ...weixinConfigFromSection(desired['weixin'], weixinEnvRuntimeConfig(env)),
    }),
    buildInheritedSection: (currentEnv: NodeJS.ProcessEnv) => ({
      weixin: weixinInheritedSection(currentEnv),
    }),
    managedSections: ['weixin'] as const,
  }
}
