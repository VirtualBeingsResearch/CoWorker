import { ac } from './adminStyles'
import { useState, type ReactNode } from 'react'
import { Trash2, Plus, TriangleAlert, Check } from 'lucide-react'
import {
  validateModelPrices,
  COMMON_MODEL_PRICE_CURRENCIES,
  modelPriceCurrencyDetails,
} from './settings/modelPricing'
import { EditableCombobox, Select, Switch, SecretInput } from '@coworker/ui/primitives'
import { TagInput } from '@coworker/ui/patterns'
import { CopyButton, formatDefaultValue } from '@coworker/ui/patterns'
import type { Json } from './settings/types'
import { CONFIG_LABELS } from './settings/configLabels'
import { configFieldPresentation } from './settings/configFieldPresentation'
import { useAdminI18n } from '../i18n/admin'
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
  const { t } = useAdminI18n()
  const [newName, setNewName] = useState('')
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
      ? t('settings.api_and_control_are_reserved_short_names')
      : trimmedName in tokens
        ? t('settings.a_token_with_this_short_name_already_exists')
        : EXTRA_TOKEN_NAME_RE.test(trimmedName)
          ? ''
          : t('settings.short_names_form_the_openai_name_address_start')
  const addToken = () => {
    const name = newName.trim()
    if (!EXTRA_TOKEN_NAME_RE.test(name) || RESERVED_EXTRA_TOKEN_NAMES.has(name) || name in tokens)
      return
    change({ ...asSecrets(), [name]: '' })
    setSecretInputs({ ...secretInputs, [secretPath(name)]: generateCommunicationToken() })
    setNewName('')
  }
  return (
    <div className={ac('extra-tokens')}>
      <div className={ac('config-section-heading')}>
        <div>
          <b>
            {t('settings.openai_extra_communication_tokens')}
            {hot && <em className={ac('effect-badge hot')}>{t('common.applies_now')}</em>}
          </b>
          <small>{t('settings.she_issues_these_through_openai_control_this')}</small>
        </div>
      </div>
      {names.length ? (
        names.map((name) => {
          const status = secretStatus[secretPath(name)] || {}
          return (
            <article className={ac('extra-token-row')} key={name}>
              <Field
                label={name}
                hint={
                  status.configured
                    ? t('common.configured_ending_last4', { last4: status.last4 || '' })
                    : t('settings.the_new_token_takes_effect_after_save')
                }
              >
                <code>openai:{name}</code>
              </Field>
              <CopyButton
                variant="ghost"
                disabled={!status.configured}
                title={t('settings.copy_communication_token')}
                value={async () => {
                  const result = await api<Json>(
                    `/api/admin/communication-tokens/${encodeURIComponent(name)}`,
                  )
                  const token = String(result.communication_token || '')
                  if (!token) throw new Error(t('settings.communication_token_is_not_configured'))
                  return token
                }}
                label={t('settings.copy_token')}
                copyingLabel={t('settings.copying')}
                copiedLabel={t('settings.communication_token_copied')}
                failedLabel={t('settings.failed_to_copy_communication_token')}
              />
              <button
                type="button"
                className={ac('danger-icon')}
                title={t('settings.revoke_extra_token')}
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
        <div className={ac('provider-empty')}>
          {t('settings.there_are_no_extra_communication_tokens_yet_she')}
        </div>
      )}
      <div className={ac('extra-token-add')}>
        <input
          value={newName}
          maxLength={32}
          onChange={(event) => setNewName(event.target.value)}
          placeholder={t('settings.short_name_for_example_cursor')}
        />
        <button type="button" className={ac('ghost mini')} onClick={addToken} disabled={!nameValid}>
          <Plus size={14} />
          {t('settings.add_one')}
        </button>
        {nameMessage && <small className={ac('extra-token-hint')}>{nameMessage}</small>}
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
  const { t } = useAdminI18n()
  return (
    <div className={ac('field')}>
      <label className={ac('field-label')} htmlFor={id}>
        {t(label)}
      </label>
      {children}
      {hint && <small>{t(hint)}</small>}
    </div>
  )
}

function StringListEditor({
  id,
  label,
  hint,
  value,
  onChange,
  placeholder,
}: {
  id?: string
  label: string
  hint: string
  value: string[]
  onChange: (value: string[]) => void
  placeholder: string
}) {
  const { t } = useAdminI18n()
  return (
    <div id={id} className={ac('string-list-field settings-row-wide')}>
      <span>{t(label)}</span>
      <TagInput
        className={ac('string-list-editor')}
        values={value}
        onChange={onChange}
        addLabel={t('common.add_item')}
        removeLabel={(item) => t('common.remove_match_rule_item', { item })}
        emptyLabel={t('settings.no_participant_matching_is_configured')}
        placeholder={placeholder}
      />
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
  const { t } = useAdminI18n()
  const changeCapability = (index: number, key: string, nextValue: string | boolean) => {
    const next = value.map((item, itemIndex) =>
      itemIndex === index ? { ...item, [key]: nextValue } : item,
    )
    if (key === 'video' && nextValue === true) next[index].vision = true
    if (key === 'vision' && nextValue === false) next[index].video = false
    onChange(next)
  }
  return (
    <section className={ac('provider-model-capabilities')}>
      <header>
        <div>
          <b>{t('settings.custom_model_capabilities')}</b>
          <small>{t('settings.declare_models_outside_the_catalog_or_override')}</small>
        </div>
        <button
          type="button"
          className={ac('ghost mini')}
          onClick={() =>
            onChange([
              ...value,
              createSettingsRow({ model: '', tools: false, vision: false, video: false }),
            ])
          }
        >
          <Plus size={13} />
          {t('settings.add_model')}
        </button>
      </header>
      {value.length ? (
        <div className={ac('provider-model-list')}>
          {value.map((capability, index) => (
            <article key={settingsRowKey(capability)}>
              <label className={ac('provider-model-id')}>
                <span>{t('settings.model_id')}</span>
                <input
                  value={capability.model || ''}
                  onChange={(event) => changeCapability(index, 'model', event.target.value)}
                  placeholder="model-id"
                />
              </label>
              <div className={ac('model-capability-toggles compact')}>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.tools)}
                    onChange={(event) => changeCapability(index, 'tools', event.target.checked)}
                  />
                  <span>{t('common.tool_calls')}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.vision)}
                    onChange={(event) => changeCapability(index, 'vision', event.target.checked)}
                  />
                  <span>{t('common.image_understanding')}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.video)}
                    onChange={(event) => changeCapability(index, 'video', event.target.checked)}
                  />
                  <span>{t('common.video_understanding')}</span>
                </label>
              </div>
              <button
                type="button"
                className={ac('danger-icon')}
                title={t('settings.remove_model_capabilities')}
                aria-label={t('settings.remove_model_capabilities')}
                onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 size={14} />
              </button>
            </article>
          ))}
        </div>
      ) : (
        <p>{t('settings.no_custom_models_are_declared_unlisted_models')}</p>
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
  const { language, t } = useAdminI18n()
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
      ? t('settings.every_model_price_requires_a_provider_and_model')
      : validationError === 'currency'
        ? t('settings.a_model_price_currency_must_contain_three')
        : validationError === 'rates'
          ? t('settings.input_and_output_prices_must_be_non_negative')
          : validationError === 'cached_rate'
            ? t('settings.cached_input_price_must_be_blank_or_a_non')
            : validationError === 'duplicate'
              ? t('settings.a_provider_cannot_define_more_than_one_price')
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
    <section className={ac('provider-model-prices')} id="model-pricing">
      <header>
        <div>
          <b>{t('settings.model_pricing')}</b>
          <small>{t('settings.exact_match_provider_and_model_ids_prices_are')}</small>
        </div>
        <button
          type="button"
          className={ac('ghost mini')}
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
          {t('settings.add_price')}
        </button>
      </header>
      {value.length ? (
        <div className={ac('provider-price-list')}>
          {value.map((price, index) => (
            <article key={settingsRowKey(price)}>
              <div className={ac('provider-price-object-grid')}>
                <ComboboxField
                  id={`model-price-provider-${settingsRowKey(price)}`}
                  label="Provider"
                  hint="settings.choose_an_active_connection_or_enter_a"
                >
                  <EditableCombobox
                    id={`model-price-provider-${settingsRowKey(price)}`}
                    value={String(price.provider || '')}
                    options={providerOptions}
                    onChange={(next) => changePrice(index, 'provider', next)}
                    placeholder="openai"
                    emptyMessage={t('settings.no_matching_provider_you_can_keep_the_current')}
                    toggleLabel={t('settings.show_provider_options')}
                  />
                </ComboboxField>
                <Field label="settings.model_id" hint="settings.case_sensitive_exact_match">
                  <input
                    value={price.model || ''}
                    onChange={(event) => changePrice(index, 'model', event.target.value)}
                    placeholder="gpt-5.2"
                  />
                </Field>
                <ComboboxField
                  id={`model-price-currency-${settingsRowKey(price)}`}
                  label="settings.currency"
                  hint="settings.choose_a_common_currency_or_enter_another_three"
                >
                  <EditableCombobox
                    id={`model-price-currency-${settingsRowKey(price)}`}
                    value={String(price.currency || '')}
                    options={currencyOptions}
                    onChange={(next) => changePrice(index, 'currency', next)}
                    placeholder="USD"
                    emptyMessage={t('settings.no_matching_common_currency_you_can_keep_the')}
                    toggleLabel={t('settings.show_currency_options')}
                    maxLength={3}
                    normalize={(next) => next.toUpperCase()}
                  />
                </ComboboxField>
              </div>
              <button
                type="button"
                className={ac('danger-icon provider-price-remove')}
                title={t('settings.remove_model_price')}
                aria-label={t('settings.remove_model_price')}
                onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 size={14} />
              </button>
              <div className={ac('provider-price-rate-block')}>
                <div className={ac('provider-price-rate-heading')}>
                  <span>{t('settings.token_rates')}</span>
                  <small>{t('settings.all_amounts_below_are_per_million_tokens')}</small>
                </div>
                <div className={ac('provider-price-rate-grid')}>
                  <Field label="common.input">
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
                  <Field label="common.output">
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
                  <Field
                    label="settings.cached_input"
                    hint="settings.leave_blank_to_use_the_regular_input_price"
                  >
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
                      placeholder={t('settings.same_as_input')}
                    />
                  </Field>
                </div>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <p>{t('settings.no_model_prices_are_configured_tokens_are_still')}</p>
      )}
      {validationMessage && (
        <p className={ac('field-error')} role="alert">
          {validationMessage}
        </p>
      )}
      <div className={ac('provider-price-note')}>
        <TriangleAlert size={15} />
        <span>{t('settings.spend_is_a_local_estimate_it_excludes_request')}</span>
      </div>
    </section>
  )
}

function TransportListEditor({
  id,
  value,
  onChange,
}: {
  id?: string
  value: string[]
  onChange: (value: string[]) => void
}) {
  const { t } = useAdminI18n()
  const options = [
    {
      value: 'websocket',
      label: 'WebSocket',
      hint: 'settings.live_desktop_and_web_chat_connections',
    },
    { value: 'sse', label: 'SSE', hint: 'settings.live_connections_based_on_event_streams' },
  ]
  const toggle = (transport: string, enabled: boolean) => {
    onChange(enabled ? [...value, transport] : value.filter((item) => item !== transport))
  }
  return (
    <div id={id} className={ac('transport-list-field settings-row-wide')}>
      <span>{t('settings.handoff_live_transports')}</span>
      <div className={ac('transport-list-editor')}>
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
      <small>{t('settings.selected_live_transports_show_structured_bubble')}</small>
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
  const { t } = useAdminI18n()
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
        className={ac(`code-area compact${valid ? '' : ' invalid'}`)}
        value={text}
        onChange={(event) => edit(event.target.value)}
        aria-invalid={!valid}
      />
      {!valid && (
        <small className={ac('field-error')} role="alert">
          {t('common.invalid_json_fix_this_field_before_saving')}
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
  effectBadge,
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
  effectBadge?: 'hot' | 'restart'
  passiveMode?: boolean
  activeAdminToken?: Json
  /** Render the caption in the row's copy column instead of inside a switch. */
  row?: boolean
}) {
  const { t } = useAdminI18n()
  const segments = path.split('.')
  const key = segments[segments.length - 1] || path
  const label = CONFIG_LABELS[path] || humanize(key)
  const presentation = configFieldPresentation(path, { passiveMode })
  const fetchCommunicationToken = async () => {
    const result = await api<Json>('/api/admin/communication-token')
    const token = String(result.communication_token || '')
    if (!token) throw new Error(t('settings.communication_token_is_not_configured'))
    return token
  }
  const fieldId = `setting-${key}`
  const defaultLabel = formatDefaultValue({
    value: presentation.defaultValue,
    choices: presentation.choices?.map((choice) => ({
      value: choice.value,
      label: t(choice.label),
    })),
    labels: {
      enabled: t('common.enabled'),
      disabled: t('common.off_2'),
      empty: t('common.default_value_empty'),
    },
  })
  if (presentation.editor === 'locale')
    return (
      <Field
        id={fieldId}
        label={label}
        hint={presentation.hint}
        hot={hot}
        effectBadge={effectBadge}
        defaultLabel={defaultLabel}
      >
        <Select value={String(value)} onChange={change} options={LOCALE_OPTIONS} />
      </Field>
    )
  if (presentation.editor === 'choice') {
    const choices = presentation.choices || []
    const current = String(value ?? '')
    return (
      <Field
        id={fieldId}
        label={label}
        hint={presentation.hint}
        hot={hot}
        effectBadge={effectBadge}
        defaultLabel={defaultLabel}
      >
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
      <>
        {presentation.editor === 'participant-list' && (
          <div className={ac('config-section-heading')}>
            <div>
              <b>{t('settings.bubble_handoff_visibility')}</b>
              <small>{t('settings.choose_which_conversations_show_bubble_taking')}</small>
            </div>
          </div>
        )}
        <StringListEditor
          id={fieldId}
          label={label}
          hint={presentation.hint || ''}
          value={Array.isArray(value) ? value.map(String) : []}
          onChange={change}
          placeholder={presentation.placeholder || ''}
        />
      </>
    )
  if (presentation.editor === 'transport-list')
    return (
      <TransportListEditor
        id={fieldId}
        value={Array.isArray(value) ? value.map(String) : []}
        onChange={change}
      />
    )
  if (secretStatus[path] !== undefined) {
    const status = secretStatus[path] || {}
    const usesAdminToken =
      path === 'api.communication_token' && !status.configured && activeAdminToken?.configured
    const hint = status.configured
      ? t('common.configured_ending_last4', { last4: status.last4 || '' })
      : usesAdminToken
        ? t('settings.currently_using_the_administrator_token_set_a')
        : t('settings.not_configured_set_it_to_protect_rest_messages')
    const placeholder = status.configured
      ? t('common.last4_leave_blank_to_keep', { last4: status.last4 || '' })
      : usesAdminToken
        ? t('settings.leave_blank_to_keep_using_the_administrator')
        : t('settings.enter_a_new_value_recommended')
    return (
      <Field
        id={fieldId}
        className={ac('settings-row-wide')}
        label={label}
        hot={hot}
        effectBadge={effectBadge}
        defaultLabel={defaultLabel}
        hint={hint}
      >
        <div className={ac('secret-field-row')}>
          <SecretInput
            value={secretInputs[path] || ''}
            onChange={(event) => setSecretInputs({ ...secretInputs, [path]: event.target.value })}
            placeholder={placeholder}
            showLabel={t('common.show_secret')}
            hideLabel={t('common.hide_secret')}
          />
          {path === 'api.communication_token' && (
            <>
              <button
                type="button"
                className={ac('ghost mini')}
                title={t('settings.generate_a_relay_compatible_communication_token')}
                onClick={() =>
                  setSecretInputs({ ...secretInputs, [path]: generateCommunicationToken() })
                }
              >
                {t('settings.generate')}
              </button>
              <CopyButton
                variant="outline"
                size="sm"
                className={ac('ghost mini')}
                title={t('settings.copy_communication_token')}
                value={fetchCommunicationToken}
                label={t('settings.copy_token')}
                copyingLabel={t('settings.copying')}
                copiedLabel={t('settings.communication_token_copied')}
                failedLabel={t('settings.failed_to_copy_communication_token')}
              />
            </>
          )}
        </div>
      </Field>
    )
  }
  if (typeof value === 'boolean') {
    if (row)
      return (
        <Field
          id={fieldId}
          label={label}
          hint={presentation.hint}
          hot={hot}
          effectBadge={effectBadge}
          defaultLabel={defaultLabel}
        >
          <Switch
            className={ac('switch config-switch')}
            aria-label={t(label)}
            checked={value}
            onChange={(event) => change(event.target.checked)}
          >
            {null}
          </Switch>
        </Field>
      )
    return (
      <div id={fieldId}>
        <Switch
          className={ac('switch config-switch')}
          checked={value}
          onChange={(event) => change(event.target.checked)}
        >
          {t(label)}
          {(effectBadge === 'hot' || (!effectBadge && hot)) && (
            <em className={ac('effect-badge hot')}>{t('common.applies_now')}</em>
          )}
          {effectBadge === 'restart' && (
            <em className={ac('effect-badge restart')}>{t('common.restart_required_short')}</em>
          )}
        </Switch>
      </div>
    )
  }
  if (typeof value === 'number')
    return (
      <Field
        id={fieldId}
        label={label}
        hint={presentation.hint}
        hot={hot}
        effectBadge={effectBadge}
        defaultLabel={defaultLabel}
      >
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
      <Field
        id={fieldId}
        label={label}
        hint={presentation.hint}
        hot={hot}
        effectBadge={effectBadge}
        defaultLabel={defaultLabel}
      >
        <input
          type={presentation.inputType}
          value={value}
          title={value || undefined}
          onChange={(event) => change(event.target.value)}
          placeholder={presentation.placeholder}
        />
      </Field>
    )
  return (
    <Field
      id={fieldId}
      className={ac('settings-row-wide')}
      label={label}
      hint="settings.json_structure"
      hot={hot}
      effectBadge={effectBadge}
      defaultLabel={defaultLabel}
    >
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
