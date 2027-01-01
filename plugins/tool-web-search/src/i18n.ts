import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  localizePluginTool,
  type PluginLocaleDictionaries,
  type PluginToolLike,
  type PluginTranslator,
} from '@coworker/i18n'

export const TOOL_WEB_SEARCH_I18N_NAMESPACE = 'builtin:tool-web-search'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const WEB_SEARCH_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trWebSearch: PluginTranslator = createPluginTranslator(
  TOOL_WEB_SEARCH_I18N_NAMESPACE,
  WEB_SEARCH_RUNTIME_LOCALES,
)

const hasWebSearchKey = (key: string): boolean =>
  Object.prototype.hasOwnProperty.call(zhCN, key) || Object.prototype.hasOwnProperty.call(en, key)

export function localizeWebSearchTool<T extends PluginToolLike>(tool: T): T {
  return localizePluginTool(tool, trWebSearch, hasWebSearchKey)
}
