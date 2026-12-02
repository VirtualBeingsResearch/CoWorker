import { applyCoworkerHost, type AppliedCoworkerPlugin } from './host/plugin.js'

export { applyCoworkerHost, type AppliedCoworkerPlugin } from './host/plugin.js'
export { normalizeConfig, parseRelayBaseUrl, type CoworkerPluginConfig } from './host/config.js'
export { DshLlmBridgeServer, type LlmAdapter } from './host/local/llmBridge.js'
export { LocalCoworkerManager } from './host/local/processManager.js'
export { ConnectionPool } from './host/bridge/connectionPool.js'
export { ProactiveHub } from './host/bridge/proactiveHub.js'
export { CoworkerAgentOrchestrator } from './host/bridge/agentOrchestrator.js'
export { createRpcHandler } from './host/rpc/endpoints.js'
export { DirectTransport } from './host/transport/direct.js'
export { RelayE2eeTransport, relayEndpoint } from './host/transport/relayE2ee.js'
export { createTransport } from './host/transport/index.js'
export type { CoworkerTransport, TransportDiagnosis } from './host/transport/types.js'

/** Cordis plugin name. */
export const name = '@virtualbeings/dsh-plugin-coworker'

/**
 * Host entry point. The returned handle is only used by tests and diagnostics;
 * Cordis owns the lifecycle through the effect registered inside.
 */
export function apply(ctx: unknown, config: unknown): AppliedCoworkerPlugin {
  return applyCoworkerHost(ctx as never, config)
}
