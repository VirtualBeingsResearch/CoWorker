import { ChannelAccessSettingsPanel } from './panels/ChannelAccessSettingsPanel'
import { TelegramSettingsPanel } from './panels/TelegramSettingsPanel'
import { WeComSettingsPanel } from './panels/WeComSettingsPanel'
import { WebSearchSettingsPanel } from './panels/WebSearchSettingsPanel'
import { WeixinSettingsPanel } from './panels/WeixinSettingsPanel'
import type { SettingsPanelRegistration } from './types'

const SETTINGS_PANELS: Record<string, SettingsPanelRegistration> = {
  channel_access: {
    label: '信道访问',
    component: ChannelAccessSettingsPanel,
  },
  web_search: {
    label: '联网搜索',
    component: WebSearchSettingsPanel,
    pluginId: 'builtin:tool-web-search',
  },
  weixin: {
    label: '微信 Claw',
    component: WeixinSettingsPanel,
    pluginId: 'builtin:channel-weixin',
  },
  telegram: {
    label: 'Telegram',
    component: TelegramSettingsPanel,
    pluginId: 'builtin:channel-telegram',
  },
  wecom: {
    label: '企业微信',
    component: WeComSettingsPanel,
    pluginId: 'builtin:channel-wecom',
  },
}

export function settingsPanelRegistration(group: string) {
  return SETTINGS_PANELS[group]
}

export function settingsPanelLabels(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(SETTINGS_PANELS).map(([group, registration]) => [group, registration.label]),
  )
}
