import { useState, type ReactNode, Fragment } from 'react'
import { Trash2, Plus, X, TriangleAlert, Check } from 'lucide-react'
import {
  validateModelPrices,
  COMMON_MODEL_PRICE_CURRENCIES,
  modelPriceCurrencyDetails,
} from './settings/modelPricing'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { EditableCombobox, Select, Switch } from '@coworker/ui/primitives'
import type { Json } from './settings/types'
import { CONFIG_LABELS } from './settings/configLabels'
import { configFieldPresentation } from './settings/configFieldPresentation'
import { t, useAdminI18n } from '../i18n/admin'
import { LineNumberTextarea } from './LineNumberTextarea'
import { api, Field } from './primitives'
import { LOCALE_OPTIONS } from './providerSettings'
import { createSettingsRow, settingsRowKey } from './settings/settingsRowIdentity'

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function generateCommunicationToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `cwct_v1_${bytesToBase64Url(bytes)}`
}

const EXTRA_TOKEN_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/

const RESERVED_EXTRA_TOKEN_NAMES = new Set(['api', 'control'])

export function ExtraCommunicationTokens({
  tokens,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
  hot = false,
}: {
  tokens: Record<string, unknown>
  change: (value: Record<string, string>) => void
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Json
  hot?: boolean
}) {
  const [newName, setNewName] = useState('')
  const [copyState, setCopyState] = useState<
    Record<string, 'idle' | 'copying' | 'copied' | 'error'>
  >({})
  const names = Object.keys(tokens).sort()
  const asSecrets = (): Record<string, string> =>
    Object.fromEntries(Object.entries(tokens).map(([name]) => [name, '']))
  const secretPath = (name: string) => `api.communication_tokens.${name}`
  const trimmedName = newName.trim()
  const nameValid =
    EXTRA_TOKEN_NAME_RE.test(trimmedName) &&
    !RESERVED_EXTRA_TOKEN_NAMES.has(trimmedName) &&
    !(trimmedName in tokens)
  const nameMessage = !trimmedName
    ? ''
    : RESERVED_EXTRA_TOKEN_NAMES.has(trimmedName)
      ? t('api 与 control 是保留短名')
      : trimmedName in tokens
        ? t('这个短名已经有一把令牌了')
        : EXTRA_TOKEN_NAME_RE.test(trimmedName)
          ? ''
          : t('短名会用作 openai:{短名} 地址：以小写字母开头，之后只能用小写字母、数字、- 和 _')
  const addToken = () => {
    const name = newName.trim()
    if (!EXTRA_TOKEN_NAME_RE.test(name) || RESERVED_EXTRA_TOKEN_NAMES.has(name) || name in tokens)
      return
    change({ ...asSecrets(), [name]: '' })
    setSecretInputs({ ...secretInputs, [secretPath(name)]: generateCommunicationToken() })
    setNewName('')
  }
  const copyToken = async (name: string) => {
    setCopyState((current) => ({ ...current, [name]: 'copying' }))
    try {
      const result = await api<Json>(`/api/admin/communication-tokens/${encodeURIComponent(name)}`)
      const token = String(result.communication_token || '')
      if (!token) throw new Error(t('通信令牌未配置'))
      await navigator.clipboard.writeText(token)
      setCopyState((current) => ({ ...current, [name]: 'copied' }))
    } catch {
      setCopyState((current) => ({ ...current, [name]: 'error' }))
    }
    window.setTimeout(() => {
      setCopyState((current) => ({ ...current, [name]: 'idle' }))
    }, 1600)
  }
  return (
    <div className="extra-tokens">
      <div className="config-section-heading">
        <div>
          <b>
            {t('OpenAI 额外通信令牌')}
            {hot && <em className="effect-badge hot">{t('立即生效')}</em>}
          </b>
          <small>
            {t(
              '由她经 openai:control 签发。这里只做备份：复制或作废。短名对应 openai:{短名}，轮换密钥不改地址。主令牌不能在此改写。',
            )}
          </small>
        </div>
      </div>
      {names.length ? (
        names.map((name) => {
          const status = secretStatus[secretPath(name)] || {}
          const state = copyState[name] || 'idle'
          return (
            <article className="extra-token-row" key={name}>
              <Field
                label={name}
                hint={
                  status.configured
                    ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
                    : t('新令牌将在保存后生效')
                }
              >
                <code>openai:{name}</code>
              </Field>
              <button
                type="button"
                className="ghost mini"
                disabled={state === 'copying' || !status.configured}
                title={t('复制通信令牌')}
                onClick={() => void copyToken(name)}
              >
                {t(
                  state === 'copied'
                    ? '通信令牌已复制'
                    : state === 'copying'
                      ? '正在复制…'
                      : state === 'error'
                        ? '通信令牌复制失败'
                        : '复制令牌',
                )}
              </button>
              <button
                type="button"
                className="danger-icon"
                title={t('作废额外令牌')}
                onClick={() => {
                  const next = asSecrets()
                  delete next[name]
                  change(next)
                  setSecretInputs(
                    Object.fromEntries(
                      Object.entries(secretInputs).filter(([path]) => path !== secretPath(name)),
                    ),
                  )
                }}
              >
                <Trash2 size={15} />
              </button>
            </article>
          )
        })
      ) : (
        <div className="provider-empty">
          {t('还没有额外通信令牌。她可以用 openai:control 签发；管理员也可在此增加一把以免卡住。')}
        </div>
      )}
      <div className="extra-token-add">
        <input
          value={newName}
          maxLength={32}
          onChange={(event) => setNewName(event.target.value)}
          placeholder={t('短名，如 cursor')}
        />
        <button type="button" className="ghost mini" onClick={addToken} disabled={!nameValid}>
          <Plus size={14} />
          {t('增加一把')}
        </button>
        {nameMessage && <small className="extra-token-hint">{nameMessage}</small>}
      </div>
    </div>
  )
}

export function ComboboxField({
  id,
  label,
  hint,
  children,
}: {
  id: string
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {t(label)}
      </label>
      {children}
      {hint && <small>{t(hint)}</small>}
    </div>
  )
}

function StringListEditor({
  label,
  hint,
  value,
  onChange,
  placeholder,
}: {
  label: string
  hint: string
  value: string[]
  onChange: (value: string[]) => void
  placeholder: string
}) {
  const { guards: guardComposition } = useCompositionGuard()
  const [candidate, setCandidate] = useState('')
  const addCandidate = () => {
    const next = candidate.trim()
    if (!next || value.includes(next)) return
    onChange([...value, next])
    setCandidate('')
  }
  return (
    <div className="field string-list-field settings-row-wide">
      <span>{t(label)}</span>
      <div className="string-list-editor">
        {value.length > 0 ? (
          <div className="string-list-items">
            {value.map((item, index) => (
              <div className="string-list-item" key={`${item}:${index}`}>
                <code>{item}</code>
                <button
                  type="button"
                  onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
                  title={t('删除匹配规则')}
                  aria-label={t('删除匹配规则 {{item}}', { item })}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="string-list-empty">{t('当前不按 participant 匹配')}</div>
        )}
        <div className="string-list-add">
          <input
            value={candidate}
            onChange={(event) => setCandidate(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !guardComposition(event.nativeEvent)) {
                event.preventDefault()
                addCandidate()
              }
            }}
            placeholder={placeholder}
          />
          <button
            type="button"
            className="ghost mini"
            disabled={!candidate.trim() || value.includes(candidate.trim())}
            onClick={addCandidate}
          >
            <Plus size={14} />
            {t('添加规则')}
          </button>
        </div>
      </div>
      <small>{t(hint)}</small>
    </div>
  )
}

export function ProviderModelCapabilityEditor({
  value,
  onChange,
}: {
  value: Json[]
  onChange: (value: Json[]) => void
}) {
  const changeCapability = (index: number, key: string, nextValue: string | boolean) => {
    const next = value.map((item, itemIndex) =>
      itemIndex === index ? { ...item, [key]: nextValue } : item,
    )
    if (key === 'video' && nextValue === true) next[index].vision = true
    if (key === 'vision' && nextValue === false) next[index].video = false
    onChange(next)
  }
  return (
    <section className="provider-model-capabilities">
      <header>
        <div>
          <b>{t('自定义模型能力')}</b>
          <small>{t('为当前连接声明目录外模型或覆盖内置判断；能力按模型 ID 精确匹配。')}</small>
        </div>
        <button
          type="button"
          className="ghost mini"
          onClick={() =>
            onChange([
              ...value,
              createSettingsRow({ model: '', tools: false, vision: false, video: false }),
            ])
          }
        >
          <Plus size={13} />
          {t('添加模型')}
        </button>
      </header>
      {value.length ? (
        <div className="provider-model-list">
          {value.map((capability, index) => (
            <article key={settingsRowKey(capability)}>
              <label className="provider-model-id">
                <span>{t('模型 ID')}</span>
                <input
                  value={capability.model || ''}
                  onChange={(event) => changeCapability(index, 'model', event.target.value)}
                  placeholder="model-id"
                />
              </label>
              <div className="model-capability-toggles compact">
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.tools)}
                    onChange={(event) => changeCapability(index, 'tools', event.target.checked)}
                  />
                  <span>{t('工具调用')}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.vision)}
                    onChange={(event) => changeCapability(index, 'vision', event.target.checked)}
                  />
                  <span>{t('图片理解')}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.video)}
                    onChange={(event) => changeCapability(index, 'video', event.target.checked)}
                  />
                  <span>{t('视频理解')}</span>
                </label>
              </div>
              <button
                type="button"
                className="danger-icon"
                title={t('移除模型能力')}
                aria-label={t('移除模型能力')}
                onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 size={14} />
              </button>
            </article>
          ))}
        </div>
      ) : (
        <p>{t('尚未声明自定义模型；未列出的模型继续使用接口协议的内置能力目录。')}</p>
      )}
    </section>
  )
}

export function ProviderModelPriceEditor({
  value,
  onChange,
  providerNames,
}: {
  value: Json[]
  onChange: (value: Json[]) => void
  providerNames: string[]
}) {
  const { language } = useAdminI18n()
  const changePrice = (index: number, key: string, nextValue: unknown) => {
    onChange(
      value.map((item, itemIndex) => (itemIndex === index ? { ...item, [key]: nextValue } : item)),
    )
  }
  const numberValue = (raw: string, optional = false) =>
    raw === '' ? (optional ? null : '') : Number(raw)
  const validationError = validateModelPrices(value)
  const validationMessage =
    validationError === 'identity'
      ? t('模型定价必须填写 Provider 和模型 ID。')
      : validationError === 'currency'
        ? t('模型定价币种必须是三个英文字母。')
        : validationError === 'rates'
          ? t('输入价和输出价必须是非负数。')
          : validationError === 'cached_rate'
            ? t('缓存输入价必须留空或填写非负数。')
            : validationError === 'duplicate'
              ? t('同一个 Provider 中不能重复配置模型价格。')
              : ''
  const providerOptions = providerNames.map((name) => ({ value: name }))
  const currencyOptions = COMMON_MODEL_PRICE_CURRENCIES.map((currency) => {
    const details = modelPriceCurrencyDetails(currency, language)
    return {
      value: currency,
      label: details.displayName,
      detail: details.symbol === currency ? undefined : details.symbol,
    }
  })
  return (
    <section className="provider-model-prices" id="model-pricing">
      <header>
        <div>
          <b>{t('模型定价')}</b>
          <small>
            {t(
              '按 Provider 与模型 ID 精确匹配；价格单位为每百万 Token，修改后立即重算历史消费估算。',
            )}
          </small>
        </div>
        <button
          type="button"
          className="ghost mini"
          onClick={() =>
            onChange([
              ...value,
              createSettingsRow({
                provider: providerNames[0] || '',
                model: '',
                currency: 'USD',
                input_per_million: 0,
                output_per_million: 0,
                cached_input_per_million: null,
              }),
            ])
          }
        >
          <Plus size={13} />
          {t('添加价格')}
        </button>
      </header>
      {value.length ? (
        <div className="provider-price-list">
          {value.map((price, index) => (
            <article key={settingsRowKey(price)}>
              <div className="provider-price-object-grid">
                <ComboboxField
                  id={`model-price-provider-${settingsRowKey(price)}`}
                  label="Provider"
                  hint="可选择有效连接，也可输入历史 Provider"
                >
                  <EditableCombobox
                    id={`model-price-provider-${settingsRowKey(price)}`}
                    value={String(price.provider || '')}
                    options={providerOptions}
                    onChange={(next) => changePrice(index, 'provider', next)}
                    placeholder="openai"
                    emptyMessage={t('没有匹配的 Provider；可继续使用当前输入。')}
                    toggleLabel={t('展开 Provider 选项')}
                  />
                </ComboboxField>
                <Field label="模型 ID" hint="区分大小写并精确匹配">
                  <input
                    value={price.model || ''}
                    onChange={(event) => changePrice(index, 'model', event.target.value)}
                    placeholder="gpt-5.2"
                  />
                </Field>
                <ComboboxField
                  id={`model-price-currency-${settingsRowKey(price)}`}
                  label="币种"
                  hint="可选择常用币种，也可输入其他三字母代码"
                >
                  <EditableCombobox
                    id={`model-price-currency-${settingsRowKey(price)}`}
                    value={String(price.currency || '')}
                    options={currencyOptions}
                    onChange={(next) => changePrice(index, 'currency', next)}
                    placeholder="USD"
                    emptyMessage={t('没有匹配的常用币种；可继续使用三字母代码。')}
                    toggleLabel={t('展开币种选项')}
                    maxLength={3}
                    normalize={(next) => next.toUpperCase()}
                  />
                </ComboboxField>
              </div>
              <button
                type="button"
                className="danger-icon provider-price-remove"
                title={t('移除模型价格')}
                aria-label={t('移除模型价格')}
                onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 size={14} />
              </button>
              <div className="provider-price-rate-block">
                <div className="provider-price-rate-heading">
                  <span>{t('Token 单价')}</span>
                  <small>{t('以下金额均按每百万 Token 计算')}</small>
                </div>
                <div className="provider-price-rate-grid">
                  <Field label="输入">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={price.input_per_million ?? ''}
                      onChange={(event) =>
                        changePrice(index, 'input_per_million', numberValue(event.target.value))
                      }
                    />
                  </Field>
                  <Field label="输出">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={price.output_per_million ?? ''}
                      onChange={(event) =>
                        changePrice(index, 'output_per_million', numberValue(event.target.value))
                      }
                    />
                  </Field>
                  <Field label="缓存输入" hint="留空时使用普通输入价">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={price.cached_input_per_million ?? ''}
                      onChange={(event) =>
                        changePrice(
                          index,
                          'cached_input_per_million',
                          numberValue(event.target.value, true),
                        )
                      }
                      placeholder={t('同输入价')}
                    />
                  </Field>
                </div>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <p>{t('尚未配置模型价格；用量仍会统计 Token，但消费估算会标记为未定价。')}</p>
      )}
      {validationMessage && (
        <p className="field-error" role="alert">
          {validationMessage}
        </p>
      )}
      <div className="provider-price-note">
        <TriangleAlert size={15} />
        <span>
          {t(
            '消费为本地估算，不含请求费、图片或视频独立计费、缓存写入、阶梯价、折扣与税费；最终以 Provider 账单为准。',
          )}
        </span>
      </div>
    </section>
  )
}

function TransportListEditor({
  value,
  onChange,
}: {
  value: string[]
  onChange: (value: string[]) => void
}) {
  const options = [
    { value: 'websocket', label: 'WebSocket', hint: '桌面与网页聊天的实时连接' },
    { value: 'sse', label: 'SSE', hint: '基于事件流的实时连接' },
  ]
  const toggle = (transport: string, enabled: boolean) => {
    onChange(enabled ? [...value, transport] : value.filter((item) => item !== transport))
  }
  return (
    <div className="field transport-list-field settings-row-wide">
      <span>{t('透明接管实时信道')}</span>
      <div className="transport-list-editor">
        {options.map((option) => (
          <label key={option.value}>
            <input
              type="checkbox"
              checked={value.includes(option.value)}
              onChange={(event) => toggle(option.value, event.target.checked)}
            />
            <i>
              <Check size={12} />
            </i>
            <span>
              <b>{option.label}</b>
              <small>{t(option.hint)}</small>
            </span>
          </label>
        ))}
      </div>
      <small>
        {t('勾选后，这些实时信道会显示泡泡接手和归还的结构化状态。修改后需要安全重启。')}
      </small>
    </div>
  )
}

function JsonEditor({
  value,
  onChange,
  invalidText,
  onInvalidTextChange,
}: {
  value: unknown
  onChange: (value: unknown) => void
  invalidText?: string
  onInvalidTextChange: (text: string | undefined) => void
}) {
  const [formatted, setFormatted] = useState<{ value: unknown; text: string }>()
  const valid = invalidText === undefined
  const text =
    invalidText ??
    (formatted && Object.is(formatted.value, value)
      ? formatted.text
      : (JSON.stringify(value, null, 2) ?? ''))
  const edit = (next: string) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(next)
    } catch {
      onInvalidTextChange(next)
      return
    }
    setFormatted({ value: parsed, text: next })
    if (!valid) onInvalidTextChange(undefined)
    onChange(parsed)
  }
  return (
    <>
      <LineNumberTextarea
        className={`code-area compact${valid ? '' : ' invalid'}`}
        value={text}
        onChange={(event) => edit(event.target.value)}
        aria-invalid={!valid}
      />
      {!valid && (
        <small className="field-error" role="alert">
          {t('JSON 格式无效；修正后才能保存这个字段。')}
        </small>
      )}
    </>
  )
}

export function ConfigurationField({
  path,
  value,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
  invalidJsonText,
  setInvalidJsonText,
  hot = false,
  passiveMode = false,
  activeAdminToken,
  row = false,
}: {
  path: string
  value: unknown
  change: (value: unknown) => void
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Json
  invalidJsonText?: string
  setInvalidJsonText: (path: string, text: string | undefined) => void
  hot?: boolean
  passiveMode?: boolean
  activeAdminToken?: Json
  /** Render the caption in the row's copy column instead of inside a switch. */
  row?: boolean
}) {
  const [copyTokenState, setCopyTokenState] = useState<'idle' | 'copying' | 'copied' | 'error'>(
    'idle',
  )
  const segments = path.split('.')
  const key = segments[segments.length - 1] || path
  const label = CONFIG_LABELS[path] || humanize(key)
  const presentation = configFieldPresentation(path, { passiveMode })
  const copyCommunicationToken = async () => {
    setCopyTokenState('copying')
    try {
      const result = await api<Json>('/api/admin/communication-token')
      const token = String(result.communication_token || '')
      if (!token) throw new Error(t('通信令牌未配置'))
      await navigator.clipboard.writeText(token)
      setCopyTokenState('copied')
    } catch {
      setCopyTokenState('error')
    }
    window.setTimeout(() => setCopyTokenState('idle'), 1600)
  }
  if (presentation.editor === 'locale')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <Select value={String(value)} onChange={change} options={LOCALE_OPTIONS} />
      </Field>
    )
  if (presentation.editor === 'choice') {
    const choices = presentation.choices || []
    const current = String(value ?? '')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <Select
          value={current}
          onChange={change}
          options={[
            ...(!choices.some((choice) => choice.value === current)
              ? [{ value: current, label: current }]
              : []),
            ...choices.map((choice) => ({ value: choice.value, label: t(choice.label) })),
          ]}
        />
      </Field>
    )
  }
  if (
    presentation.editor === 'fallback-list' ||
    presentation.editor === 'cors-list' ||
    presentation.editor === 'participant-list'
  )
    return (
      <Fragment>
        {presentation.editor === 'participant-list' && (
          <div className="config-section-heading">
            <div>
              <b>{t('泡泡接管提示')}</b>
              <small>{t('控制哪些对话能看到泡泡接手、代答和归还；修改后需要安全重启。')}</small>
            </div>
          </div>
        )}
        <StringListEditor
          label={label}
          hint={presentation.hint || ''}
          value={Array.isArray(value) ? value.map(String) : []}
          onChange={change}
          placeholder={presentation.placeholder || ''}
        />
      </Fragment>
    )
  if (presentation.editor === 'transport-list')
    return (
      <TransportListEditor
        value={Array.isArray(value) ? value.map(String) : []}
        onChange={change}
      />
    )
  if (secretStatus[path] !== undefined) {
    const status = secretStatus[path] || {}
    const usesAdminToken =
      path === 'api.communication_token' && !status.configured && activeAdminToken?.configured
    const hint = status.configured
      ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
      : usesAdminToken
        ? t('当前使用管理员令牌；可设置独立令牌以隔离权限')
        : path.startsWith('web_search.')
          ? t(presentation.hint || '当前未配置')
          : t('当前未配置；请设置以保护 REST 消息、状态与 Desktop 通信')
    const placeholder = status.configured
      ? t('••••••••{{last4}}（留空保留）', { last4: status.last4 || '' })
      : usesAdminToken
        ? t('留空继续使用管理员令牌')
        : path.startsWith('web_search.')
          ? t('输入 API Key')
          : t('输入新值（建议设置）')
    return (
      <Field className="settings-row-wide" label={label} hot={hot} hint={hint}>
        <div className="secret-field-row">
          <input
            type="password"
            value={secretInputs[path] || ''}
            onChange={(event) => setSecretInputs({ ...secretInputs, [path]: event.target.value })}
            placeholder={placeholder}
          />
          {path === 'api.communication_token' && (
            <>
              <button
                type="button"
                className="ghost mini"
                title={t('生成符合 Relay 要求的通信令牌')}
                onClick={() =>
                  setSecretInputs({ ...secretInputs, [path]: generateCommunicationToken() })
                }
              >
                {t('生成')}
              </button>
              <button
                type="button"
                className="ghost mini"
                disabled={copyTokenState === 'copying'}
                title={t('复制通信令牌')}
                onClick={() => void copyCommunicationToken()}
              >
                {t(
                  copyTokenState === 'copied'
                    ? '通信令牌已复制'
                    : copyTokenState === 'copying'
                      ? '正在复制…'
                      : copyTokenState === 'error'
                        ? '通信令牌复制失败'
                        : '复制令牌',
                )}
              </button>
            </>
          )}
        </div>
      </Field>
    )
  }
  if (typeof value === 'boolean') {
    if (row)
      return (
        <Field label={label} hint={presentation.hint} hot={hot}>
          <Switch
            className="switch config-switch"
            aria-label={t(label)}
            checked={value}
            onChange={(event) => change(event.target.checked)}
          >
            {null}
          </Switch>
        </Field>
      )
    return (
      <Switch
        className="switch config-switch"
        checked={value}
        onChange={(event) => change(event.target.checked)}
      >
        {t(label)}
        {hot && <em className="effect-badge hot">{t('立即生效')}</em>}
      </Switch>
    )
  }
  if (typeof value === 'number')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <input
          type="number"
          value={value}
          min={presentation.minimum}
          max={presentation.maximum}
          step={presentation.step ?? 'any'}
          onChange={(event) => change(Number(event.target.value))}
        />
      </Field>
    )
  if (typeof value === 'string')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <input
          type={presentation.inputType}
          value={value}
          onChange={(event) => change(event.target.value)}
          placeholder={presentation.placeholder}
        />
      </Field>
    )
  return (
    <Field className="settings-row-wide" label={label} hint="JSON 结构" hot={hot}>
      <JsonEditor
        value={value}
        onChange={change}
        invalidText={invalidJsonText}
        onInvalidTextChange={(text) => setInvalidJsonText(path, text)}
      />
    </Field>
  )
}

export function humanize(text: string) {
  return text.replace(/_/g, ' ').replace(/\b\w/g, (m: string) => m.toUpperCase())
}
