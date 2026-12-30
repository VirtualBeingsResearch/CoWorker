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
import { t, tr, useAdminI18n, AdminLanguageSwitch } from '../i18n/admin'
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
  llm: '模型与 Provider',
  memory: '记忆系统',
  agent: 'Agent 循环',
  i18n: '运行语言',
  api: 'API 服务',
  relay: '远程访问',
  channel_access: '信道访问',
}

const BOOTSTRAP_CONFIG_GROUP_NOTES: Record<string, string> = {
  llm: '首个 Provider 连接由上方统一生成；这里可以继续设置输出预算、摘要、视觉与降级链。',
  memory: '短期上下文、压缩树、自动召回、记忆抽取与人物记忆。',
  agent: '目录、轮询、批处理、Bubble、潜意识和主动运行的全部循环参数。',
  i18n: '控制系统 Prompt、工具说明和运行时通知所使用的语言。',
  api: '公开访问地址、内部监听地址、端口、跨域来源与桌面通信凭据。',
  relay: '自托管 Relay 的连接、实例身份与认证参数。',
  channel_access: '所有信道的入站和出站 participant 匹配规则。',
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

const BOOTSTRAP_CONFIG_HIDDEN_GROUPS = new Set([
  'desktop_updates',
  'web_search',
  'wecom',
  'weixin',
  'telegram',
])

function bootstrapConfigurationGroups(configuration: Json) {
  const visible = Object.keys(configuration).filter(
    (group) => !BOOTSTRAP_CONFIG_HIDDEN_GROUPS.has(group),
  )
  const known = BOOTSTRAP_CONFIG_GROUP_ORDER.filter((group) => configuration[group] !== undefined)
  const extensions = visible.filter(
    (group) => group !== 'admin' && !BOOTSTRAP_CONFIG_GROUP_ORDER.includes(group),
  )
  return [...known, ...extensions]
}

function bootstrapConfigurationChanges(baseline: Json, draft: Json) {
  const changes: Json = {}
  for (const group of bootstrapConfigurationGroups(draft)) {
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
}) {
  const [group, setGroup] = useState(initialGroup)
  const { language } = useAdminI18n()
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
  const groups = bootstrapConfigurationGroups(value)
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
    <div className="bootstrap-config-workbench">
      <nav aria-label={t('完整初始化配置组')}>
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
              className={group === key ? 'active' : ''}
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
              className={group === stepKey ? 'active' : ''}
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
      <section className="bootstrap-config-panel" ref={panelRef}>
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
                className="ghost mini"
                disabled={!groupDirty}
                onClick={reset}
              >
                <RotateCcw size={13} />
                {t('恢复推荐值')}
              </Button>
            </header>
            {group === 'llm' && (
              <div className="bootstrap-config-managed">
                <ShieldCheck size={15} />
                <span>
                  <b>{t('首个连接由基础设置管理')}</b>
                  <small>
                    {t('Provider、启动模型、API Key 和 Base URL 会以页面上方填写的连接为准。')}
                  </small>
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
              <div className="bootstrap-config-grid">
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
              <p className="field-error" role="alert">
                {t('请先修正这个配置组中的 JSON 格式。')}
              </p>
            )}
          </>
        )}
      </section>
    </div>
  )
}

export function FirstRun({ data, onComplete }: { data: Json; onComplete: () => void }) {
  const { language } = useAdminI18n()
  const catalogs = data.providers || []
  const configurationDefaults = data.defaults?.configuration || {}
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
      : t('未能读取')
  const timezoneAdvice = bootstrapTimezoneAdvice(detectedTimezone)
  const timezoneAdviceText = t(
    '检测到浏览器使用 {{browserTimezone}}。Coworker 不会修改系统时区；若时间显示不一致，建议在容器或启动环境中使用：',
    {
      browserTimezone: timezoneAdvice.detectedTimezone,
    },
  )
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
        discoverError instanceof Error ? discoverError.message : t('模型目录拉取失败'),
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
          configuration: bootstrapConfigurationChanges(configurationDefaults, configuration),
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
              ? '新管理员地址暂时无法访问，请稍后通过下方地址打开。'
              : '配置已经保存，但服务仍在重启。请稍后刷新页面。',
          ),
        )
      }
      void waitUntilReady()
    } catch (e) {
      submitInFlight.current = false
      setSubmitting(false)
      setError(e instanceof Error ? e.message : t('初始化失败'))
    }
  }

  return (
    <main className="admin-login admin-bootstrap">
      <AdminLanguageSwitch className="admin-language-toggle-floating" />
      <section className="bootstrap-card">
        <aside className="bootstrap-rail">
          <div className="hub-brand-mark">
            <img src="/favicon.png" alt="" />
          </div>
          <p className="eyebrow">{t('初始设置')}</p>
          <h1>{tr('web.hub.title')}</h1>
          <p>{t('管理员入口已经准备好。再连接一个模型服务，Coworker 就能开始工作。')}</p>
          <ol className="awakening-circuit">
            <li className="done">
              <span>
                <KeyRound size={16} />
              </span>
              <div>
                <b>{t('访问凭证')}</b>
                <small>{t('已安全生成并保存')}</small>
              </div>
            </li>
            <li className={phase === 'form' ? 'active' : 'done'}>
              <span>
                <Brain size={16} />
              </span>
              <div>
                <b>{t('模型连接')}</b>
                <small>{phase === 'form' ? t('等待填写') : t('配置已写入')}</small>
              </div>
            </li>
            <li className={phase === 'restarting' ? 'active' : ''}>
              <span>
                <RefreshCw size={16} />
              </span>
              <div>
                <b>{t('唤醒运行')}</b>
                <small>{phase === 'restarting' ? t('正在安全重启') : t('完成后自动进行')}</small>
              </div>
            </li>
          </ol>
        </aside>
        <section className="bootstrap-form-stage">
          {phase === 'restarting' ? (
            <div className="bootstrap-restarting" role="status">
              <div className="restart-orbit">
                <Orbit size={34} />
                <i />
                <i />
              </div>
              <p className="access-step">{t('设置步骤 03')}</p>
              <h2>{t('正在带着新配置醒来')}</h2>
              <p>
                {t(
                  restartTarget?.originChanged
                    ? '管理员访问地址已变更。服务恢复后会自动前往新地址；浏览器会要求你在新地址重新输入管理员令牌。'
                    : '页面会在服务恢复后自动进入照看室，不需要重复填写。',
                )}
              </p>
              {restartTarget?.originChanged && (
                <div className="bootstrap-reconnect-target">
                  <span>{t('新的管理员地址')}</span>
                  <code>{restartTarget.adminUrl}</code>
                  <a className="primary" href={restartTarget.adminUrl}>
                    {t('立即前往新地址')}
                    <ChevronRight size={15} />
                  </a>
                </div>
              )}
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
            </div>
          ) : (
            <>
              <div className="bootstrap-heading">
                <p className="access-step">{t('设置步骤 02')}</p>
                <h2>{t('配置第一个模型连接')}</h2>
                <p>
                  {t('这些值会写入本地管理配置，不需要创建')} <code>.env</code>
                  {t('。')}
                </p>
              </div>
              <form
                className="bootstrap-form"
                onKeyDown={(event) => {
                  if (event.key === 'Enter') guardComposition(event.nativeEvent)
                }}
                onSubmit={submit}
              >
                <div className="bootstrap-sections">
                  <section className="bootstrap-section">
                    <header className="bootstrap-section-head">
                      <span className="bootstrap-section-index">01</span>
                      <div>
                        <h3>{t('模型连接')}</h3>
                        <p>{t('选择一个 Provider，填写 API Key；模型目录可以实时拉取。')}</p>
                      </div>
                    </header>
                    <div className="bootstrap-grid">
                      <label>
                        <span>{t('供应商类型')}</span>
                        <Select
                          value={providerType}
                          onChange={changeProvider}
                          options={providerTypeSelectEntries(catalogs, providerType)}
                        />
                      </label>
                      <div className="bootstrap-model-field">
                        <label id="bootstrap-model-label" htmlFor="bootstrap-model-input">
                          {t('启动模型')}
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
                          placeholder={t('选择推荐模型或输入模型 ID')}
                          emptyMessage={t('没有匹配的推荐模型；仍可直接使用当前模型 ID。')}
                          toggleLabel={t('展开推荐模型')}
                        />
                      </div>
                      <label>
                        <span>API Key</span>
                        <SecretInput
                          autoFocus
                          required
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={t('只会保存到本机配置')}
                          autoComplete="new-password"
                          showLabel={t('显示 API Key')}
                          hideLabel={t('隐藏 API Key')}
                        />
                      </label>
                      <label>
                        <span>
                          {t('自定义 Base URL')} <em>{t('可选')}</em>
                        </span>
                        <div className="bootstrap-base-url-row">
                          <Input
                            type="url"
                            value={baseUrl}
                            onChange={(e) => setBaseUrl(e.target.value)}
                            placeholder={t('使用官方地址时留空')}
                          />
                          <Button
                            variant="outline"
                            size="sm"
                            type="button"
                            className="ghost mini"
                            disabled={!apiKey.trim() || discovering}
                            onClick={() => void discoverModels()}
                          >
                            {t(discovering ? '正在拉取模型目录…' : '拉取模型目录')}
                          </Button>
                        </div>
                        {discoveryError && (
                          <small className="field-error" role="alert">
                            {discoveryError}
                          </small>
                        )}
                      </label>
                    </div>
                    {customModel && (
                      <div className="bootstrap-model-warning bootstrap-model-capabilities">
                        <TriangleAlert size={17} />
                        <div>
                          <b>{t('声明这个自定义模型的能力')}</b>
                          <p>
                            {t(
                              '初始化不会发起可能计费的在线探测。请按当前 API 服务的实际能力选择；主模型必须支持工具调用。',
                            )}
                          </p>
                          <div className="model-capability-toggles">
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
                                {t('工具调用')}
                                <small>{t('主模型必需')}</small>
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
                                {t('图片理解')}
                                <small>{t('接受图片输入')}</small>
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
                                {t('视频理解')}
                                <small>{t('接受原生视频输入')}</small>
                              </span>
                            </label>
                          </div>
                          {!customModelCapabilities.tools && (
                            <p className="field-error" role="alert">
                              {t('当前模型不能作为主模型：请确认它支持工具调用，或选择其他模型。')}
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </section>
                  <section className="bootstrap-section">
                    <header className="bootstrap-section-head">
                      <span className="bootstrap-section-index">02</span>
                      <div>
                        <h3>{t('伙伴身份')}</h3>
                        <p>{t('名字可留空，她之后可以自己决定。')}</p>
                      </div>
                    </header>
                    <div className="bootstrap-name-field">
                      <label>
                        <span>
                          {t('给新伙伴取个名字')} <em>{t('可选')}</em>
                        </span>
                        <Input
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder={t('例如：阿澈、星野、Nova、Mira')}
                        />
                      </label>
                      <p>
                        {t(
                          '像给孩子取名一样，选择一个自然的称呼，不需要添加 Coworker、助手或 Bot 等产品后缀。留空时，她以后也可以自己取名。',
                        )}
                      </p>
                      <div className="bootstrap-name-examples" aria-label={t('名字举例，仅作说明')}>
                        <small>{t('仅作举例，不是推荐')}</small>
                        {nameExamples.map((example) => (
                          <span key={example}>{example}</span>
                        ))}
                      </div>
                      {productStyleName && (
                        <div className="bootstrap-name-warning">
                          <TriangleAlert size={14} />
                          {t('这个名字更像产品标识。可以试试更自然、能直接呼唤的名字。')}
                        </div>
                      )}
                    </div>
                  </section>
                  <section className="bootstrap-section">
                    <header className="bootstrap-section-head">
                      <span className="bootstrap-section-index">03</span>
                      <div>
                        <h3>{t('运行偏好')}</h3>
                        <p>{t('思考强度、运行语言和启动模式会随本次初始化写入。')}</p>
                      </div>
                    </header>
                    <div className="bootstrap-grid">
                      <label>
                        <span>
                          {t('主线思考强度')} <em>{t('可选')}</em>
                        </span>
                        <Select
                          value={configuration.llm?.thinking_effort || ''}
                          onChange={(effort) =>
                            changeConfiguration('llm', 'thinking_effort', effort)
                          }
                          options={thinkingEffortOptions()}
                        />
                      </label>
                      <label>
                        <span>{t('运行语言')}</span>
                        <Select
                          value={configuration.i18n?.locale || 'zh-CN'}
                          onChange={(locale) => changeConfiguration('i18n', 'locale', locale)}
                          options={LOCALE_OPTIONS}
                        />
                        <small>
                          {t('控制系统 Prompt、工具说明和运行时通知；界面语言用右上角切换')}
                        </small>
                      </label>
                    </div>
                    <div className="bootstrap-runtime-defaults">
                      <div className="bootstrap-runtime-default">
                        <Clock3 size={17} />
                        <span>
                          <small className="bootstrap-runtime-label">
                            {t('运行时区')}
                            <em> · {t('由系统环境决定')}</em>
                          </small>
                          <b>
                            <code>
                              {t('服务器')} · {serverTimezone}
                            </code>
                          </b>
                          {timezoneAdvice.available && (
                            <small
                              className="bootstrap-timezone-guidance"
                              role="note"
                              aria-label={timezoneAdviceText}
                              title={timezoneAdviceText}
                            >
                              <TriangleAlert size={10} />
                              <span>
                                <span>{t('仅提醒 · 建议')}</span>
                                <code>{timezoneAdvice.recommendation}</code>
                              </span>
                            </small>
                          )}
                        </span>
                      </div>
                      <div
                        className="bootstrap-mode-inline"
                        role="radiogroup"
                        aria-label={t('启动模式')}
                      >
                        <span>
                          <small>{t('启动模式')}</small>
                          <b>
                            {t(
                              passiveMode
                                ? '只响应外部事件 · 面向开发者'
                                : '会自主继续推进 · 推荐给大多数用户',
                            )}
                          </b>
                        </span>
                        <div>
                          <button
                            type="button"
                            className={!passiveMode ? 'active' : ''}
                            role="radio"
                            aria-checked={!passiveMode}
                            onClick={() => setPassiveMode(false)}
                          >
                            {t('主动模式')}
                          </button>
                          <button
                            type="button"
                            className={passiveMode ? 'active' : ''}
                            role="radio"
                            aria-checked={passiveMode}
                            onClick={() => setPassiveMode(true)}
                          >
                            {t('Passive 模式')}
                          </button>
                        </div>
                      </div>
                      {passiveMode && (
                        <div className="bootstrap-passive-guidance">
                          <TriangleAlert size={16} />
                          <p>
                            <b>{t('第一次运行需要由你开始')}</b>
                            <span>
                              {t(
                                '初始化完成后，请在管理员总览点击“继续运行”。第一次唤醒会参与形成她对这个世界最初的记忆。',
                              )}
                            </span>
                          </p>
                        </div>
                      )}
                    </div>
                  </section>
                </div>
                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="bootstrap-submit-row">
                  <button
                    type="button"
                    className="bootstrap-advanced-trigger"
                    onClick={(event) => openAdvanced('llm', event.currentTarget)}
                  >
                    <SlidersHorizontal size={16} />
                    <span>
                      <b>{t('高级初始化')}</b>
                      <small>{t('全部参数')}</small>
                    </span>
                  </button>
                  <Button
                    variant="primary"
                    type="submit"
                    className="primary"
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
                        ? '正在保存…'
                        : passiveMode
                          ? '保存，等待第一次继续'
                          : '保存并唤醒',
                    )}{' '}
                    <ChevronRight size={16} />
                  </Button>
                </div>
              </form>
              {advancedOpen && (
                <Dialog
                  size="lg"
                  className="bootstrap-advanced-dialog"
                  bodyClassName="bootstrap-advanced-scroll"
                  eyebrow={t('高级初始化')}
                  title={t('高级初始化 · 全部参数')}
                  description={t(
                    '初始化时即可调整运行设置中的完整配置面；未修改的字段继续使用推荐值。',
                  )}
                  closeLabel={t('关闭高级初始化')}
                  footer={
                    <>
                      <span>{t('这些修改会与基础设置一起保存。')}</span>
                      <Button variant="primary" onClick={closeAdvanced}>
                        {t('完成')}
                      </Button>
                    </>
                  }
                  onDismiss={closeAdvanced}
                >
                  <div className="bootstrap-config-intro">
                    <Database size={17} />
                    <p>
                      <b>{t('完整配置工作台')}</b>
                      <span>
                        {t(
                          '共覆盖模型、记忆、Agent、运行语言、API、Relay、信道与微信。敏感值单独写入且不会回显。',
                        )}
                      </span>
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
                  />
                </Dialog>
              )}
              <p className="bootstrap-footnote">
                <ShieldCheck size={13} />
                {t('配置保存在')} <code>data/admin_config.json</code>
                {t('，API Key 不会回显到页面。')}
              </p>
            </>
          )}
        </section>
      </section>
    </main>
  )
}
