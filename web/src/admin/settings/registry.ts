import { ChannelAccessSettingsPanel } from './panels/ChannelAccessSettingsPanel';
import { PlatformSettingsPanel } from './panels/PlatformSettingsPanel';
import { TelegramSettingsPanel } from './panels/TelegramSettingsPanel';
import { WeComSettingsPanel } from './panels/WeComSettingsPanel';
import { WebSearchSettingsPanel } from './panels/WebSearchSettingsPanel';
import { WeixinSettingsPanel } from './panels/WeixinSettingsPanel';
import type { SettingsPanelRegistration } from './types';

const SETTINGS_PANELS: Record<string, SettingsPanelRegistration> = {
  channel_access: {
    label: '信道访问',
    component: ChannelAccessSettingsPanel,
  },
  web_search: {
    label: '联网搜索',
    component: WebSearchSettingsPanel,
  },
  weixin: {
    label: '微信 Claw',
    component: WeixinSettingsPanel,
  },
  telegram: {
    label: 'Telegram',
    component: TelegramSettingsPanel,
  },
  wecom: {
    label: '企业微信',
    component: WeComSettingsPanel,
  },
  platform: {
    label: '协作平台',
    component: PlatformSettingsPanel,
  },
};

export function settingsPanelRegistration(group: string) {
  return SETTINGS_PANELS[group];
}

export function settingsPanelLabels(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(SETTINGS_PANELS).map(([group, registration]) => [
      group,
      registration.label,
    ]),
  );
}
