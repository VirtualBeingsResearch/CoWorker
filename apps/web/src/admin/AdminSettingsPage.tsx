import { useEffect, useState } from 'react'
import {
  TriangleAlert,
  Database,
  ShieldCheck,
  KeyRound,
  FileCog,
  RefreshCw,
  Fingerprint,
  Plus,
  Save,
} from 'lucide-react'
import { ADMIN_SETTINGS_PANEL_EP, WEB_CONFIG_PATCHED_EVENT } from '@coworker/web-contracts'
import {
  useHostSlotEntries,
  useWebPluginHost,
  useWebPluginHostSnapshot,
} from '../runtime/WebPluginHostContext'
import { PluginErrorBoundary } from '../shell/PluginErrorBoundary'
import { useNavigationGuard } from './useAdminNavigation'
import { settingsPanelLabels, settingsPanelRegistration } from './settings/registry'
import {
  Button,
  EmptyState,
  Field as SharedField,
  Input,
  SecretInput,
  Select,
  Tag,
  useToast,
} from '@coworker/ui/primitives'
import { NoticeBanner, Drawer, StickyActionBar, useConfirm } from '@coworker/ui/patterns'
import { noticeTone } from './noticeTone'
import type { Json } from './settings/types'
import { useSettingsDraft } from './settings/useSettingsDraft'
import { createSettingsRow, settingsRowKey } from './settings/settingsRowIdentity'
import { CONFIG_LABELS } from './settings/configLabels'
import { settingsCardsFor } from './settings/settingsSections'
import {
  SettingsCard,
  SettingsFacts,
  SettingsIntro,
  SettingsOverrideStrip,
  SettingsPage,
  hotReloadBadge,
} from './settings/SettingsSurface'
import { t, tr, useAdminI18n } from '../i18n/admin'
import { sectionHref } from './adminNavigation'
import { HubTabs, useHubNavigate, usePageChrome } from './pageChrome'
import {
  usePluginRuntime,
  WEIXIN_PLUGIN_ID,
  CHANNEL_WECOM_PLUGIN_ID,
  CHANNEL_TELEGRAM_PLUGIN_ID,
} from './pluginRuntime'
import { useLoad, api, Loading, Panel, Field } from './primitives'
import {
  ConfigurationField,
  ExtraCommunicationTokens,
  ProviderModelCapabilityEditor,
  ProviderModelPriceEditor,
  humanize,
} from './ConfigurationFields'
import {
  FALLBACK_PROVIDER_TYPES,
  providerOptions,
  providerTypeSelectEntries,
  thinkingEffortOptions,
} from './providerSettings'

const GROUP_LABELS: Record<string, string> = {
  ...settingsPanelLabels(),
  llm: 'web.hub.providers_pricing',
  i18n: 'web.hub.runtime_language',
  memory: 'web.hub.memory_system',
  agent: 'web.hub.agent_loop',
  web_search: 'web.hub.web_search',
  api: 'web.hub.api',
  wecom: 'web.hub.wecom',
  admin: 'web.hub.access_tokens',
  channel_access: 'web.hub.channels',
}

/** The channel provider groups reachable through the 消息信道 page tabs. */
const CHANNEL_GROUPS = ['channel_access', 'wecom', 'weixin', 'telegram', 'api']

/** Local drawer draft for one managed provider connection. The API key only
    lands in `secretInputs` once the drawer applies. */
type ManagedProviderDraft = {
  name: string
  type: string
  base_url: string
  default_model: string
  apiKey: string
  model_capabilities: Json[]
}

const CHANNEL_TABS: Array<{ group: string; label: string }> = [
  { group: 'channel_access', label: '信道访问规则' },
  { group: 'wecom', label: 'web.hub.wecom' },
  { group: 'weixin', label: '微信 Claw' },
  { group: 'telegram', label: 'web.hub.telegram' },
  { group: 'api', label: 'REST 与 WebSocket' },
]

/** Short card captions for the channel pages; the config provenance moves to the card footer. */
const CHANNEL_NOTES: Record<string, string> = {
  channel_access:
    '规则匹配完整 canonical participant_id；拒绝列表优先，允许列表为空时不限制。这里只控制通信地址，不识别真实人员，也不定义谁能唤醒 Agent。',
  wecom: '每个实例独立保存 Bot ID、Secret 与长连接地址，建立一条独立的 WebSocket 连接。',
  weixin: '一个 ClawBot 实例绑定一个微信账号，并对应一个独立 participant。',
  telegram: '每个实例独立保存 Token、长轮询 offset 与已知 chat；同一 chat 可通过多个实例接入。',
}

const HIDDEN_CONFIG = new Set([
  'admin.token',
  'agent.system_prompt_template',
  'agent.paused',
  'agent.code_hard_timeout',
  'api.communication_tokens',
  'api.compat_timeout_seconds',
  'api.compat_tool_result_fold_chars',
])

/** The pricing frame's startup card keeps this fixed order and nothing else. */
const LLM_STARTUP_FIELDS = [
  'default_provider',
  'default_model',
  'max_tokens',
  'thinking_effort',
  'summary_thinking_effort',
  'fallback_recovery_seconds',
  'vision_thinking_effort',
]

function channelTabHref(targetGroup: string) {
  const url = new URL(window.location.href)
  url.searchParams.set('section', 'settings')
  url.searchParams.set('group', targetGroup)
  url.searchParams.delete('source')
  url.hash = ''
  return `${url.pathname}${url.search}`
}

function botsOf(group: Json | undefined): Json[] {
  const bots = group?.bots
  if (!bots || typeof bots !== 'object' || Array.isArray(bots)) return []
  return Object.values(bots as Record<string, Json>)
}

function accessRuleCount(value: Json | undefined, channel: string) {
  const rules = value?.[channel]
  if (!rules || typeof rules !== 'object') return 0
  return ['inbound_allow', 'inbound_deny', 'outbound_allow', 'outbound_deny'].reduce(
    (count, field) => count + (Array.isArray(rules[field]) ? rules[field].length : 0),
    0,
  )
}

/** The channel transports as compact status cards above the channel card. */
function ChannelStatusRow({
  draft,
  showWeixin,
  wecomPluginActive,
  telegramPluginActive,
}: {
  draft: Json
  showWeixin: boolean
  wecomPluginActive: boolean
  telegramPluginActive: boolean
}) {
  const localRules =
    accessRuleCount(draft.channel_access, 'stream') +
    accessRuleCount(draft.channel_access, 'desktop')
  const wecomBots = botsOf(draft.wecom)
  const wecomActive = wecomBots.filter((bot) => bot.enabled !== false).length
  const telegramBots = botsOf(draft.telegram)
  const telegramActive = telegramBots.filter((bot) => bot.enabled !== false).length
  const weixinEnabled = draft.weixin?.enabled === true
  return (
    <div className="channel-status-row">
      <article className="channel-status-card">
        <header>
          <b>{t('桌面端')} / Stream</b>
          <Tag shape="pill" tone={'success'} dot>
            {t('已连接')}
          </Tag>
        </header>
        <small>{localRules ? t('{{count}} 条规则', { count: localRules }) : t('未限制')}</small>
      </article>
      {wecomPluginActive && (
        <article className="channel-status-card">
          <header>
            <b>{tr('web.hub.wecom')}</b>
            <Tag shape="pill" tone={wecomActive ? 'accent' : 'neutral'} dot>
              {t(wecomActive ? '运行中' : '未启用')}
            </Tag>
          </header>
          <small>
            {wecomBots.length
              ? t('{{count}} 个 Bot 实例', { count: wecomBots.length })
              : t('尚未配置 Bot')}
          </small>
        </article>
      )}
      {showWeixin && (
        <article className="channel-status-card">
          <header>
            <b>{t('微信 Claw')}</b>
            <Tag shape="pill" tone={weixinEnabled ? 'warning' : 'neutral'} dot>
              {t(weixinEnabled ? '待扫码' : '未启用')}
            </Tag>
          </header>
          <small>{weixinEnabled ? t('扫码连接微信') : t('微信 Claw 已停用')}</small>
        </article>
      )}
      {telegramPluginActive && (
        <article className="channel-status-card">
          <header>
            <b>{tr('web.hub.telegram')} Bot</b>
            <Tag shape="pill" tone={telegramActive ? 'accent' : 'neutral'} dot>
              {t(telegramActive ? '运行中' : '未启用')}
            </Tag>
          </header>
          <small>
            {telegramBots.length
              ? t('{{count}} 个 Bot 实例', { count: telegramBots.length })
              : t('尚未配置 Bot')}
          </small>
        </article>
      )}
    </div>
  )
}

export function Settings() {
  const { data, error, setData, reload } = useLoad(() => api<Json>('/api/admin/config'), [])
  const webHost = useWebPluginHost()
  useEffect(() => {
    if (!webHost) return
    const dispose = webHost.handle.host.events.on(
      'core:admin-settings',
      WEB_CONFIG_PATCHED_EVENT,
      () => {
        void reload()
      },
    )
    return () => {
      void dispose()
    }
  }, [webHost, reload])
  const updateAndSync = (next: Json) => {
    setData(next)
    void webHost?.provider.configMirror.refresh()
  }
  if (!data) return <Loading error={error} />
  return <SettingsForm data={data} setData={updateAndSync} />
}

function SettingsForm({ data, setData }: { data: Json; setData: (data: Json) => void }) {
  const settings = useSettingsDraft({
    serverData: data,
    updateServerData: setData,
    request: api,
  })
  const {
    change,
    clearOverridePaths,
    dirtyGroups,
    draft,
    group,
    invalidJsonDrafts,
    isHot,
    message,
    resetGroup,
    save,
    saving,
    secretInputs,
    setInvalidJsonText,
    setSecretInputs,
    toggleClearOverride,
  } = settings
  useNavigationGuard('settings', dirtyGroups.size > 0 || invalidJsonDrafts.size > 0)
  const groupDirty = dirtyGroups.has(group) || invalidJsonDrafts.size > 0
  const navigate = useHubNavigate()
  const { language } = useAdminI18n()
  const requestConfirm = useConfirm()
  const notify = useToast()
  const { isPluginActive, managed: pluginsManaged, loaded: pluginsLoaded } = usePluginRuntime()
  const webHostSnapshot = useWebPluginHostSnapshot()
  const slotSettingsPanels = useHostSlotEntries(ADMIN_SETTINGS_PANEL_EP)
  const slotSettingsEntry = slotSettingsPanels.find((entry) => entry.contribution.group === group)
  const weixinPluginActive = isPluginActive(WEIXIN_PLUGIN_ID)
  const wecomPluginActive = isPluginActive(CHANNEL_WECOM_PLUGIN_ID)
  const telegramPluginActive = isPluginActive(CHANNEL_TELEGRAM_PLUGIN_ID)
  const panelRegistration = settingsPanelRegistration(group)
  const panelPluginId = panelRegistration?.pluginId
  const panelPluginPending = Boolean(panelPluginId && pluginsManaged && !pluginsLoaded)
  const panelPluginDisabled = Boolean(panelPluginId && !isPluginActive(panelPluginId))
  const [hashTarget, setHashTarget] = useState(() => ({
    hash: window.location.hash,
    seq: 0,
  }))
  useEffect(() => {
    const syncHash = () =>
      setHashTarget((current) => ({ hash: window.location.hash, seq: current.seq + 1 }))
    window.addEventListener('popstate', syncHash)
    window.addEventListener('hashchange', syncHash)
    return () => {
      window.removeEventListener('popstate', syncHash)
      window.removeEventListener('hashchange', syncHash)
    }
  }, [])
  // Managed provider connections edit inside a drawer against a local draft;
  // the page draft only changes when the drawer applies.
  const [providerEditor, setProviderEditor] = useState<number | 'new' | null>(null)
  const [providerDraft, setProviderDraft] = useState<ManagedProviderDraft | null>(null)
  const [providerError, setProviderError] = useState('')
  const channelWorkspace = CHANNEL_GROUPS.includes(group)
  const wecomCount = botsOf(draft.wecom).length
  const visibleChannelTabs = CHANNEL_TABS.filter((tab) =>
    isPluginActive(settingsPanelRegistration(tab.group)?.pluginId),
  )
  // The channel routes share one sidebar entry, so the page owns their tabs.
  const channelTabs = (
    <HubTabs
      label={tr('web.hub.channels')}
      value={group}
      onChange={(next) => {
        if (next !== group) navigate(channelTabHref(next))
      }}
      items={visibleChannelTabs.map((tab) => ({
        id: tab.group,
        label: tab.label.startsWith('web.hub.') ? tr(tab.label) : t(tab.label),
        ...(tab.group === 'wecom' && wecomCount ? { count: wecomCount } : {}),
      }))}
    />
  )
  usePageChrome(channelWorkspace ? { tabs: channelTabs } : null, [
    channelWorkspace,
    group,
    wecomCount,
    weixinPluginActive,
    wecomPluginActive,
    telegramPluginActive,
    language,
  ])
  useEffect(() => {
    const targetId = hashTarget.hash.startsWith('#') ? hashTarget.hash.slice(1) : ''
    if (!targetId) return
    let timer: number | undefined
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(targetId)
      if (!target) return
      if (targetId.startsWith('setting-')) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' })
        target.classList.add('setting-row-highlight')
        timer = window.setTimeout(() => target.classList.remove('setting-row-highlight'), 2200)
      } else {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [group, hashTarget])
  const effectiveProviders = data.effective_providers || []
  const providerTypes: Json[] =
    Array.isArray(data.provider_types) && data.provider_types.length
      ? data.provider_types
      : FALLBACK_PROVIDER_TYPES
  const externalProviders = effectiveProviders.filter((provider: Json) => !provider.managed)
  const providerNames = Array.from(
    new Set(
      [...effectiveProviders, ...(draft.llm?.managed_providers || [])]
        .map((provider: Json) => String(provider.name || ''))
        .filter(Boolean),
    ),
  )
  const adminToken = data.secret_status['admin.token']
  const activeAdminToken = adminToken
  const providerSource = data.sources?.providers
    ? t('、{{source}}', { source: data.sources.providers })
    : ''
  const configNote = t('有效配置来自 {{env}}{{providers}}，并由 {{override}} 覆盖。', {
    env: '.env',
    providers: providerSource,
    override: data.override_path,
  })
  const groupOverrides = (data.overridden_fields || []).filter((path: string) => {
    const field = path.split('.')[1] || ''
    return (
      path.startsWith(`${group}.`) &&
      !HIDDEN_CONFIG.has(path) &&
      field !== 'config_file' &&
      !field.endsWith('runtime_config_file') &&
      !(group === 'llm' && /_(api_key|base_url)$/.test(field))
    )
  })
  const CustomSettingsPanel = panelRegistration?.component
  const channelNote = CHANNEL_NOTES[group]
  const panelTitle =
    group === 'channel_access' ? '信道访问控制（Inbound / Outbound 白黑名单）' : GROUP_LABELS[group]
  const saveBar = (
    <StickyActionBar
      className="settings-save-bar"
      sticky
      status={
        <span className={`save-state${groupDirty ? ' dirty' : ''}`}>
          {t(groupDirty ? '有未保存修改' : '当前分组已同步')}
        </span>
      }
      save={{
        disabled: saving || !dirtyGroups.has(group) || invalidJsonDrafts.size > 0,
        onClick: () => void save(),
        children: (
          <>
            <Save size={15} />
            {t(
              saving
                ? '正在保存…'
                : ['wecom', 'weixin', 'telegram', 'channel_access'].includes(group)
                  ? '保存并立即应用'
                  : '保存覆盖',
            )}
          </>
        ),
      }}
      cancel={{ disabled: saving || !groupDirty, onClick: resetGroup, children: t('放弃本组修改') }}
    />
  )
  const messageNotice = message && (
    <NoticeBanner
      tone={noticeTone(message.kind)}
      role={message.kind === 'error' ? 'alert' : 'status'}
    >
      {message.text}
    </NoticeBanner>
  )
  const overrideStrip = group !== 'admin' && groupOverrides.length > 0 && (
    <SettingsOverrideStrip
      items={groupOverrides.map((path: string) => ({
        path,
        label: t(CONFIG_LABELS[path] || humanize(path.split('.')[1] || path)),
        pending: clearOverridePaths.has(path),
      }))}
      onToggle={toggleClearOverride}
      onToggleAll={() => {
        const allPending = groupOverrides.every((path: string) => clearOverridePaths.has(path))
        for (const path of groupOverrides) {
          if (allPending ? clearOverridePaths.has(path) : !clearOverridePaths.has(path))
            toggleClearOverride(path)
        }
      }}
    />
  )

  /** One config row, shared by the card stack and the legacy grid. */
  const renderField = (key: string, value: unknown, options: { row?: boolean } = {}) => {
    const path = `${group}.${key}`
    if (HIDDEN_CONFIG.has(path) || key === 'config_file' || path.endsWith('runtime_config_file'))
      return null
    if (group === 'web_search' && (key === 'provider_order' || key === 'disabled_providers'))
      return null
    if (
      group === 'llm' &&
      (key === 'providers_file' ||
        LLM_MODEL_ORCHESTRATION_FIELDS.has(key) ||
        /_(api_key|base_url)$/.test(key))
    )
      return null
    if (key === 'model_prices' && Array.isArray(value))
      return (
        <ProviderModelPriceEditor
          key={key}
          value={value}
          providerNames={providerNames}
          onChange={(next) => change('model_prices', next)}
        />
      )
    if (key === 'managed_providers' && Array.isArray(value)) return renderProviderConnections(value)
    if (group === 'llm' && key.endsWith('thinking_effort'))
      return (
        <Field
          id={`setting-${key}`}
          key={key}
          label={CONFIG_LABELS[path] || humanize(key)}
          hint="空值沿用 Provider 默认；选择关闭思考即停止思考，其余档位按 Provider 原生能力映射"
        >
          <Select
            value={String(value || '')}
            onChange={(effort) => change(key, effort)}
            options={thinkingEffortOptions()}
          />
        </Field>
      )
    if (path === 'llm.default_provider')
      return (
        <Field
          id={`setting-${key}`}
          key={key}
          label={CONFIG_LABELS[path]}
          hint="Coworker 启动后首先使用的连接"
        >
          <Select
            value={String(value)}
            onChange={(name) => change(key, name)}
            options={[
              ...(!providerNames.includes(String(value))
                ? [{ value: String(value), label: String(value) }]
                : []),
              ...providerOptions(providerNames),
            ]}
          />
        </Field>
      )
    return (
      <ConfigurationField
        key={path}
        path={path}
        value={value}
        change={(next) => change(key, next)}
        secretInputs={secretInputs}
        setSecretInputs={setSecretInputs}
        secretStatus={data.secret_status || {}}
        invalidJsonText={invalidJsonDrafts.get(path)}
        setInvalidJsonText={setInvalidJsonText}
        hot={options.row ? false : isHot(path)}
        passiveMode={Boolean(draft.agent?.passive_mode)}
        activeAdminToken={activeAdminToken}
        row={options.row}
      />
    )
  }

  const openProviderEditor = (target: number | 'new') => {
    const providers = Array.isArray(draft.llm?.managed_providers) ? draft.llm.managed_providers : []
    if (target === 'new') {
      setProviderDraft({
        name: '',
        type: 'openai',
        base_url: '',
        default_model: '',
        apiKey: '',
        model_capabilities: [],
      })
    } else {
      const provider = providers[target] || {}
      setProviderDraft({
        name: String(provider.name || ''),
        type: String(provider.type || 'openai'),
        base_url: String(provider.base_url || ''),
        default_model: String(provider.default_model || ''),
        apiKey: secretInputs[`llm.managed_providers.${target}.api_key`] || '',
        model_capabilities: Array.isArray(provider.model_capabilities)
          ? provider.model_capabilities
          : [],
      })
    }
    setProviderEditor(target)
    setProviderError('')
  }

  const closeProviderEditor = () => {
    setProviderEditor(null)
    setProviderDraft(null)
    setProviderError('')
  }

  const applyProviderDraft = () => {
    if (!providerDraft || providerEditor === null) return
    const name = providerDraft.name.trim()
    if (!name) {
      setProviderError(t('连接名称不能为空'))
      return
    }
    const providers = Array.isArray(draft.llm?.managed_providers)
      ? [...draft.llm.managed_providers]
      : []
    const fields = {
      name,
      type: providerDraft.type,
      // Omit empties so untouched fields never appear in the saved config.
      ...(providerDraft.base_url.trim() ? { base_url: providerDraft.base_url.trim() } : {}),
      ...(providerDraft.default_model.trim()
        ? { default_model: providerDraft.default_model.trim() }
        : {}),
      model_capabilities: providerDraft.model_capabilities,
    }
    const target =
      providerEditor === 'new'
        ? providers.push(createSettingsRow(fields)) - 1
        : ((providers[providerEditor] = createSettingsRow(fields, providers[providerEditor])),
          providerEditor)
    change('managed_providers', providers)
    const secretPath = `llm.managed_providers.${target}.api_key`
    setSecretInputs((current) => {
      const next = { ...current }
      if (providerDraft.apiKey.trim()) next[secretPath] = providerDraft.apiKey.trim()
      else delete next[secretPath]
      return next
    })
    notify({ message: t('已应用到草稿，点击底部保存生效') })
    closeProviderEditor()
  }

  const removeManagedProvider = (index: number, provider: Json) => {
    void requestConfirm({
      title: t('移除 Provider 连接“{{name}}”？', {
        name: String(provider.name || provider.type || index + 1),
      }),
      tone: 'danger',
      confirmLabel: t('移除 Provider'),
      onConfirm: async () => {
        const providers = Array.isArray(draft.llm?.managed_providers)
          ? draft.llm.managed_providers
          : []
        change(
          'managed_providers',
          providers.filter((_: unknown, i: number) => i !== index),
        )
        // Keys live in secretInputs by index; shift the later ones down so a
        // removal never silently rewrites another pending connection's key.
        setSecretInputs((current) => {
          const next: Record<string, string> = {}
          for (const [path, value] of Object.entries(current)) {
            const match = /^llm\.managed_providers\.(\d+)\.api_key$/.exec(path)
            if (!match) {
              next[path] = value
              continue
            }
            const key = Number(match[1])
            if (key === index) continue
            next[`llm.managed_providers.${key > index ? key - 1 : key}.api_key`] = value
          }
          return next
        })
      },
    })
  }

  /** The provider editor used by the pricing card. */
  const renderProviderConnections = (value: Json[]) => (
    <div className="provider-editor" key="managed_providers">
      <div className="provider-source-note">
        <Database size={16} />
        <p>
          <b>{t('配置来源彼此独立')}</b>
          <span>
            <code>.env</code> {t('和')} <code>providers.json</code>
            {t('中的连接只读展示；下方只编辑管理端覆盖，不会复制或接管外部密钥。')}
          </span>
        </p>
      </div>
      {externalProviders.length > 0 && (
        <div className="provider-effective">
          <b>{t('外部有效连接（只读）')}</b>
          {externalProviders.map((provider: Json) => (
            <span key={provider.name}>
              <strong>{provider.name}</strong>
              <code>{provider.type}</code>
              <small>{provider.base_url || t('协议默认地址')}</small>
            </span>
          ))}
        </div>
      )}
      {value.length ? (
        <div className="provider-summaries">
          {value.map((provider: Json, index: number) => {
            const secretPath = `llm.managed_providers.${index}.api_key`
            const status = data.secret_status[secretPath]
            const pendingKey = secretInputs[secretPath]
            const capabilities = Array.isArray(provider.model_capabilities)
              ? provider.model_capabilities
              : []
            return (
              <article className="provider-summary" key={settingsRowKey(provider)}>
                <div className="provider-summary-main">
                  <div className="provider-summary-line">
                    <b>{String(provider.name || t('未命名连接'))}</b>
                    <Tag tone="accent">{String(provider.type || 'openai')}</Tag>
                    <Tag
                      shape="pill"
                      dot
                      tone={pendingKey ? 'warning' : status?.configured ? 'success' : 'neutral'}
                    >
                      {pendingKey
                        ? t('待保存新密钥')
                        : status?.configured
                          ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
                          : t('当前未配置')}
                    </Tag>
                  </div>
                  <div className="provider-summary-meta">
                    <span>
                      <em>{t('地址')}</em>
                      {provider.base_url ? (
                        <code>{String(provider.base_url)}</code>
                      ) : (
                        <span className="provider-meta-fallback">{t('协议默认地址')}</span>
                      )}
                    </span>
                    {provider.default_model ? (
                      <span>
                        <em>{t('默认模型')}</em>
                        <code>{String(provider.default_model)}</code>
                      </span>
                    ) : null}
                    {capabilities.length ? (
                      <span className="provider-meta-plain">
                        {t('{{count}} 项模型能力', { count: capabilities.length })}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="row-actions">
                  <Button size="sm" onClick={() => openProviderEditor(index)}>
                    {t('编辑')}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => removeManagedProvider(index, provider)}
                  >
                    {t('移除')}
                  </Button>
                </div>
              </article>
            )
          })}
        </div>
      ) : (
        <EmptyState
          className="provider-empty"
          message={t('还没有可用的 Provider 连接。点击“添加连接”配置模型服务。')}
        />
      )}
      {providerEditor !== null && providerDraft && (
        <Drawer
          size="md"
          eyebrow={t('Provider 连接')}
          title={providerEditor === 'new' ? t('添加连接') : t('编辑连接')}
          description={t('应用到草稿后，仍需点击页面底部的保存才会生效。')}
          closeLabel={t('关闭')}
          footer={
            <>
              <Button variant="ghost" onClick={closeProviderEditor}>
                {t('取消')}
              </Button>
              <Button variant="primary" onClick={applyProviderDraft}>
                {t('应用到草稿')}
              </Button>
            </>
          }
          onDismiss={closeProviderEditor}
        >
          <div className="provider-drawer-form">
            <SharedField
              label={t('连接名称')}
              required
              error={providerError || undefined}
              hint={t('在模型编排中引用的名称')}
            >
              {(control) => (
                <Input
                  {...control}
                  value={providerDraft.name}
                  onChange={(e) => {
                    setProviderDraft({ ...providerDraft, name: e.currentTarget.value })
                    if (providerError) setProviderError('')
                  }}
                  placeholder={t('例如 openai-work')}
                />
              )}
            </SharedField>
            <SharedField label={t('接口协议')}>
              {(control) => (
                <Select
                  {...control}
                  value={providerDraft.type}
                  onChange={(type) => setProviderDraft({ ...providerDraft, type })}
                  options={providerTypeSelectEntries(providerTypes, providerDraft.type)}
                />
              )}
            </SharedField>
            <SharedField label={t('服务地址（Base URL）')}>
              {(control) => (
                <Input
                  {...control}
                  value={providerDraft.base_url}
                  onChange={(e) =>
                    setProviderDraft({ ...providerDraft, base_url: e.currentTarget.value })
                  }
                  placeholder={
                    providerTypes.find((item: Json) => item.type === providerDraft.type)
                      ?.default_base_url || t('留空使用协议默认地址')
                  }
                />
              )}
            </SharedField>
            <SharedField label={t('默认模型')} hint={t('调用未指定模型时使用')}>
              {(control) => (
                <Input
                  {...control}
                  value={providerDraft.default_model}
                  onChange={(e) =>
                    setProviderDraft({ ...providerDraft, default_model: e.currentTarget.value })
                  }
                  placeholder={t('可留空')}
                />
              )}
            </SharedField>
            <SharedField label={t('API Key')}>
              {(control) => (
                <SecretInput
                  {...control}
                  value={providerDraft.apiKey}
                  onChange={(e) =>
                    setProviderDraft({ ...providerDraft, apiKey: e.currentTarget.value })
                  }
                  showLabel={t('显示 API Key')}
                  hideLabel={t('隐藏 API Key')}
                  clearLabel={t('清除 API Key')}
                  onClear={() => setProviderDraft({ ...providerDraft, apiKey: '' })}
                  placeholder={t('输入 API Key')}
                />
              )}
            </SharedField>
            <ProviderModelCapabilityEditor
              value={providerDraft.model_capabilities}
              onChange={(next) => setProviderDraft({ ...providerDraft, model_capabilities: next })}
            />
          </div>
        </Drawer>
      )}
    </div>
  )

  const visibleEntries = orderedConfigEntries(group, draft[group] || {}).filter(
    ([key]) =>
      !HIDDEN_CONFIG.has(`${group}.${key}`) &&
      key !== 'config_file' &&
      !`${group}.${key}`.endsWith('runtime_config_file'),
  )
  const entriesByKey = new Map(visibleEntries)

  const settingsCards = (() => {
    const cards = settingsCardsFor(group)
    if (!cards.length) return null
    const used = new Set<string>()
    const rendered = cards
      .map((meta) => {
        const fields = meta.fields.filter((key) => entriesByKey.has(key))
        fields.forEach((key) => used.add(key))
        return { meta, fields }
      })
      .filter((card) => card.fields.length > 0)
    const rest = visibleEntries.filter(
      ([key]) => !used.has(key) && key !== 'managed_providers' && key !== 'model_prices',
    )
    return (
      <>
        {rendered.map(({ meta, fields }) => (
          <SettingsCard
            key={meta.id}
            title={t(meta.title)}
            description={t(meta.description)}
            badge={hotReloadBadge(fields, isHot, group)}
          >
            <div className="settings-rows">
              {fields.map((key) => renderField(key, entriesByKey.get(key), { row: true }))}
              {meta.id === 'tokens' && group === 'api' && (
                <ExtraCommunicationTokens
                  tokens={
                    draft.api?.communication_tokens &&
                    typeof draft.api.communication_tokens === 'object' &&
                    !Array.isArray(draft.api.communication_tokens)
                      ? draft.api.communication_tokens
                      : {}
                  }
                  change={(next) => change('communication_tokens', next)}
                  secretInputs={secretInputs}
                  setSecretInputs={setSecretInputs}
                  secretStatus={data.secret_status || {}}
                  hot={isHot('api.communication_tokens')}
                />
              )}
            </div>
          </SettingsCard>
        ))}
        {rest.length > 0 && (
          <SettingsCard
            title={t('其他设置')}
            description={t('这些选项不属于上方分组，但仍会随本页一起保存。')}
          >
            <div className="settings-rows">
              {rest.map(([key, value]) => renderField(key, value, { row: true }))}
            </div>
          </SettingsCard>
        )}
      </>
    )
  })()

  if (CustomSettingsPanel && group === 'platform') {
    return (
      <SettingsPage>
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('存在等待重启的修改')}
          </NoticeBanner>
        )}
        {overrideStrip}
        <CustomSettingsPanel
          value={draft[group] || {}}
          change={change}
          apply={save}
          dirty={dirtyGroups.has(group)}
          saving={saving}
          request={api}
          secretInputs={secretInputs}
          setSecretInputs={setSecretInputs}
          secretStatus={data.secret_status || {}}
        />
        {messageNotice}
        {saveBar}
      </SettingsPage>
    )
  }

  if (slotSettingsEntry) {
    const SlotPanel = slotSettingsEntry.contribution.Component
    const ownerPluginId = slotSettingsEntry.contribution.namespace || slotSettingsEntry.pluginId
    return (
      <PluginErrorBoundary key={slotSettingsEntry.contribution.key} pluginId={ownerPluginId}>
        <SlotPanel pluginId={ownerPluginId} />
      </PluginErrorBoundary>
    )
  }

  if (panelPluginPending) {
    return <Loading error="" />
  }

  if (panelPluginDisabled && panelPluginId) {
    return (
      <SettingsPage
        className={channelWorkspace ? 'settings-page-wide settings-layout-channels' : ''}
      >
        <Panel
          title={panelTitle || group}
          note={t('该面板所属插件 {{id}} 当前未启用，相关信道与管理接口已停用。', {
            id: panelPluginId,
          })}
          className="config-panel"
        >
          <div className="row-actions">
            <Button size="sm" variant="primary" onClick={() => navigate(sectionHref('plugins'))}>
              {t('前往插件管理')}
            </Button>
          </div>
        </Panel>
      </SettingsPage>
    )
  }

  if (CustomSettingsPanel) {
    return (
      <SettingsPage
        className={channelWorkspace ? 'settings-page-wide settings-layout-channels' : ''}
      >
        {group === 'channel_access' && (
          <ChannelStatusRow
            draft={draft}
            showWeixin={weixinPluginActive}
            wecomPluginActive={wecomPluginActive}
            telegramPluginActive={telegramPluginActive}
          />
        )}
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('存在等待重启的修改')}
          </NoticeBanner>
        )}
        <Panel title={panelTitle} note={channelNote || configNote} className="config-panel">
          {overrideStrip}
          <CustomSettingsPanel
            value={draft[group] || {}}
            change={change}
            apply={save}
            dirty={dirtyGroups.has(group)}
            saving={saving}
            request={api}
            secretInputs={secretInputs}
            setSecretInputs={setSecretInputs}
            secretStatus={data.secret_status || {}}
          />
          {channelNote && data.override_path && (
            <p className="settings-source-note">{configNote}</p>
          )}
        </Panel>
        {messageNotice}
        {saveBar}
      </SettingsPage>
    )
  }

  if (group === 'admin') {
    return (
      <SettingsPage className="settings-page-wide">
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('存在等待重启的修改')}
          </NoticeBanner>
        )}
        <Panel title={GROUP_LABELS[group]} note={configNote} className="config-panel">
          <div className="admin-settings-status">
            <section
              className={`admin-security-hero ${activeAdminToken?.configured ? 'ready' : 'missing'}`}
            >
              <div className="security-seal">
                <ShieldCheck size={27} />
                <i />
              </div>
              <div>
                <span>{t('保护状态')}</span>
                <h3>
                  {t(activeAdminToken?.configured ? '管理端访问已受保护' : '管理端令牌尚未配置')}
                </h3>
                <p>
                  {activeAdminToken?.configured
                    ? t('当前令牌已加载，仅显示尾号 {{last4}}。完整值不会发送到浏览器。', {
                        last4: activeAdminToken.last4,
                      })
                    : t('请在启动环境中设置 ADMIN__TOKEN，然后重启 Coworker。')}
                </p>
              </div>
              <b>{t(activeAdminToken?.configured ? '已启用' : '未启用')}</b>
            </section>
            <div className="admin-setting-cards">
              <article>
                <KeyRound size={18} />
                <div>
                  <span>{t('令牌来源')}</span>
                  <b>{adminToken?.configured ? 'ADMIN__TOKEN' : t('未配置')}</b>
                  <small>{t('令牌只能通过启动配置轮换，管理页不会回显或覆盖。')}</small>
                </div>
              </article>
              <article>
                <FileCog size={18} />
                <div>
                  <span>{t('配置覆盖文件')}</span>
                  <code>{data.override_path}</code>
                  <small>{t('其他设置在这里持久化；管理员令牌不写入普通表单。')}</small>
                </div>
              </article>
              <article>
                <RefreshCw size={18} />
                <div>
                  <span>{t('配置生效状态')}</span>
                  <b>{t(data.pending_restart ? '等待安全重启' : '当前配置已加载')}</b>
                  <small>
                    {t(
                      data.pending_restart
                        ? '保存的修改会在下一次安全重启后生效。'
                        : '当前没有等待重启的管理端修改。',
                    )}
                  </small>
                </div>
              </article>
              <article>
                <Fingerprint size={18} />
                <div>
                  <span>{t('浏览器会话')}</span>
                  <b>{t('关闭页面后仍然有效')}</b>
                  <small>{t('管理员令牌保存在此浏览器，退出本次值守后才会移除。')}</small>
                </div>
              </article>
            </div>
            <div className="admin-security-note">
              <TriangleAlert size={16} />
              <p>
                <b>{t('如何轮换管理员令牌')}</b>
                <span>
                  {t('修改部署环境中的')} <code>ADMIN__TOKEN</code>
                  {t('，再执行安全重启。旧会话会在重启后失效。')}
                </span>
              </p>
            </div>
          </div>
        </Panel>
        {messageNotice}
        {saveBar}
      </SettingsPage>
    )
  }

  if (group === 'llm') {
    const startupFields = LLM_STARTUP_FIELDS.filter((key) => entriesByKey.has(key))
    const prices = Array.isArray(draft.llm?.model_prices) ? draft.llm.model_prices : []
    return (
      <SettingsPage className="settings-page-wide">
        <SettingsIntro title={tr('web.hub.providers_pricing')} note={configNote} />
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('存在等待重启的修改')}
          </NoticeBanner>
        )}
        {overrideStrip}
        <SettingsFacts
          facts={[
            {
              label: t('启动 Provider'),
              value: String(draft.llm?.default_provider || t('未设置')),
            },
            {
              label: t('启动模型'),
              value: String(draft.llm?.default_model || t('使用 Provider 默认值')),
            },
            {
              label: t('可用连接'),
              value: t('{{count}} 个', { count: effectiveProviders.length }),
            },
            { label: t('已定价模型'), value: t('{{count}} 个', { count: prices.length }) },
          ]}
        />
        <SettingsCard
          title={t('启动默认值')}
          description={t('只在进程启动时读取；修改后需要安全重启。')}
          badge={hotReloadBadge(startupFields, isHot, group)}
        >
          <div className="config-fields hub-settings-grid">
            {startupFields.map((key) => renderField(key, entriesByKey.get(key)))}
          </div>
        </SettingsCard>
        <SettingsCard
          title={t('Provider 连接')}
          description={t(
            '一个连接代表一套模型服务地址、接口协议、访问密钥和模型能力。正在执行的单次调用不受影响，下一次调用使用新连接。',
          )}
          badge={{ label: t('修改后立即生效'), tone: 'accent' }}
          action={
            <Button variant="outline" size="sm" onClick={() => openProviderEditor('new')}>
              <Plus size={14} />
              {t('添加连接')}
            </Button>
          }
        >
          {renderProviderConnections(
            Array.isArray(draft.llm?.managed_providers) ? draft.llm.managed_providers : [],
          )}
        </SettingsCard>
        <ProviderModelPriceEditor
          value={prices}
          providerNames={providerNames}
          onChange={(next) => change('model_prices', next)}
        />
        {messageNotice}
        {saveBar}
      </SettingsPage>
    )
  }

  const knownConfigGroup = Boolean(
    data.config && Object.prototype.hasOwnProperty.call(data.config, group),
  )
  const declarativePending =
    !CustomSettingsPanel && !knownConfigGroup && pluginsManaged && !webHostSnapshot.loaded
  if (declarativePending) {
    return <Loading error="" />
  }
  if (!CustomSettingsPanel && !knownConfigGroup) {
    return (
      <SettingsPage>
        <Panel
          title={group}
          note={t('该设置面板所属插件当前未启用或暂不可用，可前往插件管理查看。')}
          className="config-panel"
        >
          <div className="row-actions">
            <Button size="sm" variant="primary" onClick={() => navigate(sectionHref('plugins'))}>
              {t('前往插件管理')}
            </Button>
          </div>
        </Panel>
      </SettingsPage>
    )
  }

  if (settingsCards) {
    return (
      <SettingsPage>
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('存在等待重启的修改')}
          </NoticeBanner>
        )}
        {overrideStrip}
        {settingsCards}
        {messageNotice}
        {saveBar}
      </SettingsPage>
    )
  }

  return (
    <SettingsPage>
      <SettingsCard
        title={
          GROUP_LABELS[group]
            ? String(GROUP_LABELS[group]).startsWith('web.hub.')
              ? tr(GROUP_LABELS[group])
              : t(GROUP_LABELS[group])
            : group
        }
        description={configNote}
        badge={hotReloadBadge(
          visibleEntries.map(([key]) => key),
          isHot,
          group,
        )}
      >
        <div className="config-fields hub-settings-grid">
          {visibleEntries.map(([key, value]) => renderField(key, value))}
        </div>
      </SettingsCard>
      {group === 'api' && (
        <ExtraCommunicationTokens
          tokens={
            draft.api?.communication_tokens &&
            typeof draft.api.communication_tokens === 'object' &&
            !Array.isArray(draft.api.communication_tokens)
              ? draft.api.communication_tokens
              : {}
          }
          change={(next) => change('communication_tokens', next)}
          secretInputs={secretInputs}
          setSecretInputs={setSecretInputs}
          secretStatus={data.secret_status || {}}
          hot={isHot('api.communication_tokens')}
        />
      )}
      {messageNotice}
      {saveBar}
    </SettingsPage>
  )
}

/** Keys whose value the pricing page keeps in dedicated cards, not the startup grid. */
const LLM_MODEL_ORCHESTRATION_FIELDS = new Set([
  'summary_provider',
  'summary_model',
  'summary_thinking',
  'fallbacks',
  'vision_provider',
  'vision_model',
  'vision_thinking',
])

const LLM_CONFIG_FIELD_ORDER = [
  'default_provider',
  'default_model',
  'max_tokens',
  'thinking_effort',
  'summary_provider',
  'summary_model',
  'summary_thinking',
  'summary_thinking_effort',
  'fallbacks',
  'fallback_recovery_seconds',
  'vision_provider',
  'vision_model',
  'vision_thinking',
  'vision_thinking_effort',
  'managed_providers',
  'model_prices',
]

function orderedConfigEntries(group: string, value: Json): [string, unknown][] {
  if (!value || Array.isArray(value) || typeof value !== 'object') return []
  const order = group === 'llm' ? LLM_CONFIG_FIELD_ORDER : null
  if (!order) return Object.entries(value)
  const rank = new Map(order.map((key, index) => [key, index]))
  return Object.entries(value).sort(([left], [right]) => {
    const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER
    const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER
    return leftRank - rightRank || left.localeCompare(right)
  })
}
