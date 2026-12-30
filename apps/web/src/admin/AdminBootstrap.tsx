import { ac } from './adminStyles'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { useState, useRef, useEffect, useCallback, useMemo, type FormEvent } from 'react'
import { ADMIN_BOOTSTRAP_STEP_EP } from '@coworker/web-contracts'
import { useHostSlotEntries, useWebPluginHost } from '../runtime/WebPluginHostContext'
import { PluginErrorBoundary } from '../shell/PluginErrorBoundary'
import {
  ChevronRight,
  RotateCcw,
  ShieldCheck,
  Orbit,
  KeyRound,
  Brain,
  RefreshCw,
  TriangleAlert,
  Clock3,
  SlidersHorizontal,
  Database,
} from 'lucide-react'
import { settingsPanelRegistration } from './settings/registry'
import {
  Button,
  Checkbox,
  EditableCombobox,
  Input,
  SecretInput,
  Select,
} from '@coworker/ui/primitives'
import { Dialog } from '@coworker/ui/patterns'
import type { Json } from './settings/types'
import { useAdminI18n, AdminLanguageSwitch } from '../i18n/admin'
import {
  type BootstrapAdminTarget,
  resolveBootstrapAdminTarget,
  createBootstrapReconnectProof,
} from './bootstrapReconnect'
import { detectBrowserTimezone, bootstrapTimezoneAdvice } from './bootstrapTimezone'
import { api } from './primitives'
import { ConfigurationField } from './ConfigurationFields'
import {
  LOCALE_OPTIONS,
  preferredModelFor,
  providerTypeSelectEntries,
  thinkingEffortOptions,
} from './providerSettings'

const BOOTSTRAP_CONFIG_GROUP_ORDER = [
  'llm',
  'memory',
  'agent',
  'i18n',
  'api',
  'relay',
  'channel_access',
]

const BOOTSTRAP_CONFIG_GROUP_LABELS: Record<string, string> = {
  llm: 'common.models_providers',
  memory: 'bootstrap.memory_system',
  agent: 'bootstrap.agent_loop',
  i18n: 'common.runtime_language',
  api: 'bootstrap.api_service',
  relay: 'common.remote_access',
  channel_access: 'common.channel_access',
}

const BOOTSTRAP_CONFIG_GROUP_NOTES: Record<string, string> = {
  llm: 'bootstrap.the_first_provider_connection_is_created_from',
  memory: 'bootstrap.short_term_context_compression_tree_automatic',
  agent: 'bootstrap.all_loop_settings_for_directories_polling',
  i18n: 'bootstrap.controls_the_language_used_by_system_prompts',
  api: 'bootstrap.public_url_internal_bind_address_port_cors',
  relay: 'bootstrap.connection_instance_identity_and_authentication',
  channel_access: 'bootstrap.inbound_and_outbound_participant_matching_rules',
}

const BOOTSTRAP_CONFIG_EXCLUSIONS = new Set([
  'llm.default_provider',
  'llm.default_model',
  'llm.managed_providers',
  'llm.providers_file',
  'llm.runtime_config_file',
  'admin.token',
  'admin.config_file',
])

function bootstrapFieldVisible(group: string, key: string) {
  const path = `${group}.${key}`
  if (BOOTSTRAP_CONFIG_EXCLUSIONS.has(path)) return false
  return !(group === 'llm' && /_(api_key|base_url)$/.test(key))
}

/**
 * UI-only groups the first-run editor never renders. Everything the server
 * manages itself arrives in the bootstrap response as `managed_config_groups`
 * (assembled from the legacy config bridges + the bootstrap-managed paths);
 * this set only adds the purely presentational one.
 */
const BOOTSTRAP_CONFIG_UI_HIDDEN_GROUPS = new Set(['web_search'])

const BOOTSTRAP_MANAGED_GROUPS_FALLBACK = [
  'admin',
  'api',
  'desktop_updates',
  'llm',
  'telegram',
  'wecom',
  'weixin',
]

function bootstrapConfigurationGroups(configuration: Json, managedGroups: ReadonlySet<string>) {
  const visible = Object.keys(configuration).filter((group) => !managedGroups.has(group))
  const known = BOOTSTRAP_CONFIG_GROUP_ORDER.filter((group) => configuration[group] !== undefined)
  const extensions = visible.filter(
    (group) => group !== 'admin' && !BOOTSTRAP_CONFIG_GROUP_ORDER.includes(group),
  )
  return [...known, ...extensions]
}

/** The managed-group set for one bootstrap payload (server-driven, UI-only additions merged). */
function managedConfigGroupsOf(data: Json): ReadonlySet<string> {
  const fromServer = Array.isArray(data.managed_config_groups)
    ? (data.managed_config_groups as unknown[]).map((g) => String(g))
    : BOOTSTRAP_MANAGED_GROUPS_FALLBACK
  return new Set([...fromServer, ...BOOTSTRAP_CONFIG_UI_HIDDEN_GROUPS])
}

function bootstrapConfigurationChanges(
  baseline: Json,
  draft: Json,
  managedGroups: ReadonlySet<string>,
) {
  const changes: Json = {}
  for (const group of bootstrapConfigurationGroups(draft, managedGroups)) {
    if (group === 'channel_access') {
      if (JSON.stringify(baseline[group] || {}) !== JSON.stringify(draft[group] || {}))
        changes[group] = structuredClone(draft[group] || {})
      continue
    }
    const groupChanges: Json = {}
    for (const [key, value] of Object.entries(draft[group] || {})) {
      if (!bootstrapFieldVisible(group, key)) continue
      if (JSON.stringify(baseline[group]?.[key]) !== JSON.stringify(value))
        groupChanges[key] = structuredClone(value)
    }
    if (Object.keys(groupChanges).length) changes[group] = groupChanges
  }
  return changes
}

function BootstrapConfigurationEditor({
  baseline,
  value,
  change,
  replaceGroup,
  secretInputs,
  setSecretInputs,
  secretStatus,
  invalidJsonDrafts,
  setInvalidJsonText,
  initialGroup = 'llm',
  managedGroups,
}: {
  baseline: Json
  value: Json
  change: (group: string, key: string, value: unknown) => void
  replaceGroup: (group: string, value: Json) => void
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Json
  invalidJsonDrafts: ReadonlyMap<string, string>
  setInvalidJsonText: (path: string, text: string | undefined) => void
  initialGroup?: string
  managedGroups: ReadonlySet<string>
}) {
  const [group, setGroup] = useState(initialGroup)
  const { language, t } = useAdminI18n()
  const webHost = useWebPluginHost()
  const rawSteps = useHostSlotEntries(ADMIN_BOOTSTRAP_STEP_EP)
  const bootstrapSteps = useMemo(
    () => [...rawSteps].sort((a, b) => a.contribution.order - b.contribution.order),
    [rawSteps],
  )
  const translatePlugin = useCallback(
    (namespace: string, key: string) =>
      webHost
        ? webHost.provider.translate(namespace, key, undefined, language === 'zh' ? 'zh-CN' : 'en')
        : key,
    [webHost, language],
  )
  const activePluginStep = bootstrapSteps.find(
    (entry) => `plugin:${entry.contribution.id}` === group,
  )
  const panelRef = useRef<HTMLElement>(null)
  const groups = bootstrapConfigurationGroups(value, managedGroups)
  const fields = Object.entries(value[group] || {}).filter(([key]) =>
    bootstrapFieldVisible(group, key),
  )
  const groupHasInvalidJson = [...invalidJsonDrafts.keys()].some((path) =>
    path.startsWith(`${group}.`),
  )
  const groupDirty =
    groupHasInvalidJson ||
    JSON.stringify(baseline[group] || {}) !== JSON.stringify(value[group] || {}) ||
    Object.entries(secretInputs).some(([path, secret]) => path.startsWith(`${group}.`) && secret)
  const reset = () => {
    replaceGroup(group, structuredClone(baseline[group] || {}))
    setSecretInputs(
      Object.fromEntries(
        Object.entries(secretInputs).filter(([path]) => !path.startsWith(`${group}.`)),
      ),
    )
  }
  const CustomSettingsPanel =
    group === 'channel_access' ? settingsPanelRegistration(group)?.component : undefined
  useEffect(() => {
    panelRef.current?.scrollTo({ top: 0, behavior: 'auto' })
  }, [group])
  return (
    <div className={ac('bootstrap-config-workbench')}>
      <nav aria-label={t('bootstrap.complete_setup_configuration_groups')}>
        {groups.map((key) => {
          const dirty =
            [...invalidJsonDrafts.keys()].some((path) => path.startsWith(`${key}.`)) ||
            JSON.stringify(baseline[key] || {}) !== JSON.stringify(value[key] || {}) ||
            Object.entries(secretInputs).some(
              ([path, secret]) => path.startsWith(`${key}.`) && secret,
            )
          return (
            <button
              type="button"
              className={ac(group === key ? 'active' : '')}
              onClick={() => setGroup(key)}
              key={key}
            >
              <span>
                {t(BOOTSTRAP_CONFIG_GROUP_LABELS[key] || key)}
                {dirty && <i />}
              </span>
              <ChevronRight size={13} />
            </button>
          )
        })}
        {bootstrapSteps.map((entry) => {
          const stepKey = `plugin:${entry.contribution.id}`
          return (
            <button
              type="button"
              className={ac(group === stepKey ? 'active' : '')}
              onClick={() => setGroup(stepKey)}
              data-cw-bootstrap-nav={entry.contribution.id}
              key={stepKey}
            >
              <span>
                {translatePlugin(entry.contribution.namespace, entry.contribution.titleKey)}
              </span>
              <ChevronRight size={13} />
            </button>
          )
        })}
      </nav>
      <section className={ac('bootstrap-config-panel')} ref={panelRef}>
        {activePluginStep ? (
          <>
            <header>
              <div>
                <b>
                  {translatePlugin(
                    activePluginStep.contribution.namespace,
                    activePluginStep.contribution.titleKey,
                  )}
                </b>
                <small>
                  {translatePlugin(
                    activePluginStep.contribution.namespace,
                    activePluginStep.contribution.summaryKey,
                  )}
                </small>
              </div>
            </header>
            <PluginErrorBoundary
              key={activePluginStep.contribution.id}
              pluginId={activePluginStep.pluginId}
              onReloadPlugin={(id) => {
                void webHost?.loader.reloadPlugin(id)
              }}
            >
              <activePluginStep.contribution.Component pluginId={activePluginStep.pluginId} />
            </PluginErrorBoundary>
          </>
        ) : (
          <>
            <header>
              <div>
                <b>{t(BOOTSTRAP_CONFIG_GROUP_LABELS[group] || group)}</b>
                <small>{t(BOOTSTRAP_CONFIG_GROUP_NOTES[group] || '')}</small>
              </div>
              <Button
                variant="outline"
                size="sm"
                type="button"
                className={ac('ghost mini')}
                disabled={!groupDirty}
                onClick={reset}
              >
                <RotateCcw size={13} />
                {t('bootstrap.restore_recommended_values')}
              </Button>
            </header>
            {group === 'llm' && (
              <div className={ac('bootstrap-config-managed')}>
                <ShieldCheck size={15} />
                <span>
                  <b>{t('bootstrap.the_first_connection_is_managed_by_basic_setup')}</b>
                  <small>{t('bootstrap.provider_startup_model_api_key_and_base_url_use')}</small>
                </span>
              </div>
            )}
            {CustomSettingsPanel ? (
              <CustomSettingsPanel
                value={value[group] || {}}
                change={(key, next) => change(group, key, next)}
                apply={async () => true}
                dirty={groupDirty}
                saving={false}
                request={api}
                secretInputs={secretInputs}
                setSecretInputs={setSecretInputs}
                secretStatus={secretStatus}
              />
            ) : (
              <div className={ac('bootstrap-config-grid')}>
                {fields.map(([key, fieldValue]) => {
                  const path = `${group}.${key}`
                  return (
                    <ConfigurationField
                      key={path}
                      path={path}
                      value={fieldValue}
                      change={(next) => change(group, key, next)}
                      secretInputs={secretInputs}
                      setSecretInputs={setSecretInputs}
                      secretStatus={secretStatus}
                      invalidJsonText={invalidJsonDrafts.get(path)}
                      setInvalidJsonText={setInvalidJsonText}
                      passiveMode={Boolean(value.agent?.passive_mode)}
                    />
                  )
                })}
              </div>
            )}
            {groupHasInvalidJson && (
              <p className={ac('field-error')} role="alert">
                {t('bootstrap.fix_the_json_in_this_configuration_group_before')}
              </p>
            )}
          </>
        )}
      </section>
    </div>
  )
}

export function FirstRun({ data, onComplete }: { data: Json; onComplete: () => void }) {
  const { language, t, tr } = useAdminI18n()
  const catalogs = data.providers || []
  const configurationDefaults = data.defaults?.configuration || {}
  const managedConfigGroups = managedConfigGroupsOf(data)
  const [detectedTimezone] = useState(() => detectBrowserTimezone())
  const [configurationBaseline] = useState<Json>(() => structuredClone(configurationDefaults))
  const initialType = catalogs.some((item: Json) => item.type === 'deepseek')
    ? 'deepseek'
    : catalogs[0]?.type || 'openai'
  const [providerType, setProviderType] = useState(initialType)
  const [remoteModels, setRemoteModels] = useState<Record<string, string[]>>({})
  const staticModels: string[] =
    catalogs.find((item: Json) => item.type === providerType)?.models || []
  const models: string[] = remoteModels[providerType] || staticModels
  const providerDefaultModel: string =
    catalogs.find((item: Json) => item.type === providerType)?.default_model || ''
  const preferredModel = preferredModelFor(providerType, models, providerDefaultModel)
  const [model, setModel] = useState(preferredModel)
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [name, setName] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [discoveryError, setDiscoveryError] = useState('')
  const [configuration, setConfiguration] = useState<Json>(() =>
    structuredClone(configurationBaseline),
  )
  const [configurationSecrets, setConfigurationSecrets] = useState<Record<string, string>>({})
  const [invalidJsonDrafts, setInvalidJsonDrafts] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const [customModelCapabilities, setCustomModelCapabilities] = useState({
    tools: false,
    vision: false,
    video: false,
  })
  const submitInFlight = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<'form' | 'restarting'>('form')
  const [restartTarget, setRestartTarget] = useState<BootstrapAdminTarget | null>(null)
  const { guards: guardComposition } = useCompositionGuard()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [advancedInitialGroup, setAdvancedInitialGroup] = useState('llm')
  const advancedReturnFocus = useRef<HTMLButtonElement | null>(null)
  const normalizedModel = model.trim()
  const normalizedName = name.trim()
  const nameExamples =
    language === 'en' ? ['Mira', 'Rowan', 'Nova', 'Sol'] : ['阿澈', '星野', 'Nova', 'Mira']
  const productStyleName = /(?:coworker|co-worker|assistant|bot|助手|助理|机器人)$/i.test(
    normalizedName,
  )
  const customModel = normalizedModel !== '' && !staticModels.includes(normalizedModel)
  const passiveMode = Boolean(configuration.agent?.passive_mode)
  const serverTimezone =
    typeof data.server_timezone === 'string' && data.server_timezone.trim()
      ? data.server_timezone.trim()
      : t('bootstrap.unavailable')
  const timezoneAdvice = bootstrapTimezoneAdvice(detectedTimezone)
  const timezoneAdviceText = t('bootstrap.your_browser_uses_browsertimezone_coworker_does', {
    browserTimezone: timezoneAdvice.detectedTimezone,
  })
  const changeConfiguration = (group: string, key: string, next: unknown) =>
    setConfiguration((current) => ({
      ...current,
      [group]: { ...(current[group] || {}), [key]: next },
    }))
  const replaceConfigurationGroup = (group: string, next: Json) => {
    setConfiguration((current) => ({ ...current, [group]: next }))
    setInvalidJsonDrafts(
      (current) => new Map([...current].filter(([path]) => !path.startsWith(`${group}.`))),
    )
  }
  const setInvalidJsonText = useCallback(
    (path: string, text: string | undefined) =>
      setInvalidJsonDrafts((current) => {
        if (current.get(path) === text) return current
        const next = new Map(current)
        if (text === undefined) next.delete(path)
        else next.set(path, text)
        return next
      }),
    [],
  )
  const setPassiveMode = (next: boolean) => changeConfiguration('agent', 'passive_mode', next)
  const openAdvanced = (group: string, trigger: HTMLButtonElement) => {
    advancedReturnFocus.current = trigger
    setAdvancedInitialGroup(group)
    setAdvancedOpen(true)
  }
  const closeAdvanced = () => {
    setAdvancedOpen(false)
    window.requestAnimationFrame(() => advancedReturnFocus.current?.focus())
  }

  const changeProvider = (nextProvider: string) => {
    const nextMeta = catalogs.find((item: Json) => item.type === nextProvider)
    const nextModels: string[] = remoteModels[nextProvider] || nextMeta?.models || []
    setProviderType(nextProvider)
    setModel(preferredModelFor(nextProvider, nextModels, nextMeta?.default_model || ''))
    setCustomModelCapabilities({ tools: false, vision: false, video: false })
    setDiscoveryError('')
  }

  const discoverModels = async () => {
    if (!apiKey.trim() || discovering) return
    setDiscovering(true)
    setDiscoveryError('')
    try {
      const result = await api<Json>('/api/admin/model/discover', {
        method: 'POST',
        body: JSON.stringify({
          provider_type: providerType,
          api_key: apiKey.trim(),
          base_url: baseUrl.trim(),
        }),
      })
      const nextModels: string[] = Array.isArray(result.models) ? result.models.map(String) : []
      setRemoteModels((current) => ({ ...current, [providerType]: nextModels }))
      if (nextModels.length)
        setModel(preferredModelFor(providerType, nextModels, providerDefaultModel))
      if (result.error) setDiscoveryError(String(result.error))
    } catch (discoverError) {
      setDiscoveryError(
        discoverError instanceof Error
          ? discoverError.message
          : t('bootstrap.failed_to_fetch_the_model_catalog'),
      )
    } finally {
      setDiscovering(false)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (submitInFlight.current) return
    submitInFlight.current = true
    setSubmitting(true)
    setError('')
    try {
      const target = resolveBootstrapAdminTarget(
        window.location.href,
        configurationDefaults.api || {},
        configuration.api || {},
      )
      const reconnectProof = createBootstrapReconnectProof()
      await api('/api/admin/bootstrap', {
        method: 'POST',
        body: JSON.stringify({
          provider_type: providerType,
          model: normalizedModel,
          api_key: apiKey,
          base_url: baseUrl,
          coworker_name: normalizedName,
          reconnect_proof: reconnectProof,
          model_capabilities: customModel ? customModelCapabilities : null,
          configuration: bootstrapConfigurationChanges(
            configurationDefaults,
            configuration,
            managedConfigGroups,
          ),
          secrets: Object.fromEntries(
            Object.entries(configurationSecrets).filter(([, value]) => value !== ''),
          ),
        }),
      })
      setRestartTarget(target)
      setPhase('restarting')
      const deadline = Date.now() + 90_000
      const waitUntilReady = async () => {
        while (Date.now() < deadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 1500))
          try {
            if (target.originChanged) {
              const response = await fetch(target.reconnectUrl, { cache: 'no-store' })
              if (!response.ok) throw new Error('Coworker reconnect probe is not ready')
              const probe = await response.json()
              if (probe.proof !== reconnectProof)
                throw new Error('Coworker reconnect proof mismatch')
              window.location.replace(target.adminUrl)
              return
            }
            const status = await api<Json>('/api/admin/bootstrap')
            if (!status.required) {
              onComplete()
              return
            }
          } catch {
            /* Restart temporarily closes the connection. */
          }
        }
        setError(
          t(
            target.originChanged
              ? 'bootstrap.the_new_administrator_address_is_not_reachable'
              : 'bootstrap.configuration_was_saved_but_the_service_is',
          ),
        )
      }
      void waitUntilReady()
    } catch (e) {
      submitInFlight.current = false
      setSubmitting(false)
      setError(e instanceof Error ? e.message : t('bootstrap.initialization_failed'))
    }
  }

  return (
    <main className={ac('admin-login admin-bootstrap')}>
      <AdminLanguageSwitch
        className={ac('admin-local-preferences admin-language-toggle-floating')}
        switchClassName={ac('web-theme-switch')}
        languageClassName={ac('admin-language-toggle')}
      />
      <section className={ac('bootstrap-card')}>
        <aside className={ac('bootstrap-rail')}>
          <div className={ac('hub-brand-mark')}>
            <img src="/favicon.png" alt="" />
          </div>
          <p className={ac('eyebrow')}>{t('bootstrap.initial_setup')}</p>
          <h1>{tr('web.hub.title')}</h1>
          <p>{t('bootstrap.administrator_access_is_ready_connect_a_model')}</p>
          <ol className={ac('awakening-circuit')}>
            <li className={ac('done')}>
              <span>
                <KeyRound size={16} />
              </span>
              <div>
                <b>{t('bootstrap.access_credentials')}</b>
                <small>{t('bootstrap.securely_generated_and_saved')}</small>
              </div>
            </li>
            <li className={ac(phase === 'form' ? 'active' : 'done')}>
              <span>
                <Brain size={16} />
              </span>
              <div>
                <b>{t('bootstrap.model_connection')}</b>
                <small>
                  {phase === 'form'
                    ? t('bootstrap.waiting_for_input')
                    : t('bootstrap.configuration_saved')}
                </small>
              </div>
            </li>
            <li className={ac(phase === 'restarting' ? 'active' : '')}>
              <span>
                <RefreshCw size={16} />
              </span>
              <div>
                <b>{t('bootstrap.wake_runtime')}</b>
                <small>
                  {phase === 'restarting'
                    ? t('bootstrap.restarting_safely')
                    : t('bootstrap.runs_automatically_when_ready')}
                </small>
              </div>
            </li>
          </ol>
        </aside>
        <section className={ac('bootstrap-form-stage')}>
          {phase === 'restarting' ? (
            <div className={ac('bootstrap-restarting')} role="status">
              <div className={ac('restart-orbit')}>
                <Orbit size={34} />
                <i />
                <i />
              </div>
              <p className={ac('access-step')}>{t('bootstrap.setup_step_03')}</p>
              <h2>{t('bootstrap.starting_with_the_new_configuration')}</h2>
              <p>
                {t(
                  restartTarget?.originChanged
                    ? 'bootstrap.the_administrator_address_changed_when_the'
                    : 'bootstrap.the_console_opens_automatically_when_the',
                )}
              </p>
              {restartTarget?.originChanged && (
                <div className={ac('bootstrap-reconnect-target')}>
                  <span>{t('bootstrap.new_administrator_address')}</span>
                  <code>{restartTarget.adminUrl}</code>
                  <a className={ac('primary')} href={restartTarget.adminUrl}>
                    {t('bootstrap.open_new_address_now')}
                    <ChevronRight size={15} />
                  </a>
                </div>
              )}
              {error && (
                <p className={ac('form-error')} role="alert">
                  {error}
                </p>
              )}
            </div>
          ) : (
            <>
              <div className={ac('bootstrap-heading')}>
                <p className={ac('access-step')}>{t('bootstrap.setup_step_02')}</p>
                <h2>{t('bootstrap.configure_the_first_model_connection')}</h2>
                <p>
                  {t('bootstrap.these_values_are_written_to_the_local_admin')} <code>.env</code>
                  {t('bootstrap.msg')}
                </p>
              </div>
              <form
                className={ac('bootstrap-form')}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') guardComposition(event.nativeEvent)
                }}
                onSubmit={submit}
              >
                <div className={ac('bootstrap-sections')}>
                  <section className={ac('bootstrap-section')}>
                    <header className={ac('bootstrap-section-head')}>
                      <span className={ac('bootstrap-section-index')}>01</span>
                      <div>
                        <h3>{t('bootstrap.model_connection')}</h3>
                        <p>{t('bootstrap.choose_a_provider_and_enter_its_api_key_the')}</p>
                      </div>
                    </header>
                    <div className={ac('bootstrap-grid')}>
                      <label>
                        <span>{t('bootstrap.provider_type')}</span>
                        <Select
                          value={providerType}
                          onChange={changeProvider}
                          options={providerTypeSelectEntries(catalogs, providerType, t)}
                        />
                      </label>
                      <div className={ac('bootstrap-model-field')}>
                        <label id="bootstrap-model-label" htmlFor="bootstrap-model-input">
                          {t('common.startup_model')}
                        </label>
                        <EditableCombobox
                          id="bootstrap-model-input"
                          value={model}
                          options={models.map((item: string) => ({ value: item }))}
                          onChange={(next) => {
                            setModel(next)
                            setCustomModelCapabilities({
                              tools: false,
                              vision: false,
                              video: false,
                            })
                          }}
                          placeholder={t('common.choose_a_recommended_model_or_enter_a_model_id')}
                          emptyMessage={t(
                            'bootstrap.no_recommended_model_matches_you_can_still_use',
                          )}
                          toggleLabel={t('bootstrap.show_recommended_models')}
                        />
                      </div>
                      <label>
                        <span>API Key</span>
                        <SecretInput
                          autoFocus
                          required
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={t('bootstrap.saved_only_in_local_configuration')}
                          autoComplete="new-password"
                          showLabel={t('common.show_api_key')}
                          hideLabel={t('common.hide_api_key')}
                        />
                      </label>
                      <label>
                        <span>
                          {t('bootstrap.custom_base_url')} <em>{t('bootstrap.optional')}</em>
                        </span>
                        <div className={ac('bootstrap-base-url-row')}>
                          <Input
                            type="url"
                            value={baseUrl}
                            onChange={(e) => setBaseUrl(e.target.value)}
                            placeholder={t('bootstrap.leave_empty_to_use_the_official_endpoint')}
                          />
                          <Button
                            variant="outline"
                            size="sm"
                            type="button"
                            className={ac('ghost mini')}
                            disabled={!apiKey.trim() || discovering}
                            onClick={() => void discoverModels()}
                          >
                            {t(
                              discovering
                                ? 'bootstrap.fetching_model_catalog'
                                : 'bootstrap.fetch_model_catalog',
                            )}
                          </Button>
                        </div>
                        {discoveryError && (
                          <small className={ac('field-error')} role="alert">
                            {discoveryError}
                          </small>
                        )}
                      </label>
                    </div>
                    {customModel && (
                      <div className={ac('bootstrap-model-warning bootstrap-model-capabilities')}>
                        <TriangleAlert size={17} />
                        <div>
                          <b>{t('bootstrap.declare_this_custom_models_capabilities')}</b>
                          <p>{t('bootstrap.setup_does_not_run_a_potentially_billable')}</p>
                          <div className={ac('model-capability-toggles')}>
                            <label>
                              <Checkbox
                                checked={customModelCapabilities.tools}
                                onChange={(e) =>
                                  setCustomModelCapabilities((current) => ({
                                    ...current,
                                    tools: e.target.checked,
                                  }))
                                }
                              />
                              <span>
                                {t('common.tool_calls')}
                                <small>{t('bootstrap.required_for_primary_model')}</small>
                              </span>
                            </label>
                            <label>
                              <Checkbox
                                checked={customModelCapabilities.vision}
                                onChange={(e) =>
                                  setCustomModelCapabilities((current) => ({
                                    ...current,
                                    vision: e.target.checked,
                                    video: e.target.checked ? current.video : false,
                                  }))
                                }
                              />
                              <span>
                                {t('common.image_understanding')}
                                <small>{t('bootstrap.accepts_image_input')}</small>
                              </span>
                            </label>
                            <label>
                              <Checkbox
                                checked={customModelCapabilities.video}
                                onChange={(e) =>
                                  setCustomModelCapabilities((current) => ({
                                    ...current,
                                    video: e.target.checked,
                                    vision: e.target.checked ? true : current.vision,
                                  }))
                                }
                              />
                              <span>
                                {t('common.video_understanding')}
                                <small>{t('bootstrap.accepts_native_video_input')}</small>
                              </span>
                            </label>
                          </div>
                          {!customModelCapabilities.tools && (
                            <p className={ac('field-error')} role="alert">
                              {t('bootstrap.this_model_cannot_be_primary_confirm_tool')}
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </section>
                  <section className={ac('bootstrap-section')}>
                    <header className={ac('bootstrap-section-head')}>
                      <span className={ac('bootstrap-section-index')}>02</span>
                      <div>
                        <h3>{t('bootstrap.companion_identity')}</h3>
                        <p>{t('bootstrap.the_name_is_optional_she_can_decide_later')}</p>
                      </div>
                    </header>
                    <div className={ac('bootstrap-name-field')}>
                      <label>
                        <span>
                          {t('bootstrap.name_your_new_companion')}{' '}
                          <em>{t('bootstrap.optional')}</em>
                        </span>
                        <Input
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder={t('bootstrap.for_example_mira_rowan_nova_or_sol')}
                        />
                      </label>
                      <p>{t('bootstrap.choose_a_natural_name_as_you_would_for_a_child')}</p>
                      <div
                        className={ac('bootstrap-name-examples')}
                        aria-label={t('bootstrap.example_names_for_illustration_only')}
                      >
                        <small>{t('bootstrap.examples_only_not_recommendations')}</small>
                        {nameExamples.map((example) => (
                          <span key={example}>{example}</span>
                        ))}
                      </div>
                      {productStyleName && (
                        <div className={ac('bootstrap-name-warning')}>
                          <TriangleAlert size={14} />
                          {t('bootstrap.that_sounds_more_like_a_product_label_try_a')}
                        </div>
                      )}
                    </div>
                  </section>
                  <section className={ac('bootstrap-section')}>
                    <header className={ac('bootstrap-section-head')}>
                      <span className={ac('bootstrap-section-index')}>03</span>
                      <div>
                        <h3>{t('bootstrap.runtime_preferences')}</h3>
                        <p>{t('bootstrap.thinking_effort_runtime_language_and_startup')}</p>
                      </div>
                    </header>
                    <div className={ac('bootstrap-grid')}>
                      <label>
                        <span>
                          {t('common.primary_thinking_effort')} <em>{t('bootstrap.optional')}</em>
                        </span>
                        <Select
                          value={configuration.llm?.thinking_effort || ''}
                          onChange={(effort) =>
                            changeConfiguration('llm', 'thinking_effort', effort)
                          }
                          options={thinkingEffortOptions(t)}
                        />
                      </label>
                      <label>
                        <span>{t('common.runtime_language')}</span>
                        <Select
                          value={configuration.i18n?.locale || 'zh-CN'}
                          onChange={(locale) => changeConfiguration('i18n', 'locale', locale)}
                          options={LOCALE_OPTIONS}
                        />
                        <small>
                          {t('bootstrap.controls_system_prompts_tool_descriptions_and')}
                        </small>
                      </label>
                    </div>
                    <div className={ac('bootstrap-runtime-defaults')}>
                      <div className={ac('bootstrap-runtime-default')}>
                        <Clock3 size={17} />
                        <span>
                          <small className={ac('bootstrap-runtime-label')}>
                            {t('bootstrap.runtime_timezone')}
                            <em> · {t('bootstrap.system_managed')}</em>
                          </small>
                          <b>
                            <code>
                              {t('bootstrap.server')} · {serverTimezone}
                            </code>
                          </b>
                          {timezoneAdvice.available && (
                            <small
                              className={ac('bootstrap-timezone-guidance')}
                              role="note"
                              aria-label={timezoneAdviceText}
                              title={timezoneAdviceText}
                            >
                              <TriangleAlert size={10} />
                              <span>
                                <span>{t('bootstrap.browser_suggestion')}</span>
                                <code>{timezoneAdvice.recommendation}</code>
                              </span>
                            </small>
                          )}
                        </span>
                      </div>
                      <div
                        className={ac('bootstrap-mode-inline')}
                        role="radiogroup"
                        aria-label={t('bootstrap.startup_mode')}
                      >
                        <span>
                          <small>{t('bootstrap.startup_mode')}</small>
                          <b>
                            {t(
                              passiveMode
                                ? 'bootstrap.external_events_only_for_developers'
                                : 'bootstrap.proactive_for_most_users',
                            )}
                          </b>
                        </span>
                        <div>
                          <button
                            type="button"
                            className={ac(!passiveMode ? 'active' : '')}
                            role="radio"
                            aria-checked={!passiveMode}
                            onClick={() => setPassiveMode(false)}
                          >
                            {t('bootstrap.active_mode')}
                          </button>
                          <button
                            type="button"
                            className={ac(passiveMode ? 'active' : '')}
                            role="radio"
                            aria-checked={passiveMode}
                            onClick={() => setPassiveMode(true)}
                          >
                            {t('bootstrap.passive_mode')}
                          </button>
                        </div>
                      </div>
                      {passiveMode && (
                        <div className={ac('bootstrap-passive-guidance')}>
                          <TriangleAlert size={16} />
                          <p>
                            <b>{t('bootstrap.you_must_begin_the_first_run')}</b>
                            <span>
                              {t('bootstrap.after_setup_select_continue_running_from_the')}
                            </span>
                          </p>
                        </div>
                      )}
                    </div>
                  </section>
                </div>
                {error && (
                  <p className={ac('form-error')} role="alert">
                    {error}
                  </p>
                )}
                <div className={ac('bootstrap-submit-row')}>
                  <button
                    type="button"
                    className={ac('bootstrap-advanced-trigger')}
                    onClick={(event) => openAdvanced('llm', event.currentTarget)}
                  >
                    <SlidersHorizontal size={16} />
                    <span>
                      <b>{t('bootstrap.advanced_setup')}</b>
                      <small>{t('bootstrap.all_settings')}</small>
                    </span>
                  </button>
                  <Button
                    variant="primary"
                    type="submit"
                    className={ac('primary')}
                    disabled={
                      submitting ||
                      !apiKey.trim() ||
                      !normalizedModel ||
                      invalidJsonDrafts.size > 0 ||
                      (customModel && !customModelCapabilities.tools)
                    }
                  >
                    {t(
                      submitting
                        ? 'common.saving'
                        : passiveMode
                          ? 'bootstrap.save_and_wait_for_first_run'
                          : 'bootstrap.save_and_wake',
                    )}{' '}
                    <ChevronRight size={16} />
                  </Button>
                </div>
              </form>
              {advancedOpen && (
                <Dialog
                  size="lg"
                  className={ac('bootstrap-advanced-dialog')}
                  bodyClassName={ac('bootstrap-advanced-scroll')}
                  eyebrow={t('bootstrap.advanced_setup')}
                  title={t('bootstrap.advanced_setup_all_settings')}
                  description={t('bootstrap.adjust_the_complete_runtime_settings')}
                  closeLabel={t('bootstrap.close_advanced_setup')}
                  footer={
                    <>
                      <span>{t('bootstrap.these_changes_will_be_saved_with_the_basic_setup')}</span>
                      <Button variant="primary" onClick={closeAdvanced}>
                        {t('common.done')}
                      </Button>
                    </>
                  }
                  onDismiss={closeAdvanced}
                >
                  <div className={ac('bootstrap-config-intro')}>
                    <Database size={17} />
                    <p>
                      <b>{t('bootstrap.complete_configuration_workbench')}</b>
                      <span>{t('bootstrap.covers_models_memory_agent_runtime_language_api')}</span>
                    </p>
                  </div>
                  <BootstrapConfigurationEditor
                    initialGroup={advancedInitialGroup}
                    baseline={configurationBaseline}
                    value={configuration}
                    change={changeConfiguration}
                    replaceGroup={replaceConfigurationGroup}
                    secretInputs={configurationSecrets}
                    setSecretInputs={setConfigurationSecrets}
                    secretStatus={data.defaults?.secret_status || {}}
                    invalidJsonDrafts={invalidJsonDrafts}
                    setInvalidJsonText={setInvalidJsonText}
                    managedGroups={managedConfigGroups}
                  />
                </Dialog>
              )}
              <p className={ac('bootstrap-footnote')}>
                <ShieldCheck size={13} />
                {t('bootstrap.configuration_is_saved_in')} <code>data/admin_config.json</code>
                {t('bootstrap.the_api_key_is_never_shown_in_the_page')}
              </p>
            </>
          )}
        </section>
      </section>
    </main>
  )
}
