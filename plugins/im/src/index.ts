export { IM_PLUGIN_ID, IM_RUNTIME_SERVICE, createImPlugin, type ImPluginOptions } from './plugin.js'
export {
  ImAttentionBridge,
  createImAttentionBridge,
  type ImAttentionBridgeOptions,
  type ImAddress,
} from './attentionBridge.js'
export {
  ImToolService,
  isImDestination,
  createImToolService,
  type ImActorContext,
  type ImToolContext,
  type ImToolServiceOptions,
  type ImTrafficEvent,
  type ImTrafficRecorder,
} from './imTools.js'
export { MAX_IM_FRAME_BYTES } from './imRoutes.js'
export { ackImFramesRequest, receiveImFrameRequest, streamImFramesRequest } from './imRoutes.js'
export {
  normalizeImA2aEndpoint,
  registerImAdminRoutes,
  type ImAdminRouteRegistrar,
  type ImAdminRoutesDeps,
} from './imAdminRoutes.js'
export { createImRuntime, PeerRegistry, type ImDiagnoseContext } from '@coworker/im-runtime'
export type { ImRuntime } from '@coworker/im-runtime'
export { isImAddress, formatImAddress, parseImAddress } from '@virtualbeings/im-proto/wire'
export { imDescriptor } from './plugin.js'
export { runImCliCommand, type ImCliCommandContext } from './cli.js'
export { resolveImStoragePaths, type ImStoragePaths } from './storage.js'
export { IM_I18N_NAMESPACE, IM_RUNTIME_LOCALES, trIm } from './i18n.js'
