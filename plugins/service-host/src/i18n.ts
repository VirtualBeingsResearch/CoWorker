import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  type PluginLocaleDictionaries,
  type PluginTranslator,
} from '@coworker/i18n'

export const SERVICE_HOST_I18N_NAMESPACE = 'builtin:service-host'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const SERVICE_HOST_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trServiceHost: PluginTranslator = createPluginTranslator(
  SERVICE_HOST_I18N_NAMESPACE,
  SERVICE_HOST_RUNTIME_LOCALES,
)
