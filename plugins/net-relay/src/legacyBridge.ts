import { relayConfigFromSection, relayInheritedSection } from './config.js'

/** Legacy top-level `relay.*` section bridge owned by the relay plugin package. */
export function createLegacyBridge() {
  return {
    pluginId: 'builtin:net-relay',
    triggers: ['relay'] as const,
    hotReloadPaths: [] as const,
    map: (desired: Record<string, unknown>) => ({
      ...relayConfigFromSection(desired['relay']),
    }),
    buildInheritedSection: (env: NodeJS.ProcessEnv) => ({
      relay: relayInheritedSection(env),
    }),
    secretRelPaths: ['relay.instance_private_key'] as const,
    pluginSecretRelPaths: ['instance_private_key'] as const,
    managedSections: ['relay'] as const,
  }
}
