import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  type PluginLocaleDictionaries,
  type PluginTranslator,
} from '@coworker/i18n'

export const NET_TUNNEL_I18N_NAMESPACE = 'builtin:net-tunnel'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const TUNNEL_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const trTunnel: PluginTranslator = createPluginTranslator(
  NET_TUNNEL_I18N_NAMESPACE,
  TUNNEL_RUNTIME_LOCALES,
)
