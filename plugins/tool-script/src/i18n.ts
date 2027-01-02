import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  localizePluginTool,
  type PluginLocaleDictionaries,
  type PluginToolLike,
  type PluginTranslator,
} from '@coworker/i18n'

export const TOOL_SCRIPT_I18N_NAMESPACE = 'builtin:tool-script'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const TOOL_SCRIPT_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trToolScript: PluginTranslator = createPluginTranslator(
  TOOL_SCRIPT_I18N_NAMESPACE,
  TOOL_SCRIPT_RUNTIME_LOCALES,
)

const hasToolScriptKey = (key: string): boolean =>
  Object.prototype.hasOwnProperty.call(zhCN, key) || Object.prototype.hasOwnProperty.call(en, key)

export function localizeToolScriptTool<T extends PluginToolLike>(tool: T): T {
  return localizePluginTool(tool, trToolScript, hasToolScriptKey)
}
