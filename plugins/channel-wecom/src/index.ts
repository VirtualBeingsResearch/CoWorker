export {
  WECOM_PLUGIN_CONFIG_DEFAULTS,
  wecomConfigFromSection,
  type WeComPluginRuntimeConfig,
} from './config.js'
export { WECOM_PLUGIN_ID, createWeComChannelPlugin, type WeComPluginOptions } from './plugin.js'
export * from './wecom/wecom.js'
export * from './wecom/wecomAdapter.js'
export * from './wecom/wecomManager.js'
export { wecomDescriptor } from './plugin.js'
