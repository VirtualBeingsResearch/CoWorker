import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  localizePluginTool,
  type PluginLocaleDictionaries,
  type PluginToolLike,
  type PluginTranslator,
} from '@coworker/i18n'

export const OPENAI_COMPAT_I18N_NAMESPACE = 'builtin:channel-openai-compat'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const OPENAI_COMPAT_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trOpenAiCompat: PluginTranslator = createPluginTranslator(
  OPENAI_COMPAT_I18N_NAMESPACE,
  OPENAI_COMPAT_RUNTIME_LOCALES,
)

const hasOpenAiCompatKey = (key: string): boolean =>
  Object.prototype.hasOwnProperty.call(zhCN, key) || Object.prototype.hasOwnProperty.call(en, key)

export function localizeOpenAiCompatTool<T extends PluginToolLike>(tool: T): T {
  return localizePluginTool(tool, trOpenAiCompat, hasOpenAiCompatKey)
}
