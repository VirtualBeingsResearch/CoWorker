import { reconcileWecomLayers, wecomConfigFromSection, wecomInheritedSection } from './config.js'

/**
 * Assembly-injected legacy section bridge for the WeCom channel plugin.
 * Owns the legacy `wecom.*` env fold, flat-to-bots map mapping, and the layer
 * reconciler that keeps legacy flat fields aligned with `bots.default`.
 */
export function createWeComLegacyBridge() {
  return {
    pluginId: 'builtin:channel-wecom',
    triggers: ['wecom'] as const,
    map: (desired: Record<string, unknown>) => ({
      ...wecomConfigFromSection(desired['wecom']),
    }),
    buildInheritedSection: (env: NodeJS.ProcessEnv) => ({
      wecom: wecomInheritedSection(env),
    }),
    atomicMapPaths: ['wecom.bots'] as const,
    secretRelPaths: ['wecom.secret', 'wecom.bots.*.secret'] as const,
    pluginSecretRelPaths: ['bots.*.secret'] as const,
    layerReconciler: { section: 'wecom', reconcile: reconcileWecomLayers },
    managedSections: ['wecom'] as const,
  }
}
