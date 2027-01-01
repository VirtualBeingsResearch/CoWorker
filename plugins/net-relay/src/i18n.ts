import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  type PluginLocaleDictionaries,
  type PluginTranslator,
} from '@coworker/i18n'

export const NET_RELAY_I18N_NAMESPACE = 'builtin:net-relay'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const RELAY_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trRelay: PluginTranslator = createPluginTranslator(
  NET_RELAY_I18N_NAMESPACE,
  RELAY_RUNTIME_LOCALES,
)
