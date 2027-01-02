export {
  WECOM_PLUGIN_CONFIG_DEFAULTS,
  foldLegacyWeComConfig,
  reconcileWecomLayers,
  wecomConfigFromSection,
  wecomInheritedSection,
  type WeComPluginRuntimeConfig,
} from './config.js'
export { createWeComLegacyBridge } from './legacyBridge.js'
export { WECOM_PLUGIN_ID, createWeComChannelPlugin, type WeComPluginOptions } from './plugin.js'
export * from './wecom/wecom.js'
export * from './wecom/wecomAdapter.js'
export * from './wecom/wecomManager.js'
export { wecomDescriptor } from './plugin.js'
export { WECOM_I18N_NAMESPACE, WECOM_RUNTIME_LOCALES, trWeCom } from './i18n.js'
