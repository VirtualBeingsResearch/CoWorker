import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  type PluginLocaleDictionaries,
  type PluginTranslator,
} from '@coworker/i18n'

export const WEIXIN_I18N_NAMESPACE = 'builtin:channel-weixin'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const WEIXIN_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trWeixin: PluginTranslator = createPluginTranslator(
  WEIXIN_I18N_NAMESPACE,
  WEIXIN_RUNTIME_LOCALES,
)
