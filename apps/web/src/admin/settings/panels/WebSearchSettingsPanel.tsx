import { Globe, ListOrdered, PlugZap, SlidersHorizontal, TriangleAlert } from 'lucide-react'
import { useMemo, useState } from 'react'

import { t } from '../../../i18n/admin'
import { CONFIG_LABELS } from '../configLabels'
import { configFieldPresentation } from '../configFieldPresentation'
import {
  Button,
  Field,
  Input,
  SecretInput,
  Select,
  Switch,
  Tag,
  useToast,
} from '@coworker/ui/primitives'
import { Drawer, NoticeBanner } from '@coworker/ui/patterns'
import { SEARCH_BACKENDS, SearchBackendOrderEditor, searchBackendOrder } from '../searchBackends'
import type { Json, SettingsPanelProps } from '../types'

type ProviderDetails = {
  summary: string
  fields: string[]
  keyless?: boolean
}

type Provider = {
  id: string
  label: string
  summary: string
  fields: string[]
  keyless: boolean
}

const PROVIDER_DETAILS: Record<string, ProviderDetails> = {
  bocha: {
    summary: '中文网页搜索，适合资讯与通用检索。',
    fields: ['bocha_api_key'],
  },
  qianfan: {
    summary: '百度千帆搜索，覆盖中文网页与资讯。',
    fields: ['qianfan_api_key', 'qianfan_api_base'],
  },
  zhipu: {
    summary: '智谱开放平台 Web Search，支持搜索引擎与摘要长度设置。',
    fields: [
      'zhipu_api_key',
      'zhipu_use_llm_key',
      'zhipu_api_base',
      'zhipu_search_engine',
      'zhipu_content_size',
    ],
  },
  zhipu_prime: {
    summary: 'GLM Coding Plan 的联网搜索 MCP，密钥与开放平台不通用。',
    fields: [
      'zhipu_prime_api_key',
      'zhipu_prime_use_llm_key',
      'zhipu_prime_api_base',
      'zhipu_prime_content_size',
      'zhipu_prime_location',
    ],
  },
  deepseek: {
    summary: 'DeepSeek 官方搜索接口，可复用模型密钥。',
    fields: ['deepseek_api_key', 'deepseek_use_llm_key', 'deepseek_api_base'],
  },
  linkai: {
    summary: 'LinkAI 聚合搜索服务。',
    fields: ['linkai_api_key', 'linkai_api_base'],
  },
  anysearch: {
    summary: '支持匿名额度，可指定区域与语言。',
    fields: ['anysearch_api_key', 'anysearch_anonymous', 'anysearch_zone', 'anysearch_language'],
  },
  serply: {
    summary: 'Serply 搜索 API。',
    fields: ['serply_api_key'],
  },
  tavily: {
    summary: '面向 AI 应用的搜索 API，可选择搜索深度。',
    fields: ['tavily_api_key', 'tavily_search_depth'],
  },
  searxng: {
    summary: '自托管元搜索，不需要密钥。',
    fields: ['searxng_url', 'searxng_language', 'searxng_categories'],
  },
  keenable: {
    summary: '支持匿名额度的搜索服务。',
    fields: ['keenable_api_key', 'keenable_anonymous'],
  },
  ddgs: {
    summary: '无需密钥的 DuckDuckGo 搜索，始终可用。',
    fields: ['ddgs_backend'],
    keyless: true,
  },
}

const PROVIDERS: Provider[] = SEARCH_BACKENDS.flatMap((backend) => {
  const details = PROVIDER_DETAILS[backend.id]
  return details ? [{ ...backend, ...details, keyless: details.keyless === true }] : []
})

const PROVIDER_BY_ID = new Map(PROVIDERS.map((provider) => [provider.id, provider]))

function humanize(text: string) {
  return text.replace(/_/g, ' ').replace(/\b\w/g, (match) => match.toUpperCase())
}

function secretConfigured(
  secretInputs: Record<string, string>,
  secretStatus: Record<string, { configured?: boolean; last4?: string }>,
  key: string,
) {
  return (
    Boolean(secretInputs[`web_search.${key}`]) ||
    secretStatus[`web_search.${key}`]?.configured === true
  )
}

function providerConfigured(
  providerId: string,
  value: Json,
  secretInputs: Record<string, string>,
  secretStatus: Record<string, { configured?: boolean; last4?: string }>,
) {
  switch (providerId) {
    case 'ddgs':
      return true
    case 'bocha':
      return secretConfigured(secretInputs, secretStatus, 'bocha_api_key')
    case 'qianfan':
      return secretConfigured(secretInputs, secretStatus, 'qianfan_api_key')
    case 'zhipu':
      return (
        secretConfigured(secretInputs, secretStatus, 'zhipu_api_key') ||
        (value.zhipu_use_llm_key === true && secretStatus['llm.zhipu_api_key']?.configured === true)
      )
    case 'zhipu_prime':
      return (
        secretConfigured(secretInputs, secretStatus, 'zhipu_prime_api_key') ||
        (value.zhipu_prime_use_llm_key === true &&
          secretStatus['llm.zhipu_api_key']?.configured === true)
      )
    case 'deepseek':
      return (
        secretConfigured(secretInputs, secretStatus, 'deepseek_api_key') ||
        (value.deepseek_use_llm_key === true &&
          secretStatus['llm.deepseek_api_key']?.configured === true)
      )
    case 'linkai':
      return secretConfigured(secretInputs, secretStatus, 'linkai_api_key')
    case 'anysearch':
      return (
        secretConfigured(secretInputs, secretStatus, 'anysearch_api_key') ||
        value.anysearch_anonymous === true
      )
    case 'serply':
      return secretConfigured(secretInputs, secretStatus, 'serply_api_key')
    case 'tavily':
      return secretConfigured(secretInputs, secretStatus, 'tavily_api_key')
    case 'searxng':
      return Boolean(String(value.searxng_url || '').trim())
    case 'keenable':
      return (
        secretConfigured(secretInputs, secretStatus, 'keenable_api_key') ||
        value.keenable_anonymous === true
      )
    default:
      return false
  }
}

function WebSearchField({
  fieldKey,
  value,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
}: {
  fieldKey: string
  value: unknown
  change: (key: string, next: unknown) => void
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Record<string, { configured?: boolean; last4?: string }>
}) {
  const path = `web_search.${fieldKey}`
  const label = CONFIG_LABELS[path] || humanize(fieldKey)
  const presentation = configFieldPresentation(path)
  const status = secretStatus[path]

  if (status !== undefined) {
    const placeholder = status.configured
      ? t('••••••••{{last4}}（留空保留）', { last4: status.last4 || '' })
      : t('输入 API Key')
    const hint = status.configured
      ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
      : t(presentation.hint || '当前未配置')
    return (
      <Field className="web-search-secret-field" label={t(label)} hint={hint}>
        {(control) => (
          <SecretInput
            {...control}
            autoComplete="off"
            spellCheck={false}
            value={secretInputs[path] || ''}
            onChange={(event) => setSecretInputs({ ...secretInputs, [path]: event.target.value })}
            placeholder={placeholder}
            showLabel={t('显示 API Key')}
            hideLabel={t('隐藏 API Key')}
            clearLabel={t('清除 API Key')}
            onClear={() => setSecretInputs({ ...secretInputs, [path]: '' })}
          />
        )}
      </Field>
    )
  }

  if (presentation.editor === 'choice') {
    const choices = presentation.choices || []
    const current = String(value ?? '')
    return (
      <Field
        className="web-search-choice-field"
        label={t(label)}
        hint={presentation.hint ? t(presentation.hint) : undefined}
      >
        {(control) => (
          <Select
            {...control}
            value={current}
            onChange={(next) => change(fieldKey, next)}
            options={[
              ...(!choices.some((choice) => choice.value === current)
                ? [{ value: current, label: current }]
                : []),
              ...choices.map((choice) => ({ value: choice.value, label: t(choice.label) })),
            ]}
          />
        )}
      </Field>
    )
  }

  if (typeof value === 'boolean') {
    return (
      <Field
        className="web-search-toggle-field"
        label={t(label)}
        hint={presentation.hint ? t(presentation.hint) : undefined}
      >
        <Switch
          checked={value}
          aria-label={t(label)}
          onChange={(event) => change(fieldKey, event.target.checked)}
        >
          {null}
        </Switch>
      </Field>
    )
  }

  if (typeof value === 'number') {
    return (
      <Field label={t(label)} hint={presentation.hint ? t(presentation.hint) : undefined}>
        {(control) => (
          <Input
            {...control}
            type="number"
            value={value}
            min={presentation.minimum}
            max={presentation.maximum}
            step={presentation.step ?? 'any'}
            onChange={(event) => change(fieldKey, Number(event.target.value))}
          />
        )}
      </Field>
    )
  }

  return (
    <Field label={t(label)} hint={presentation.hint ? t(presentation.hint) : undefined}>
      {(control) => (
        <Input
          {...control}
          type={presentation.inputType === 'url' ? 'url' : 'text'}
          spellCheck={false}
          value={String(value ?? '')}
          onChange={(event) => change(fieldKey, event.target.value)}
          placeholder={presentation.placeholder}
        />
      )}
    </Field>
  )
}

function ProviderCard({
  provider,
  active,
  disabled,
  configured,
  onConfigure,
  onToggleEnabled,
}: {
  provider: Provider
  active: boolean
  disabled: boolean
  configured: boolean
  onConfigure: () => void
  onToggleEnabled: (enabled: boolean) => void
}) {
  const state = disabled ? 'muted' : provider.keyless || configured ? 'ok' : 'warn'
  const stateTone = state === 'ok' ? 'success' : state === 'warn' ? 'warning' : 'muted'
  const stateLabel = disabled
    ? '已禁用'
    : provider.keyless
      ? '无需密钥'
      : configured
        ? '已配置'
        : '未配置'
  const className = [
    'web-search-provider',
    active ? 'is-active' : '',
    disabled ? 'is-disabled' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <article className={className}>
      <header className="web-search-provider-head">
        <button type="button" className="web-search-provider-toggle" onClick={onConfigure}>
          <span className="web-search-provider-mark" aria-hidden="true">
            <Globe size={16} />
          </span>
          <span className="web-search-provider-title">
            <b>{t(provider.label)}</b>
            <small title={t(provider.summary)}>{t(provider.summary)}</small>
          </span>
          {active && (
            <Tag shape="pill" tone="success" dot className="web-search-provider-active">
              {t('当前生效')}
            </Tag>
          )}
          <Tag shape="pill" tone={stateTone} className={`web-search-provider-state ${state}`}>
            {t(stateLabel)}
          </Tag>
        </button>
        <Switch
          checked={!disabled}
          aria-label={t('启用 {{name}}', { name: t(provider.label) })}
          onChange={(event) => onToggleEnabled(event.target.checked)}
        >
          {null}
        </Switch>
        <Button size="sm" variant="outline" onClick={onConfigure}>
          {t('配置')}
        </Button>
      </header>
    </article>
  )
}

export function WebSearchSettingsPanel({
  value,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
}: SettingsPanelProps) {
  const order = useMemo(() => searchBackendOrder(value.provider_order), [value.provider_order])
  const disabled = useMemo(
    () =>
      new Set(Array.isArray(value.disabled_providers) ? value.disabled_providers.map(String) : []),
    [value.disabled_providers],
  )
  const configured = useMemo(
    () =>
      new Set(
        PROVIDERS.filter((provider) =>
          providerConfigured(provider.id, value, secretInputs, secretStatus),
        ).map((provider) => provider.id),
      ),
    [secretInputs, secretStatus, value],
  )
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState<{
    enabled: boolean
    fields: Record<string, unknown>
    secrets: Record<string, string>
  } | null>(null)
  const [orderOpen, setOrderOpen] = useState(false)
  const notify = useToast()
  const strategy = String(value.strategy || 'auto')
  const pinnedProvider = String(value.provider || 'ddgs')
  const enabledCount = PROVIDERS.filter((provider) => !disabled.has(provider.id)).length
  const configuredCount = configured.size
  const available = order.filter((id) => !disabled.has(id) && configured.has(id))
  const activeProvider =
    strategy === 'fixed' && available.includes(pinnedProvider) ? pinnedProvider : available[0] || ''
  const activeBackend = PROVIDER_BY_ID.get(activeProvider)
  const pinnedEnabled = !disabled.has(pinnedProvider)
  const pinnedConfigured = configured.has(pinnedProvider)
  const editingProvider = editingId ? (PROVIDER_BY_ID.get(editingId) ?? null) : null
  const strategyPresentation = configFieldPresentation('web_search.strategy')
  const providerPresentation = configFieldPresentation('web_search.provider')
  const timeoutPresentation = configFieldPresentation('web_search.timeout_seconds')

  const toggleProvider = (id: string, enabled: boolean) => {
    change(
      'disabled_providers',
      order.filter((item) => (item === id ? !enabled : disabled.has(item))),
    )
  }

  const openEditor = (provider: Provider) => {
    const fields: Record<string, unknown> = {}
    const secrets: Record<string, string> = {}
    for (const fieldKey of provider.fields) {
      const path = `web_search.${fieldKey}`
      if (secretStatus[path] !== undefined) secrets[path] = secretInputs[path] || ''
      else fields[fieldKey] = value[fieldKey]
    }
    setEditingDraft({ enabled: !disabled.has(provider.id), fields, secrets })
    setEditingId(provider.id)
  }

  const closeEditor = () => {
    setEditingId(null)
    setEditingDraft(null)
  }

  const applyEditor = () => {
    if (!editingProvider || !editingDraft) return
    if (editingDraft.enabled !== !disabled.has(editingProvider.id)) {
      toggleProvider(editingProvider.id, editingDraft.enabled)
    }
    for (const [fieldKey, nextValue] of Object.entries(editingDraft.fields)) {
      if (!Object.is(value[fieldKey], nextValue)) change(fieldKey, nextValue)
    }
    const secretPaths = Object.keys(editingDraft.secrets)
    if (secretPaths.length > 0) {
      const nextSecrets = { ...secretInputs }
      let secretChanged = false
      for (const path of secretPaths) {
        const nextSecret = editingDraft.secrets[path] || ''
        if ((secretInputs[path] || '') !== nextSecret) {
          secretChanged = true
          if (nextSecret) nextSecrets[path] = nextSecret
          else delete nextSecrets[path]
        }
      }
      if (secretChanged) setSecretInputs(nextSecrets)
    }
    notify({ message: t('已应用到草稿，点击底部保存生效') })
    closeEditor()
  }

  return (
    <div className="web-search-settings">
      <section className="web-search-hero">
        <div className="web-search-hero-mark" aria-hidden="true">
          <Globe size={25} />
        </div>
        <div className="web-search-hero-copy">
          <span>{t('联网搜索')}</span>
          <h3>{t('搜索策略与后端凭据')}</h3>
          <p>
            {t(
              '自动模式按顺序选择第一个已启用且已配置的后端；固定模式优先使用指定后端。保存后立即生效。',
            )}
          </p>
        </div>
        <div className="web-search-hero-facts">
          <span>
            <b className={activeBackend ? '' : 'empty'}>
              {activeBackend ? t(activeBackend.label) : t('没有可用后端')}
            </b>
            {t('当前生效')}
          </span>
          <span>
            <b>{configuredCount}</b>
            {t('已配置后端')}
          </span>
          <span>
            <b>
              {enabledCount}/{PROVIDERS.length}
            </b>
            {t('已启用')}
          </span>
        </div>
      </section>

      <section className="web-search-section">
        <header>
          <div className="web-search-section-title">
            <SlidersHorizontal size={18} />
            <div>
              <b>{t('搜索策略')}</b>
              <small>{t('决定 search_web 如何在多个后端之间选择，以及单次请求的等待上限。')}</small>
            </div>
          </div>
        </header>
        <div className="web-search-policy-grid">
          <div id="setting-strategy">
            <Field
              label={t(CONFIG_LABELS['web_search.strategy'])}
              hint={strategyPresentation.hint ? t(strategyPresentation.hint) : undefined}
            >
              {(control) => (
                <Select
                  {...control}
                  value={strategy}
                  onChange={(next) => change('strategy', next)}
                  options={[
                    ...(!strategyPresentation.choices?.some((choice) => choice.value === strategy)
                      ? [{ value: strategy, label: strategy }]
                      : []),
                    ...(strategyPresentation.choices?.map((choice) => ({
                      value: choice.value,
                      label: t(choice.label),
                    })) ?? []),
                  ]}
                />
              )}
            </Field>
          </div>
          <div id="setting-provider">
            <Field
              label={t(CONFIG_LABELS['web_search.provider'])}
              hint={providerPresentation.hint ? t(providerPresentation.hint) : undefined}
            >
              {(control) => (
                <Select
                  {...control}
                  value={pinnedProvider}
                  onChange={(next) => change('provider', next)}
                  options={[
                    ...(!order.includes(pinnedProvider)
                      ? [{ value: pinnedProvider, label: pinnedProvider }]
                      : []),
                    ...order.flatMap((id) => {
                      const backend = PROVIDER_BY_ID.get(id)
                      if (!backend) return []
                      const suffix = !disabled.has(id)
                        ? configured.has(id)
                          ? ''
                          : ` · ${t('未配置')}`
                        : ` · ${t('已禁用')}`
                      return [{ value: id, label: `${t(backend.label)}${suffix}` }]
                    }),
                  ]}
                />
              )}
            </Field>
          </div>
          <div id="setting-timeout_seconds">
            <Field
              label={t(CONFIG_LABELS['web_search.timeout_seconds'])}
              hint={timeoutPresentation.hint ? t(timeoutPresentation.hint) : undefined}
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={timeoutPresentation.minimum}
                  max={timeoutPresentation.maximum}
                  step={timeoutPresentation.step ?? 'any'}
                  value={Number(value.timeout_seconds ?? 30)}
                  onChange={(event) => change('timeout_seconds', Number(event.target.value))}
                />
              )}
            </Field>
          </div>
        </div>
        {strategy === 'fixed' && (!pinnedEnabled || !pinnedConfigured) && (
          <NoticeBanner tone="warning" role="status" className="web-search-warning">
            <TriangleAlert size={16} />
            <span>{t('固定后端当前不可用，搜索会按自动顺序回退到下一个已配置后端。')}</span>
          </NoticeBanner>
        )}
      </section>

      <section className="web-search-section">
        <header>
          <div className="web-search-section-title">
            <ListOrdered size={18} />
            <div>
              <b>{t('自动顺序')}</b>
              <small>
                {t('点击“调整顺序”后拖动排序；关闭的后端不会参与自动、固定或模型指定。')}
              </small>
            </div>
          </div>
          <div className="web-search-section-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={orderOpen}
              onClick={() => setOrderOpen((current) => !current)}
            >
              {t(orderOpen ? '收起顺序' : '调整顺序')}
            </Button>
          </div>
        </header>
        {orderOpen ? (
          <SearchBackendOrderEditor value={value} onChange={change} heading={false} />
        ) : (
          <div className="web-search-order-summary" role="list" aria-label={t('当前自动顺序')}>
            {order.map((id, index) => {
              const backend = PROVIDER_BY_ID.get(id)
              if (!backend) return null
              const className = [
                disabled.has(id) ? 'disabled' : '',
                id === activeProvider ? 'active' : '',
              ]
                .filter(Boolean)
                .join(' ')
              return (
                <span className={className} role="listitem" key={id}>
                  <i>{index + 1}</i>
                  {t(backend.label)}
                </span>
              )
            })}
          </div>
        )}
      </section>

      <section className="web-search-section">
        <header>
          <div className="web-search-section-title">
            <PlugZap size={18} />
            <div>
              <b>{t('后端凭据')}</b>
              <small>
                {t('只有已启用且已配置的后端才会被使用；未配置密钥的后端会被自动跳过。')}
              </small>
            </div>
          </div>
        </header>
        <div className="web-search-provider-list">
          {PROVIDERS.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              active={provider.id === activeProvider}
              disabled={disabled.has(provider.id)}
              configured={configured.has(provider.id)}
              onConfigure={() => openEditor(provider)}
              onToggleEnabled={(enabled) => toggleProvider(provider.id, enabled)}
            />
          ))}
        </div>
      </section>

      {editingProvider && editingDraft && (
        <Drawer
          size="md"
          eyebrow={t('联网搜索')}
          title={t(editingProvider.label)}
          description={t(editingProvider.summary)}
          closeLabel={t('关闭')}
          footer={
            <>
              <Button variant="ghost" onClick={closeEditor}>
                {t('取消')}
              </Button>
              <Button variant="primary" onClick={applyEditor}>
                {t('应用到草稿')}
              </Button>
            </>
          }
          onDismiss={closeEditor}
        >
          <div className="provider-drawer-form">
            <Switch
              checked={editingDraft.enabled}
              onChange={(event) => {
                const enabled = event.target.checked
                setEditingDraft((current) => (current ? { ...current, enabled } : current))
              }}
            >
              {t('启用 {{name}}', { name: t(editingProvider.label) })}
            </Switch>
            {!editingDraft.enabled && (
              <NoticeBanner tone="warning" role="status">
                {t('已禁用；不会参与自动、固定或模型指定。')}
              </NoticeBanner>
            )}
            <div className="web-search-provider-fields">
              {editingProvider.fields.map((fieldKey) => (
                <WebSearchField
                  key={fieldKey}
                  fieldKey={fieldKey}
                  value={editingDraft.fields[fieldKey]}
                  change={(key, nextValue) =>
                    setEditingDraft((current) =>
                      current
                        ? { ...current, fields: { ...current.fields, [key]: nextValue } }
                        : current,
                    )
                  }
                  secretInputs={editingDraft.secrets}
                  setSecretInputs={(nextSecrets) =>
                    setEditingDraft((current) =>
                      current ? { ...current, secrets: nextSecrets } : current,
                    )
                  }
                  secretStatus={secretStatus}
                />
              ))}
            </div>
          </div>
        </Drawer>
      )}
    </div>
  )
}
