import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  localizePluginTool,
  type PluginLocaleDictionaries,
  type PluginToolLike,
  type PluginTranslator,
} from '@coworker/i18n'

export const TOOL_CODE_EXEC_I18N_NAMESPACE = 'builtin:tool-code-exec'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const CODE_EXEC_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trCodeExec: PluginTranslator = createPluginTranslator(
  TOOL_CODE_EXEC_I18N_NAMESPACE,
  CODE_EXEC_RUNTIME_LOCALES,
)

const hasCodeExecKey = (key: string): boolean =>
  Object.prototype.hasOwnProperty.call(zhCN, key) || Object.prototype.hasOwnProperty.call(en, key)

export function localizeCodeExecTool<T extends PluginToolLike>(tool: T): T {
  return localizePluginTool(tool, trCodeExec, hasCodeExecKey)
}
