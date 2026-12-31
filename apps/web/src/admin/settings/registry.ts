import { ChannelAccessSettingsPanel } from './panels/ChannelAccessSettingsPanel'
import type { SettingsPanelRegistration } from './types'

const SETTINGS_PANELS: Record<string, SettingsPanelRegistration> = {
  channel_access: {
    label: 'common.channel_access',
    component: ChannelAccessSettingsPanel,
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
