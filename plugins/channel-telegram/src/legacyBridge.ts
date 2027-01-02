import { telegramConfigFromSection, telegramInheritedSection } from './config.js'

/**
 * Assembly-injected legacy section bridge for the Telegram channel plugin.
 * Keeps legacy `telegram.*` parsing, env folding and secret ownership inside
 * the plugin package; `packages/server` only aggregates the factories.
 */
export function createTelegramLegacyBridge() {
  return {
    pluginId: 'builtin:channel-telegram',
    triggers: ['telegram'] as const,
    map: (desired: Record<string, unknown>) => ({
      ...telegramConfigFromSection(desired['telegram']),
    }),
    buildInheritedSection: (env: NodeJS.ProcessEnv) => ({
      telegram: telegramInheritedSection(env),
    }),
    atomicMapPaths: ['telegram.bots'] as const,
    secretRelPaths: ['telegram.bots.*.bot_token'] as const,
    pluginSecretRelPaths: ['bots.*.bot_token'] as const,
    managedSections: ['telegram'] as const,
  }
}
