import { ac, adminStyles } from './adminStyles'
import { type TranslateFn } from '../i18n/admin'
import { useCallback, useEffect, useMemo, useState, type ComponentType } from 'react'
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
import {
  ADMIN_CHANNEL_ITEM_EP,
  ADMIN_SETTINGS_PANEL_EP,
  WEB_CONFIG_PATCHED_EVENT,
} from '@coworker/web-contracts'
import {
  useHostSlotEntries,
  useWebPluginHost,
  useWebPluginHostSnapshot,
} from '../runtime/WebPluginHostContext'
import { PluginErrorBoundary } from '../shell/PluginErrorBoundary'
import { DefaultChannelSummaryCard } from '../shell/DefaultChannelSummaryCard'
import { useChannelStatuses } from '../runtime/channelStatus'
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
import {
  NoticeBanner,
  Drawer,
  StickyActionBar,
  effectBadgesForKeys,
  useConfirm,
} from '@coworker/ui/patterns'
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
import { useAdminI18n } from '../i18n/admin'
import { sectionHref } from './adminNavigation'
import { HubTabs, useHubNavigate, usePageChrome } from './pageChrome'
import { usePluginRuntime } from './pluginRuntime'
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
  api: 'web.hub.api',
  admin: 'web.hub.access_tokens',
  channel_access: 'web.hub.channels',
}

const CORE_SETTINGS_GROUPS = new Set([
  'llm',
  'i18n',
  'memory',
  'agent',
  'api',
  'admin',
  'channel_access',
])

const CHANNEL_GROUPS = ['channel_access', 'api']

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

/** Short card captions for the core channel access page. */
const CHANNEL_NOTES: Record<string, string> = {
  channel_access: 'settings.rules_match_the_complete_canonical_participant',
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
  url.pathname = '/admin/settings'
  url.searchParams.delete('section')
  url.searchParams.set('group', targetGroup)
  url.searchParams.delete('source')
  url.hash = ''
  return `${url.pathname}${url.search}`
}

function accessRuleCount(value: Json | undefined, channel: string) {
  const rules = value?.[channel]
  if (!rules || typeof rules !== 'object') return 0
  return ['inbound_allow', 'inbound_deny', 'outbound_allow', 'outbound_deny'].reduce(
    (count, field) => count + (Array.isArray(rules[field]) ? rules[field].length : 0),
    0,
  )
}

/** The access-rule summary line of one channel ("N rules" / "Unrestricted"). */
function accessRulesDetail(t: TranslateFn, section: Json | undefined, channelId: string) {
  const count = accessRuleCount(section, channelId)
  return count ? t('settings.count_rules', { count }) : t('settings.unrestricted')
}

/**
 * Live status cards for every registered channel: plugin-contributed
 * `SummaryCard`s render for the channels that provide one, and every other
 * channel (builtin stream/desktop, Tier 1 declarative channels, external
 * plugins) falls back to `DefaultChannelSummaryCard` fed by the real
 * `GET /api/admin/channels` + SSE snapshot.
 */
function ChannelStatusRow({
  draft,
  channelEntries,
}: {
  draft: Json
  channelEntries: readonly {
    pluginId: string
    contribution: { channelId: string; SummaryCard?: ComponentType<{ pluginId: string }> }
  }[]
}) {
  const { t } = useAdminI18n()
  const webHost = useWebPluginHost()
  const navigate = useHubNavigate()
  const statuses = useChannelStatuses()
  const withCard = new Set(channelEntries.map((entry) => entry.contribution.channelId))
  const fallbackChannels = statuses.filter((status) => !withCard.has(status.id))
  return (
    <div className={ac('channel-status-row')}>
      {channelEntries.map((entry) => {
        const CustomSummaryCard = entry.contribution.SummaryCard
        return (
          <PluginErrorBoundary
            key={entry.contribution.channelId}
            pluginId={entry.pluginId}
            compact
            onReloadPlugin={(id) => {
              void webHost?.loader.reloadPlugin(id)
            }}
            onOpenPlugins={() => navigate(sectionHref('plugins'))}
          >
            {CustomSummaryCard ? (
              <CustomSummaryCard pluginId={entry.pluginId} />
            ) : (
              <DefaultChannelSummaryCard
                channelId={entry.contribution.channelId}
                detail={accessRulesDetail(t, draft.channel_access, entry.contribution.channelId)}
              />
            )}
          </PluginErrorBoundary>
        )
      })}
      {fallbackChannels.map((status) => (
        <DefaultChannelSummaryCard
          key={status.id}
          channelId={status.id}
          detail={accessRulesDetail(t, draft.channel_access, status.id)}
        />
      ))}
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
  const { language, t, tr } = useAdminI18n()
  const requestConfirm = useConfirm()
  const notify = useToast()
  const { isPluginActive, managed: pluginsManaged, loaded: pluginsLoaded } = usePluginRuntime()
  const webHost = useWebPluginHost()
  const webHostSnapshot = useWebPluginHostSnapshot()
  const slotSettingsPanels = useHostSlotEntries(ADMIN_SETTINGS_PANEL_EP)
  const slotChannelEntries = useHostSlotEntries(ADMIN_CHANNEL_ITEM_EP)
  const sortedChannelEntries = useMemo(
    () => [...slotChannelEntries].sort((a, b) => a.contribution.order - b.contribution.order),
    [slotChannelEntries],
  )
  const translatePlugin = useCallback(
    (namespace: string, key: string) =>
      webHost
        ? webHost.provider.translate(namespace, key, undefined, language === 'zh' ? 'zh-CN' : 'en')
        : key,
    [webHost, language],
  )
  const slotSettingsEntry = slotSettingsPanels.find((entry) => entry.contribution.group === group)
  const activeChannelEntry = sortedChannelEntries.find(
    (entry) => entry.contribution.channelId === group,
  )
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
  const channelWorkspace = CHANNEL_GROUPS.includes(group) || Boolean(activeChannelEntry)
  const channelTabItems = [
    { id: 'channel_access', label: t('settings.channel_access_rules') },
    ...sortedChannelEntries.map((entry) => ({
      id: entry.contribution.channelId,
      label: translatePlugin(entry.contribution.namespace, entry.contribution.tabLabelKey),
    })),
    { id: 'api', label: t('settings.rest_and_websocket') },
  ]
  // The channel routes share one sidebar entry, so the page owns their tabs.
  const channelTabs = (
    <HubTabs
      label={tr('web.hub.channels')}
      value={group}
      onChange={(next) => {
        if (next !== group) navigate(channelTabHref(next))
      }}
      items={channelTabItems}
    />
  )
  usePageChrome(channelWorkspace ? { tabs: channelTabs } : null, [
    channelWorkspace,
    group,
    sortedChannelEntries,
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
        target.classList.add(adminStyles['setting-row-highlight'])
        timer = window.setTimeout(
          () => target.classList.remove(adminStyles['setting-row-highlight']),
          2200,
        )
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
    ? t('settings.source', { source: data.sources.providers })
    : ''
  const configNote = t('common.effective_configuration_comes_from_envproviders', {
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
    group === 'channel_access'
      ? 'settings.channel_access_control_inbound_outbound_allow'
      : GROUP_LABELS[group]
  const saveBar = (
    <StickyActionBar
      className={ac('settings-save-bar')}
      sticky
      status={
        <span className={ac(`save-state${groupDirty ? ' dirty' : ''}`)}>
          {t(groupDirty ? 'common.unsaved_changes' : 'common.current_section_is_in_sync')}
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
                ? 'common.saving'
                : group === 'channel_access'
                  ? 'settings.save_apply_now'
                  : 'common.save_override',
            )}
          </>
        ),
      }}
      cancel={{
        disabled: saving || !groupDirty,
        onClick: resetGroup,
        children: t('common.discard_section_changes'),
      }}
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
  const renderField = (
    key: string,
    value: unknown,
    options: { row?: boolean; effectBadge?: 'hot' | 'restart' } = {},
  ) => {
    const path = `${group}.${key}`
    const effectBadge = options.effectBadge ?? (!options.row && isHot(path) ? 'hot' : undefined)
    if (HIDDEN_CONFIG.has(path) || key === 'config_file' || path.endsWith('runtime_config_file'))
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
          effectBadge={effectBadge}
          hint="settings.empty_uses_the_provider_default_choosing"
        >
          <Select
            value={String(value || '')}
            onChange={(effort) => change(key, effort)}
            options={thinkingEffortOptions(t)}
          />
        </Field>
      )
    if (path === 'llm.default_provider')
      return (
        <Field
          id={`setting-${key}`}
          key={key}
          label={CONFIG_LABELS[path]}
          effectBadge={effectBadge}
          hint="settings.connection_coworker_uses_first_at_startup"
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
        effectBadge={effectBadge}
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
      setProviderError(t('settings.the_connection_name_is_required'))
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
    notify({ message: t('settings.applied_to_draft_click_save_below_to_take_effect') })
    closeProviderEditor()
  }

  const removeManagedProvider = (index: number, provider: Json) => {
    void requestConfirm({
      title: t('settings.remove_provider_connection_name', {
        name: String(provider.name || provider.type || index + 1),
      }),
      tone: 'danger',
      confirmLabel: t('settings.remove_provider'),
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
    <div className={ac('provider-editor')} key="managed_providers">
      <div className={ac('provider-source-note')}>
        <Database size={16} />
        <p>
          <b>{t('settings.configuration_sources_remain_separate')}</b>
          <span>
            <code>.env</code> {t('settings.and')} <code>providers.json</code>
            {t('settings.connections_are_shown_read_only_edit_only_the')}
          </span>
        </p>
      </div>
      {externalProviders.length > 0 && (
        <div className={ac('provider-effective')}>
          <b>{t('settings.active_external_connections_read_only')}</b>
          {externalProviders.map((provider: Json) => (
            <span key={provider.name}>
              <strong>{provider.name}</strong>
              <code>{provider.type}</code>
              <small>{provider.base_url || t('settings.protocol_default_endpoint')}</small>
            </span>
          ))}
        </div>
      )}
      {value.length ? (
        <div className={ac('provider-summaries')}>
          {value.map((provider: Json, index: number) => {
            const secretPath = `llm.managed_providers.${index}.api_key`
            const status = data.secret_status[secretPath]
            const pendingKey = secretInputs[secretPath]
            const capabilities = Array.isArray(provider.model_capabilities)
              ? provider.model_capabilities
              : []
            return (
              <article className={ac('provider-summary')} key={settingsRowKey(provider)}>
                <div className={ac('provider-summary-main')}>
                  <div className={ac('provider-summary-line')}>
                    <b>{String(provider.name || t('settings.unnamed_connection'))}</b>
                    <Tag tone="accent">{String(provider.type || 'openai')}</Tag>
                    <Tag
                      shape="pill"
                      dot
                      tone={pendingKey ? 'warning' : status?.configured ? 'success' : 'neutral'}
                    >
                      {pendingKey
                        ? t('settings.new_key_pending_save')
                        : status?.configured
                          ? t('common.configured_ending_last4', { last4: status.last4 || '' })
                          : t('common.not_configured')}
                    </Tag>
                  </div>
                  <div className={ac('provider-summary-meta')}>
                    <span>
                      <em>{t('settings.base_url')}</em>
                      {provider.base_url ? (
                        <code>{String(provider.base_url)}</code>
                      ) : (
                        <span className={ac('provider-meta-fallback')}>
                          {t('settings.protocol_default_endpoint')}
                        </span>
                      )}
                    </span>
                    {provider.default_model ? (
                      <span>
                        <em>{t('settings.default_model')}</em>
                        <code>{String(provider.default_model)}</code>
                      </span>
                    ) : null}
                    {capabilities.length ? (
                      <span className={ac('provider-meta-plain')}>
                        {t('settings.count_model_capabilities', { count: capabilities.length })}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className={ac('row-actions')}>
                  <Button size="sm" onClick={() => openProviderEditor(index)}>
                    {t('common.edit')}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => removeManagedProvider(index, provider)}
                  >
                    {t('settings.remove')}
                  </Button>
                </div>
              </article>
            )
          })}
        </div>
      ) : (
        <EmptyState
          className={ac('provider-empty')}
          message={t('settings.no_provider_connections_are_available_select')}
        />
      )}
      {providerEditor !== null && providerDraft && (
        <Drawer
          size="md"
          eyebrow={t('settings.provider_connections')}
          title={
            providerEditor === 'new' ? t('settings.add_connection') : t('settings.edit_connection')
          }
          description={t('settings.after_applying_to_the_draft_use_the_page_footer')}
          closeLabel={t('common.off')}
          footer={
            <>
              <Button variant="ghost" onClick={closeProviderEditor}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" onClick={applyProviderDraft}>
                {t('settings.apply_to_draft')}
              </Button>
            </>
          }
          onDismiss={closeProviderEditor}
        >
          <div className={ac('provider-drawer-form')}>
            <SharedField
              label={t('settings.connection_name')}
              required
              error={providerError || undefined}
              hint={t('settings.name_referenced_by_model_orchestration')}
            >
              {(control) => (
                <Input
                  {...control}
                  value={providerDraft.name}
                  onChange={(e) => {
                    setProviderDraft({ ...providerDraft, name: e.currentTarget.value })
                    if (providerError) setProviderError('')
                  }}
                  placeholder={t('settings.for_example_openai_work')}
                />
              )}
            </SharedField>
            <SharedField label={t('settings.protocol')}>
              {(control) => (
                <Select
                  {...control}
                  value={providerDraft.type}
                  onChange={(type) => setProviderDraft({ ...providerDraft, type })}
                  options={providerTypeSelectEntries(providerTypes, providerDraft.type, t)}
                />
              )}
            </SharedField>
            <SharedField label={t('settings.service_address_base_url')}>
              {(control) => (
                <Input
                  {...control}
                  value={providerDraft.base_url}
                  onChange={(e) =>
                    setProviderDraft({ ...providerDraft, base_url: e.currentTarget.value })
                  }
                  placeholder={
                    providerTypes.find((item: Json) => item.type === providerDraft.type)
                      ?.default_base_url ||
                    t('settings.leave_empty_to_use_the_protocol_default_endpoint')
                  }
                />
              )}
            </SharedField>
            <SharedField
              label={t('settings.default_model')}
              hint={t('settings.used_when_a_call_does_not_specify_a_model')}
            >
              {(control) => (
                <Input
                  {...control}
                  value={providerDraft.default_model}
                  onChange={(e) =>
                    setProviderDraft({ ...providerDraft, default_model: e.currentTarget.value })
                  }
                  placeholder={t('settings.may_be_empty')}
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
                  showLabel={t('common.show_api_key')}
                  hideLabel={t('common.hide_api_key')}
                  clearLabel={t('settings.clear_api_key')}
                  onClear={() => setProviderDraft({ ...providerDraft, apiKey: '' })}
                  placeholder={t('settings.enter_api_key')}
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

  const effectBadgeFor = (keys: readonly string[]) =>
    effectBadgesForKeys(keys, (key) => isHot(`${group}.${key}`))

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
    const restEffect = effectBadgeFor(rest.map(([key]) => key))
    return (
      <>
        {rendered.map(({ meta, fields }) => {
          const effectFor = effectBadgeFor(fields)
          return (
            <SettingsCard
              key={meta.id}
              title={t(meta.title)}
              description={t(meta.description)}
              badge={hotReloadBadge(fields, isHot, group, t)}
            >
              <div className={ac('settings-rows')}>
                {fields.map((key) =>
                  renderField(key, entriesByKey.get(key), {
                    row: true,
                    effectBadge: effectFor(key),
                  }),
                )}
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
          )
        })}
        {rest.length > 0 && (
          <SettingsCard
            title={t('settings.other_settings')}
            description={t('settings.these_options_are_not_part_of_the_groups_above')}
          >
            <div className={ac('settings-rows')}>
              {rest.map(([key, value]) =>
                renderField(key, value, { row: true, effectBadge: restEffect(key) }),
              )}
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
            {t('common.changes_are_waiting_for_a_restart')}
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
      <PluginErrorBoundary
        key={slotSettingsEntry.contribution.key}
        pluginId={ownerPluginId}
        onReloadPlugin={(id) => {
          void webHost?.loader.reloadPlugin(id)
        }}
        onOpenPlugins={() => navigate(sectionHref('plugins'))}
      >
        <SlotPanel pluginId={ownerPluginId} />
      </PluginErrorBoundary>
    )
  }

  if (activeChannelEntry) {
    const ChannelPanel = activeChannelEntry.contribution.Panel
    const ownerPluginId = activeChannelEntry.contribution.namespace || activeChannelEntry.pluginId
    return (
      <PluginErrorBoundary
        key={activeChannelEntry.contribution.channelId}
        pluginId={ownerPluginId}
        onReloadPlugin={(id) => {
          void webHost?.loader.reloadPlugin(id)
        }}
        onOpenPlugins={() => navigate(sectionHref('plugins'))}
      >
        <ChannelPanel pluginId={ownerPluginId} />
      </PluginErrorBoundary>
    )
  }

  if (panelPluginPending) {
    return <Loading error="" />
  }

  if (panelPluginDisabled && panelPluginId) {
    return (
      <SettingsPage
        className={ac(channelWorkspace ? 'settings-page-wide settings-layout-channels' : '')}
      >
        <Panel
          title={panelTitle || group}
          note={t('settings.plugin_id_is_currently_disabled_so_its_channel', {
            id: panelPluginId,
          })}
          className={ac('config-panel')}
        >
          <div className={ac('row-actions')}>
            <Button size="sm" variant="primary" onClick={() => navigate(sectionHref('plugins'))}>
              {t('common.open_plugins')}
            </Button>
          </div>
        </Panel>
      </SettingsPage>
    )
  }

  if (CustomSettingsPanel) {
    return (
      <SettingsPage
        className={ac(channelWorkspace ? 'settings-page-wide settings-layout-channels' : '')}
      >
        {group === 'channel_access' && (
          <ChannelStatusRow draft={draft} channelEntries={sortedChannelEntries} />
        )}
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('common.changes_are_waiting_for_a_restart')}
          </NoticeBanner>
        )}
        <Panel title={panelTitle} note={channelNote || configNote} className={ac('config-panel')}>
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
            <p className={ac('settings-source-note')}>{configNote}</p>
          )}
        </Panel>
        {messageNotice}
        {saveBar}
      </SettingsPage>
    )
  }

  if (group === 'admin') {
    return (
      <SettingsPage className={ac('settings-page-wide')}>
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('common.changes_are_waiting_for_a_restart')}
          </NoticeBanner>
        )}
        <Panel title={GROUP_LABELS[group]} note={configNote} className={ac('config-panel')}>
          <div className={ac('admin-settings-status')}>
            <section
              className={ac(
                `admin-security-hero ${activeAdminToken?.configured ? 'ready' : 'missing'}`,
              )}
            >
              <div className={ac('security-seal')}>
                <ShieldCheck size={27} />
                <i />
              </div>
              <div>
                <span>{t('settings.protection_status')}</span>
                <h3>
                  {t(
                    activeAdminToken?.configured
                      ? 'settings.admin_access_is_protected'
                      : 'settings.admin_token_is_not_configured',
                  )}
                </h3>
                <p>
                  {activeAdminToken?.configured
                    ? t('settings.the_active_token_is_loaded_only_its_final_last4', {
                        last4: activeAdminToken.last4,
                      })
                    : t('settings.set_admin_token_in_the_startup_environment_then')}
                </p>
              </div>
              <b>{t(activeAdminToken?.configured ? 'settings.enabled' : 'common.disabled_2')}</b>
            </section>
            <div className={ac('admin-setting-cards')}>
              <article>
                <KeyRound size={18} />
                <div>
                  <span>{t('settings.token_source')}</span>
                  <b>{adminToken?.configured ? 'ADMIN__TOKEN' : t('settings.not_configured')}</b>
                  <small>{t('settings.rotate_tokens_through_startup_configuration')}</small>
                </div>
              </article>
              <article>
                <FileCog size={18} />
                <div>
                  <span>{t('settings.configuration_override_file')}</span>
                  <code>{data.override_path}</code>
                  <small>{t('settings.other_settings_persist_here_the_administrator')}</small>
                </div>
              </article>
              <article>
                <RefreshCw size={18} />
                <div>
                  <span>{t('settings.configuration_status')}</span>
                  <b>
                    {t(
                      data.pending_restart
                        ? 'common.waiting_for_safe_restart'
                        : 'settings.current_configuration_loaded',
                    )}
                  </b>
                  <small>
                    {t(
                      data.pending_restart
                        ? 'settings.saved_changes_apply_after_the_next_safe_restart'
                        : 'settings.no_admin_changes_are_waiting_for_a_restart',
                    )}
                  </small>
                </div>
              </article>
              <article>
                <Fingerprint size={18} />
                <div>
                  <span>{t('settings.browser_session')}</span>
                  <b>{t('settings.stays_after_you_close_the_page')}</b>
                  <small>{t('settings.the_administrator_token_stays_in_this_browser')}</small>
                </div>
              </article>
            </div>
            <div className={ac('admin-security-note')}>
              <TriangleAlert size={16} />
              <p>
                <b>{t('settings.how_to_rotate_the_administrator_token')}</b>
                <span>
                  {t('settings.change')} <code>ADMIN__TOKEN</code>
                  {t('settings.in_the_deployment_environment_then_run_a_safe')}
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
      <SettingsPage className={ac('settings-page-wide')}>
        <SettingsIntro title={tr('web.hub.providers_pricing')} note={configNote} />
        {data.pending_restart && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={16} />
            {t('common.changes_are_waiting_for_a_restart')}
          </NoticeBanner>
        )}
        {overrideStrip}
        <SettingsFacts
          facts={[
            {
              label: t('settings.startup_provider'),
              value: String(draft.llm?.default_provider || t('settings.not_set')),
            },
            {
              label: t('common.startup_model'),
              value: String(draft.llm?.default_model || t('settings.use_provider_default')),
            },
            {
              label: t('settings.available_connections'),
              value: t('settings.count', { count: effectiveProviders.length }),
            },
            {
              label: t('settings.priced_models'),
              value: t('settings.count', { count: prices.length }),
            },
          ]}
        />
        <SettingsCard
          title={t('settings.startup_defaults')}
          description={t('settings.read_only_when_the_process_starts_changes')}
          badge={hotReloadBadge(startupFields, isHot, group, t)}
        >
          <div className={ac('config-fields hub-settings-grid')}>
            {startupFields.map((key) => renderField(key, entriesByKey.get(key)))}
          </div>
        </SettingsCard>
        <SettingsCard
          title={t('settings.provider_connections')}
          description={t('settings.a_connection_holds_a_model_endpoint_protocol')}
          badge={{ label: t('settings.applies_immediately_after_changes'), tone: 'accent' }}
          action={
            <Button variant="outline" size="sm" onClick={() => openProviderEditor('new')}>
              <Plus size={14} />
              {t('settings.add_connection')}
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
    CORE_SETTINGS_GROUPS.has(group) &&
    data.config &&
    Object.prototype.hasOwnProperty.call(data.config, group),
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
          note={t('settings.the_plugin_owning_this_settings_panel_is')}
          className={ac('config-panel')}
        >
          <div className={ac('row-actions')}>
            <Button size="sm" variant="primary" onClick={() => navigate(sectionHref('plugins'))}>
              {t('common.open_plugins')}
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
            {t('common.changes_are_waiting_for_a_restart')}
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
          t,
        )}
      >
        <div className={ac('config-fields hub-settings-grid')}>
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
