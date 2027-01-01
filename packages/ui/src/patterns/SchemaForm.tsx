import { useId, useState } from 'react'
import { Input, Textarea } from '../primitives/FormControl.js'
import { SecretInput } from '../primitives/SecretInput.js'
import { Select } from '../primitives/Select.js'
import { Tag } from '../primitives/Status.js'
import { Switch } from '../primitives/Switch.js'
import { SettingsCard } from './SettingsPage.js'
import { TagInput } from './TagInput.js'
import { effectBadgesForKeys } from './effectBadges.js'
import css from './SchemaForm.module.css'

export interface SchemaFormOption {
  readonly value: string
  readonly labelKey: string
}

export interface SchemaFormField {
  readonly key: string
  readonly type:
    'string' | 'number' | 'integer' | 'boolean' | 'select' | 'secret' | 'string_list' | 'json'
  readonly labelKey: string
  readonly hintKey?: string
  readonly placeholderKey?: string
  readonly hotReload?: boolean
  /** Repeats the card-level apply-mode badge on every field; defaults to false. */
  readonly showHotReloadTag?: boolean
  readonly options?: readonly SchemaFormOption[]
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly required?: boolean
  readonly defaultValue?: string | number | boolean | readonly string[]
  readonly visibleWhen?: { readonly key: string; readonly equals: string | number | boolean }
}

export interface SchemaFormCard {
  readonly id: string
  readonly titleKey: string
  readonly descriptionKey?: string
  readonly fields: readonly SchemaFormField[]
}

export interface SchemaFormSecretStatus {
  readonly configured?: boolean
  readonly last4?: string
}

export interface SchemaFormLabels {
  readonly hotReload: string
  readonly appliesNow?: string
  readonly restartBadge?: string
  readonly restartRequired: string
  readonly partialHotReload: string
  readonly showSecret: string
  readonly hideSecret: string
  readonly clearSecret: string
  readonly secretConfigured: (last4: string) => string
  readonly secretUnset: string
  readonly secretKeepPlaceholder: (last4: string) => string
  readonly addListItem: string
  readonly removeListItem: (value: string) => string
  readonly emptyList: string
  readonly invalidJson: string
  readonly enabled: string
  readonly disabled: string
  readonly noFieldsHint?: string
  readonly addItemLabel?: string
  /** Formats a field's declared default for the label-row caption. */
  readonly defaultLabel?: (value: string) => string
}

export interface SchemaFormProps {
  readonly cards: readonly SchemaFormCard[]
  readonly values: Readonly<Record<string, unknown>>
  readonly onChange: (key: string, value: unknown) => void
  readonly secretInputs?: Readonly<Record<string, string>>
  readonly onSecretChange?: (key: string, value: string) => void
  readonly secretStatus?: Readonly<Record<string, SchemaFormSecretStatus | undefined>>
  readonly invalidJsonDrafts?: ReadonlyMap<string, string>
  readonly onInvalidJsonChange?: (key: string, text: string | undefined) => void
  readonly resolveText?: (key: string) => string
  readonly fieldIdPrefix?: string
  readonly disabled?: boolean
  readonly labels: SchemaFormLabels
  readonly className?: string
}

function defaultResolve(key: string): string {
  return key
}

function JsonSchemaInput({
  id,
  value,
  disabled,
  invalidText,
  invalidMessage,
  labelledBy,
  describedBy,
  onChange,
  onInvalidChange,
}: {
  id: string
  value: unknown
  disabled?: boolean
  invalidText?: string
  invalidMessage: string
  labelledBy: string
  describedBy?: string
  onChange: (next: unknown) => void
  onInvalidChange?: (next: string | undefined) => void
}) {
  const [formatted, setFormatted] = useState<{ value: unknown; text: string } | null>(null)
  const valid = invalidText === undefined
  const text =
    invalidText ??
    (formatted && Object.is(formatted.value, value)
      ? formatted.text
      : (JSON.stringify(value ?? {}, null, 2) ?? ''))

  const handleEdit = (nextText: string) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(nextText)
    } catch {
      onInvalidChange?.(nextText)
      return
    }
    setFormatted({ value: parsed, text: nextText })
    if (!valid) onInvalidChange?.(undefined)
    onChange(parsed)
  }

  return (
    <>
      <Textarea
        id={id}
        className={[css.jsonArea, !valid && css.jsonInvalid].filter(Boolean).join(' ')}
        value={text}
        disabled={disabled}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-invalid={!valid || undefined}
        onChange={(event) => handleEdit(event.currentTarget.value)}
      />
      {!valid && (
        <p className={css.fieldError} role="alert">
          {invalidMessage}
        </p>
      )}
    </>
  )
}

function formatDefaultDisplay(
  field: SchemaFormField,
  labels: SchemaFormLabels,
  resolveText: (key: string) => string,
): string | undefined {
  if (field.defaultValue === undefined || field.type === 'secret' || field.type === 'json') {
    return undefined
  }
  if (field.type === 'boolean') {
    return field.defaultValue ? labels.enabled : labels.disabled
  }
  if (field.type === 'string_list' && Array.isArray(field.defaultValue)) {
    return field.defaultValue.length ? field.defaultValue.join(', ') : undefined
  }
  if (field.type === 'select') {
    const raw = String(field.defaultValue)
    const option = (field.options ?? []).find((opt) => opt.value === raw)
    return option ? resolveText(option.labelKey) : raw
  }
  return String(field.defaultValue)
}

function cardBadge(fields: readonly SchemaFormField[], labels: SchemaFormLabels) {
  if (fields.length === 0) return undefined
  const hotCount = fields.filter((field) => field.hotReload === true).length
  if (hotCount === fields.length) return { label: labels.hotReload, tone: 'success' as const }
  if (hotCount > 0) return { label: labels.partialHotReload, tone: 'warning' as const }
  return { label: labels.restartRequired, tone: 'neutral' as const }
}

/**
 * Renders declarative plugin configuration cards using shared L1 primitives.
 * Host-neutral: every label, hint, and status caption is resolved via props.
 */
export function SchemaForm({
  cards,
  values,
  onChange,
  secretInputs = {},
  onSecretChange,
  secretStatus = {},
  invalidJsonDrafts,
  onInvalidJsonChange,
  resolveText = defaultResolve,
  fieldIdPrefix = 'setting-',
  disabled = false,
  labels,
  className,
}: SchemaFormProps) {
  const autoPrefix = useId()

  const isVisible = (field: SchemaFormField): boolean => {
    if (!field.visibleWhen) return true
    return values[field.visibleWhen.key] === field.visibleWhen.equals
  }

  return (
    <div className={[css.cards, className].filter(Boolean).join(' ')} data-cw-schema-form="">
      {cards.map((card) => {
        const visibleFields = card.fields.filter(isVisible)
        return (
          <SettingsCard
            key={card.id}
            title={resolveText(card.titleKey)}
            description={card.descriptionKey ? resolveText(card.descriptionKey) : undefined}
            badge={cardBadge(visibleFields, labels)}
          >
            {visibleFields.length === 0 ? (
              labels.noFieldsHint ? (
                <p className={css.emptyCardHint}>{labels.noFieldsHint}</p>
              ) : null
            ) : (
              <div className={css.rows}>
                {(() => {
                  const effectFor = effectBadgesForKeys(
                    visibleFields.map((field) => field.key),
                    (key) => visibleFields.find((field) => field.key === key)?.hotReload === true,
                  )
                  return visibleFields.map((field) => {
                    const fieldEffect =
                      field.showHotReloadTag !== undefined
                        ? field.showHotReloadTag
                          ? field.hotReload
                            ? 'hot'
                            : 'restart'
                          : undefined
                        : effectFor(field.key)
                    const rowId = `${fieldIdPrefix}${field.key}`
                    const controlId = `${autoPrefix}-${field.key}`
                    const labelId = `${controlId}-label`
                    const hintId = field.hintKey ? `${controlId}-hint` : undefined
                    const rawValue = values[field.key]
                    const placeholder = field.placeholderKey
                      ? resolveText(field.placeholderKey)
                      : undefined
                    const status = secretStatus[field.key]
                    const hintText =
                      field.type === 'secret'
                        ? status?.configured
                          ? labels.secretConfigured(status.last4 ?? '')
                          : field.hintKey
                            ? resolveText(field.hintKey)
                            : labels.secretUnset
                        : field.hintKey
                          ? resolveText(field.hintKey)
                          : undefined
                    const describedBy = hintText ? hintId : undefined
                    const defaultDisplay = formatDefaultDisplay(field, labels, resolveText)
                    const inputPlaceholder =
                      placeholder ??
                      ((field.type === 'string' ||
                        field.type === 'number' ||
                        field.type === 'integer') &&
                      field.defaultValue !== undefined
                        ? String(field.defaultValue)
                        : undefined)

                    const isWide = field.type === 'string_list' || field.type === 'json'

                    return (
                      <div
                        key={field.key}
                        id={rowId}
                        className={[
                          css.fieldRow,
                          isWide ? css.wideRow : undefined,
                          field.type === 'boolean' ? css.switchRow : undefined,
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        data-cw-schema-field={field.key}
                      >
                        <div className={css.fieldMeta}>
                          <div className={css.fieldLabelLine}>
                            <span id={labelId} className={css.fieldLabel}>
                              {resolveText(field.labelKey)}
                              {field.required && (
                                <span className={css.required} aria-hidden="true">
                                  {' '}
                                  *
                                </span>
                              )}
                            </span>
                            {fieldEffect === 'hot' && (
                              <Tag shape="pill" tone="success" className={css.effectTag}>
                                {labels.appliesNow ?? labels.hotReload}
                              </Tag>
                            )}
                            {fieldEffect === 'restart' && (
                              <Tag shape="pill" tone="warning" className={css.effectTag}>
                                {labels.restartBadge ?? labels.restartRequired}
                              </Tag>
                            )}
                            {defaultDisplay && (
                              <span className={css.defaultValue}>
                                {labels.defaultLabel
                                  ? labels.defaultLabel(defaultDisplay)
                                  : defaultDisplay}
                              </span>
                            )}
                          </div>
                          {hintText && (
                            <p id={hintId} className={css.fieldHint}>
                              {hintText}
                            </p>
                          )}
                        </div>

                        <div className={css.fieldControl}>
                          {field.type === 'boolean' && (
                            <Switch
                              id={controlId}
                              checked={Boolean(rawValue)}
                              disabled={disabled}
                              aria-label={`${resolveText(field.labelKey)}：${rawValue ? labels.enabled : labels.disabled}`}
                              aria-describedby={describedBy}
                              onChange={(event) => onChange(field.key, event.currentTarget.checked)}
                            >
                              {null}
                            </Switch>
                          )}

                          {field.type === 'string' && (
                            <Input
                              id={controlId}
                              value={
                                typeof rawValue === 'string' ? rawValue : String(rawValue ?? '')
                              }
                              placeholder={inputPlaceholder}
                              required={field.required}
                              disabled={disabled}
                              aria-labelledby={labelId}
                              aria-describedby={describedBy}
                              onChange={(event) => onChange(field.key, event.currentTarget.value)}
                            />
                          )}

                          {(field.type === 'number' || field.type === 'integer') && (
                            <Input
                              id={controlId}
                              type="number"
                              value={
                                rawValue === undefined || rawValue === null ? '' : String(rawValue)
                              }
                              min={field.min}
                              max={field.max}
                              step={field.step ?? (field.type === 'integer' ? 1 : 'any')}
                              placeholder={inputPlaceholder}
                              required={field.required}
                              disabled={disabled}
                              aria-labelledby={labelId}
                              aria-describedby={describedBy}
                              onChange={(event) => {
                                const raw = event.currentTarget.value
                                onChange(field.key, raw === '' ? '' : Number(raw))
                              }}
                            />
                          )}

                          {field.type === 'select' && (
                            <Select
                              id={controlId}
                              value={
                                typeof rawValue === 'string' ? rawValue : String(rawValue ?? '')
                              }
                              disabled={disabled}
                              aria-labelledby={labelId}
                              aria-describedby={describedBy}
                              options={(field.options ?? []).map((opt) => ({
                                value: opt.value,
                                label: resolveText(opt.labelKey),
                              }))}
                              onChange={(next) => onChange(field.key, next)}
                            />
                          )}

                          {field.type === 'secret' && (
                            <SecretInput
                              id={controlId}
                              value={secretInputs[field.key] ?? ''}
                              placeholder={
                                status?.configured
                                  ? labels.secretKeepPlaceholder(status.last4 ?? '')
                                  : placeholder
                              }
                              disabled={disabled}
                              showLabel={labels.showSecret}
                              hideLabel={labels.hideSecret}
                              clearLabel={labels.clearSecret}
                              aria-labelledby={labelId}
                              aria-describedby={describedBy}
                              onChange={(event) =>
                                onSecretChange?.(field.key, event.currentTarget.value)
                              }
                              onClear={() => onSecretChange?.(field.key, '')}
                            />
                          )}

                          {field.type === 'string_list' && (
                            <TagInput
                              values={Array.isArray(rawValue) ? rawValue.map(String) : []}
                              placeholder={placeholder}
                              disabled={disabled}
                              addLabel={labels.addItemLabel ?? labels.addListItem}
                              removeLabel={labels.removeListItem}
                              emptyLabel={labels.emptyList}
                              onChange={(next) => onChange(field.key, next)}
                            />
                          )}

                          {field.type === 'json' && (
                            <JsonSchemaInput
                              id={controlId}
                              value={rawValue}
                              disabled={disabled}
                              invalidText={invalidJsonDrafts?.get(field.key)}
                              invalidMessage={labels.invalidJson}
                              labelledBy={labelId}
                              describedBy={describedBy}
                              onChange={(next) => onChange(field.key, next)}
                              onInvalidChange={(next) => onInvalidJsonChange?.(field.key, next)}
                            />
                          )}
                        </div>
                      </div>
                    )
                  })
                })()}
              </div>
            )}
          </SettingsCard>
        )
      })}
    </div>
  )
}
