import type { ConfigLayerOptions, ConfigLayerReconciler } from '@coworker/core'
import { createOpenAiCompatLegacyBridge } from '@coworker/plugin-channel-openai-compat'
import { createTelegramLegacyBridge } from '@coworker/plugin-channel-telegram'
import { createWeComLegacyBridge } from '@coworker/plugin-channel-wecom'
import { createWeixinLegacyBridge } from '@coworker/plugin-channel-weixin'
import { createLegacyBridge as createRelayLegacyBridge } from '@coworker/plugin-net-relay'
import { createLegacyBridge as createTunnelLegacyBridge } from '@coworker/plugin-net-tunnel'
import { createLegacyBridge as createCodeExecLegacyBridge } from '@coworker/plugin-tool-code-exec'
import { createWebSearchLegacyBridge } from '@coworker/plugin-tool-web-search'
import type { PluginSectionBridge } from '../adminConfigSnapshot.js'

/**
 * Everything the assembly layer injects from the legacy section bridges.
 */
export interface LegacyConfigBridgeSet {
  /** Section bridges applied on hot patches (legacy section -> plugin config). */
  bridges: PluginSectionBridge[]
  /** `mergeConfigLayers` options: core-fixed + legacy atomic paths and reconcilers. */
  layerOptions: ConfigLayerOptions
  /** Root-relative wildcard secret paths owned by the legacy sections. */
  secretPaths: string[]
  /** Top-level config groups the legacy bridges manage. */
  managedGroups: string[]
}

/**
 * Pure assembly aggregation: every legacy section's env folding, map, secret
 * paths, atomic maps, and layer reconciler are exported by its owning plugin
 * package; this module only collects the bridge factories for the server boot.
 */
export function createLegacyConfigBridgeSet(
  env: NodeJS.ProcessEnv = process.env,
): LegacyConfigBridgeSet {
  const bridges: PluginSectionBridge[] = [
    createWeixinLegacyBridge(env),
    createTelegramLegacyBridge(),
    createWeComLegacyBridge(),
    createOpenAiCompatLegacyBridge(),
    createCodeExecLegacyBridge(),
    createWebSearchLegacyBridge(),
    createRelayLegacyBridge(),
    createTunnelLegacyBridge(),
  ]
  const atomicMapPaths = new Set<string>()
  const secretPaths: string[] = []
  const managedGroups = new Set<string>()
  const reconcilers: ConfigLayerReconciler[] = []
  for (const bridge of bridges) {
    for (const p of bridge.atomicMapPaths ?? []) atomicMapPaths.add(p)
    for (const p of bridge.secretRelPaths ?? []) secretPaths.push(p)
    for (const s of bridge.managedSections ?? []) managedGroups.add(s)
    if (bridge.layerReconciler) reconcilers.push(bridge.layerReconciler)
  }
  return {
    bridges,
    layerOptions: { atomicMapPaths, reconcilers },
    secretPaths,
    managedGroups: [...managedGroups].sort(),
  }
}

/**
 * Back-compat entry point: only the section bridges. Existing callers (tests)
 * pass the runtime config, which the bridges no longer need.
 */
export function createPluginSectionBridges(_config?: unknown): PluginSectionBridge[] {
  return createLegacyConfigBridgeSet().bridges
}
