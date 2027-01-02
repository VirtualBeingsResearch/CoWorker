export {
  CHANNEL_VERSION,
  CLIENT_VERSION,
  FALLBACK_WORKSPACE_VERSION,
  findWorkspaceVersion,
  resolveWorkspaceVersion,
  weixinClientVersion,
} from './weixin/version.js'

export {
  WEIXIN_PLUGIN_CONFIG_DEFAULTS,
  weixinConfigFromSection,
  weixinEnvRuntimeConfig,
  weixinInheritedSection,
  type WeixinPluginRuntimeConfig,
} from './config.js'
export { createWeixinLegacyBridge } from './legacyBridge.js'
export { WEIXIN_PLUGIN_ID, createWeixinPlugin, type WeixinPluginOptions } from './plugin.js'
export { WeixinChannel, type WeixinChannelOptions, type WeixinPollUpdate } from './weixin/weixin.js'
export {
  WEIXIN_CONTROL_PARTICIPANT_ID,
  WeixinChannelManager,
  formatByteSize,
  type WeixinConnectionRecord,
  type WeixinManagerOptions,
  type WeixinPairingSnapshot,
} from './weixin/weixinManager.js'
export {
  aesEcbPaddedSize,
  decryptWeixinMedia,
  encodeWeixinOutboundAesKey,
  encryptWeixinMedia,
  renderWeixinLoginQr,
  resolveWeixinMediaKey,
} from './weixin/weixinMedia.js'
export { weixinDescriptor } from './plugin.js'
export { WEIXIN_I18N_NAMESPACE, WEIXIN_RUNTIME_LOCALES, trWeixin } from './i18n.js'
