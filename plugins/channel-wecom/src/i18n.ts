import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  type PluginLocaleDictionaries,
  type PluginTranslator,
} from '@coworker/i18n'

export const WECOM_I18N_NAMESPACE = 'builtin:channel-wecom'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const WECOM_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trWeCom: PluginTranslator = createPluginTranslator(
  WECOM_I18N_NAMESPACE,
  WECOM_RUNTIME_LOCALES,
)
