import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  localizePluginTool,
  type PluginLocaleDictionaries,
  type PluginToolLike,
  type PluginTranslator,
} from '@coworker/i18n'

export const TOOL_BROWSER_I18N_NAMESPACE = 'builtin:tool-browser'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const TOOL_BROWSER_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trBrowser: PluginTranslator = createPluginTranslator(
  TOOL_BROWSER_I18N_NAMESPACE,
  TOOL_BROWSER_RUNTIME_LOCALES,
)

const hasBrowserKey = (key: string): boolean =>
  Object.prototype.hasOwnProperty.call(zhCN, key) || Object.prototype.hasOwnProperty.call(en, key)

export function localizeBrowserTool<T extends PluginToolLike>(tool: T): T {
  return localizePluginTool(tool, trBrowser, hasBrowserKey)
}
