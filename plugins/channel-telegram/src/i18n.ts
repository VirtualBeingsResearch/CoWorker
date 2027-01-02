import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  type PluginLocaleDictionaries,
  type PluginTranslator,
} from '@coworker/i18n'

export const TELEGRAM_I18N_NAMESPACE = 'builtin:channel-telegram'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const TELEGRAM_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trTelegram: PluginTranslator = createPluginTranslator(
  TELEGRAM_I18N_NAMESPACE,
  TELEGRAM_RUNTIME_LOCALES,
)
