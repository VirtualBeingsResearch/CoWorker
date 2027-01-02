import { tunnelConfigFromSection, tunnelInheritedSection } from './config.js'

/** Legacy top-level `tunnel.*` section bridge owned by the tunnel plugin package. */
export function createLegacyBridge() {
  return {
    pluginId: 'builtin:net-tunnel',
    triggers: ['tunnel'] as const,
    hotReloadPaths: [] as const,
    map: (desired: Record<string, unknown>) => ({
      ...tunnelConfigFromSection(desired['tunnel']),
    }),
    buildInheritedSection: (env: NodeJS.ProcessEnv) => ({
      tunnel: tunnelInheritedSection(env),
    }),
    secretRelPaths: ['tunnel.token'] as const,
    pluginSecretRelPaths: ['token'] as const,
    managedSections: ['tunnel'] as const,
  }
}
