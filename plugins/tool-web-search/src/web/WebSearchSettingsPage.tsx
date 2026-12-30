import type { PluginHostContext } from '@coworker/plugin-sdk'
import {
  WEB_API_SERVICE,
  WEB_CONFIG_SERVICE,
  WEB_ROUTER_SERVICE,
  usePluginI18n,
  useWebConfig,
  type WebConfigPatchPayload,
} from '@coworker/web-contracts'
import {
  Drawer,
  NoticeBanner,
  SettingsOverrideStrip,
  SettingsPage,
  StickyActionBar,
} from '@coworker/ui/patterns'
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
import { Globe, ListOrdered, PlugZap, Save, SlidersHorizontal, TriangleAlert } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { SearchBackendOrderEditor } from './SearchBackendOrderEditor.js'
import {
  ALL_WEB_SEARCH_KEYS,
  SEARCH_BACKENDS,
  SEARCH_BACKEND_BY_ID,
  SEARCH_FIELD_META,
  TOOL_WEB_SEARCH_PLUGIN_ID,
  WEB_SEARCH_SECRET_FIELDS,
  normalizeSecretStatusMap,
  providerConfigured,
  searchBackendOrder,
  type SearchBackendMeta,
  type SecretStatusEntry,
} from './searchConfig.js'
import styles from './webSearch.module.css'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readWebSearchSection(config: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const section = config.web_search
  return isRecord(section) ? section : {}
}

function pickDraft(section: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  for (const key of ALL_WEB_SEARCH_KEYS) {
    if (WEB_SEARCH_SECRET_FIELDS.has(key)) continue
    if (Object.prototype.hasOwnProperty.call(section, key)) {
      next[key] = structuredClone(section[key])
    }
  }
  return next
}

function changedFields(
  serverSection: Readonly<Record<string, unknown>>,
  draft: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const diff: Record<string, unknown> = {}
  for (const key of ALL_WEB_SEARCH_KEYS) {
    if (WEB_SEARCH_SECRET_FIELDS.has(key)) continue
    if (!Object.prototype.hasOwnProperty.call(draft, key)) continue
    if (JSON.stringify(serverSection[key]) !== JSON.stringify(draft[key])) {
      diff[key] = draft[key]
    }
  }
  return diff
}

function formatPatchMessage(
  result: unknown,
  t: (key: string, values?: Readonly<Record<string, string | number>>) => string,
): string {
  const rec = isRecord(result) ? result : {}
  const hot = Array.isArray(rec.applied_now) ? rec.applied_now.length : 0
  const restart = Array.isArray(rec.requires_restart) ? rec.requires_restart.length : 0
  if (hot && restart) return t('notice.saved_mixed', { hot, restart })
  if (hot) return t('notice.saved_hot', { count: hot })
  if (restart) return t('notice.saved_restart', { count: restart })
  return t('notice.no_changes')
}

function WebSearchField({
  fieldKey,
  value,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
  t,
}: {
  readonly fieldKey: string
  readonly value: unknown
  readonly change: (key: string, next: unknown) => void
  readonly secretInputs: Readonly<Record<string, string>>
  readonly setSecretInputs: (next: Record<string, string>) => void
  readonly secretStatus: Readonly<Record<string, SecretStatusEntry>>
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string
}) {
  const meta = SEARCH_FIELD_META[fieldKey]
  const path = `web_search.${fieldKey}`
  const label = meta ? t(meta.labelKey) : fieldKey
  const hint = meta?.hintKey ? t(meta.hintKey) : undefined
  const status = secretStatus[path]

  if (meta?.kind === 'secret' || status !== undefined) {
    const placeholder = status?.configured
      ? t('secret.placeholder_configured', { last4: status.last4 ?? '' })
      : t('secret.placeholder_empty')
    const secretHint = status?.configured
      ? t('secret.hint_configured', { last4: status.last4 ?? '' })
      : (hint ?? t('secret.hint_empty'))
    return (
      <Field className={styles.fieldFull} label={label} hint={secretHint}>
        {(control) => (
          <SecretInput
            {...control}
            autoComplete="off"
            spellCheck={false}
            value={secretInputs[path] ?? ''}
            onChange={(event) => setSecretInputs({ ...secretInputs, [path]: event.target.value })}
            placeholder={placeholder}
            showLabel={t('secret.show')}
            hideLabel={t('secret.hide')}
            clearLabel={t('secret.clear')}
            onClear={() => setSecretInputs({ ...secretInputs, [path]: '' })}
          />
        )}
      </Field>
    )
  }

  if (meta?.kind === 'select') {
    const choices = meta.choices ?? []
    const current = String(value ?? '')
    return (
      <Field className={styles.choiceField} label={label} hint={hint}>
        {(control) => (
          <Select
            {...control}
            value={current}
            onChange={(next) => change(fieldKey, next)}
            options={[
              ...(!choices.some((choice) => choice.value === current)
                ? [{ value: current, label: current }]
                : []),
              ...choices.map((choice) => ({
                value: choice.value,
                label: choice.labelKey ? t(choice.labelKey) : (choice.literalLabel ?? choice.value),
              })),
            ]}
          />
        )}
      </Field>
    )
  }

  if (meta?.kind === 'boolean' || typeof value === 'boolean') {
    return (
      <Field className={styles.toggleField} label={label} hint={hint}>
        <Switch
          checked={Boolean(value)}
          aria-label={label}
          onChange={(event) => change(fieldKey, event.target.checked)}
        >
          {null}
        </Switch>
      </Field>
    )
  }

  if (meta?.kind === 'number' || typeof value === 'number') {
    return (
      <Field className={styles.fieldFull} label={label} hint={hint}>
        {(control) => (
          <Input
            {...control}
            type="number"
            value={value === undefined || value === '' ? '' : Number(value)}
            min={meta?.min}
            max={meta?.max}
            step={meta?.step ?? 'any'}
            onChange={(event) =>
              change(fieldKey, event.target.value === '' ? '' : Number(event.target.value))
            }
          />
        )}
      </Field>
    )
  }

  return (
    <Field className={styles.fieldFull} label={label} hint={hint}>
      {(control) => (
        <Input
          {...control}
          type={meta?.kind === 'url' ? 'url' : 'text'}
          spellCheck={false}
          value={String(value ?? '')}
          onChange={(event) => change(fieldKey, event.target.value)}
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
  t,
  onConfigure,
  onToggleEnabled,
}: {
  readonly provider: SearchBackendMeta
  readonly active: boolean
  readonly disabled: boolean
  readonly configured: boolean
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string
  readonly onConfigure: () => void
  readonly onToggleEnabled: (enabled: boolean) => void
}) {
  const stateTone = disabled ? 'muted' : provider.keyless || configured ? 'success' : 'warning'
  const stateLabel = disabled
    ? t('state.disabled')
    : provider.keyless
      ? t('state.keyless')
      : configured
        ? t('state.configured')
        : t('state.unconfigured')
  const cardClass = [
    styles.providerCard,
    active ? styles.providerActive : '',
    disabled ? styles.providerDisabled : '',
  ]
    .filter(Boolean)
    .join(' ')
  const label = t(provider.labelKey)
  const summary = t(provider.summaryKey)

  return (
    <article className={cardClass} data-cw-search-provider={provider.id}>
      <header className={styles.providerHead}>
        <button type="button" className={styles.providerToggle} onClick={onConfigure}>
          <span
            className={`${styles.providerMark}${disabled ? ` ${styles.providerMarkDisabled}` : ''}`}
            aria-hidden="true"
          >
            <Globe size={16} />
          </span>
          <span className={styles.providerTitle}>
            <b className={styles.providerName}>{label}</b>
            <small className={styles.providerSummary} title={summary}>
              {summary}
            </small>
          </span>
          {active && (
            <Tag
              shape="pill"
              tone="success"
              dot
              className={`${styles.providerBadge} ${styles.providerActiveBadge}`}
            >
              {t('state.active')}
            </Tag>
          )}
          <Tag shape="pill" tone={stateTone} className={styles.providerBadge}>
            {stateLabel}
          </Tag>
        </button>
        <Switch
          checked={!disabled}
          aria-label={t('action.enable', { name: label })}
          onChange={(event) => onToggleEnabled(event.target.checked)}
        >
          {null}
        </Switch>
        <Button size="sm" variant="outline" onClick={onConfigure}>
          {t('action.configure')}
        </Button>
      </header>
    </article>
  )
}

export function WebSearchSettingsPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, TOOL_WEB_SEARCH_PLUGIN_ID)
  const configSnapshot = useWebConfig(ctx)
  const webConfig = useMemo(() => ctx.services.require(WEB_CONFIG_SERVICE), [ctx])
  const webApi = useMemo(() => ctx.services.require(WEB_API_SERVICE), [ctx])
  const router = useMemo(() => ctx.services.require(WEB_ROUTER_SERVICE), [ctx])
  const notify = useToast()

  const serverSection = useMemo(
    () => readWebSearchSection(configSnapshot.config),
    [configSnapshot.config],
  )
  const serverSectionJson = useMemo(() => JSON.stringify(serverSection), [serverSection])
  const secretStatus = useMemo(
    () => normalizeSecretStatusMap(configSnapshot.secretStatus),
    [configSnapshot.secretStatus],
  )

  const [draft, setDraft] = useState<Record<string, unknown>>(() => pickDraft(serverSection))
  const [syncedJson, setSyncedJson] = useState<string>(serverSectionJson)
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({})
  const [clearOverridePaths, setClearOverridePaths] = useState<Set<string>>(() => new Set())
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState<{
    enabled: boolean
    fields: Record<string, unknown>
    secrets: Record<string, string>
  } | null>(null)
  const [orderOpen, setOrderOpen] = useState(false)
  const [hashTick, setHashTick] = useState(0)

  const fieldDiff = useMemo(() => changedFields(serverSection, draft), [serverSection, draft])
  const hasSecretEdits = Object.values(secretInputs).some((val) => val.length > 0)
  const isDirty = Object.keys(fieldDiff).length > 0 || hasSecretEdits || clearOverridePaths.size > 0
  const isDirtyRef = useRef(isDirty)
  useEffect(() => {
    isDirtyRef.current = isDirty
  }, [isDirty])

  // Ensure config mirror is populated on first mount.
  useEffect(() => {
    if (!configSnapshot.loaded) {
      void webConfig.refresh()
    }
  }, [configSnapshot.loaded, webConfig])

  // Keep clean drafts synchronized when external config changes arrive.
  useEffect(() => {
    if (serverSectionJson === syncedJson) return
    if (isDirtyRef.current) return
    setDraft(pickDraft(serverSection))
    setSyncedJson(serverSectionJson)
  }, [serverSection, serverSectionJson, syncedJson])

  // Route & tab-close dirty guards automatically scoped to this plugin.
  useEffect(() => {
    const dispose = router.registerDirtyGuard('web_search', () => isDirtyRef.current)
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current) return
      event.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      void dispose()
    }
  }, [router])

  // Support deep links from sidebar search & Command Palette (#setting-<field>).
  useEffect(() => {
    const onHash = () => setHashTick((n) => n + 1)
    window.addEventListener('hashchange', onHash)
    window.addEventListener('popstate', onHash)
    return () => {
      window.removeEventListener('hashchange', onHash)
      window.removeEventListener('popstate', onHash)
    }
  }, [])

  useEffect(() => {
    const hash = window.location.hash
    if (!hash.startsWith('#setting-')) return
    const targetId = hash.slice(1)
    let timer: number | undefined
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(targetId)
      const highlightClass = styles.highlightRow
      if (!target) return
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      if (highlightClass) {
        target.classList.add(highlightClass)
        timer = window.setTimeout(() => target.classList.remove(highlightClass), 2200)
      }
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [hashTick, configSnapshot.loaded])

  const change = (key: string, nextValue: unknown) => {
    setDraft((current) => ({ ...current, [key]: nextValue }))
    setNotice(null)
  }

  const order = useMemo(() => searchBackendOrder(draft.provider_order), [draft.provider_order])
  const disabledSet = useMemo(
    () =>
      new Set(Array.isArray(draft.disabled_providers) ? draft.disabled_providers.map(String) : []),
    [draft.disabled_providers],
  )
  const configuredSet = useMemo(
    () =>
      new Set(
        SEARCH_BACKENDS.filter((provider) =>
          providerConfigured(provider.id, draft, secretInputs, secretStatus),
        ).map((provider) => provider.id),
      ),
    [draft, secretInputs, secretStatus],
  )

  const strategy = String(draft.strategy ?? 'auto')
  const pinnedProvider = String(draft.provider ?? 'ddgs')
  const enabledCount = SEARCH_BACKENDS.filter((provider) => !disabledSet.has(provider.id)).length
  const configuredCount = configuredSet.size
  const available = order.filter((id) => !disabledSet.has(id) && configuredSet.has(id))
  const activeProvider =
    strategy === 'fixed' && available.includes(pinnedProvider) ? pinnedProvider : available[0] || ''
  const activeBackend = SEARCH_BACKEND_BY_ID.get(activeProvider)
  const pinnedEnabled = !disabledSet.has(pinnedProvider)
  const pinnedConfigured = configuredSet.has(pinnedProvider)
  const editingProvider = editingId ? (SEARCH_BACKEND_BY_ID.get(editingId) ?? null) : null

  const groupOverrides = useMemo(
    () =>
      (configSnapshot.overriddenFields ?? []).filter((dotPath) =>
        dotPath.startsWith('web_search.'),
      ),
    [configSnapshot.overriddenFields],
  )

  const overrideItems = useMemo(
    () =>
      groupOverrides.map((dotPath) => {
        const key = dotPath.slice('web_search.'.length)
        const meta = SEARCH_FIELD_META[key]
        return {
          path: dotPath,
          label: meta ? t(meta.labelKey) : key,
          pending: clearOverridePaths.has(dotPath),
        }
      }),
    [groupOverrides, clearOverridePaths, t],
  )

  const toggleOverride = (dotPath: string) => {
    setClearOverridePaths((current) => {
      const next = new Set(current)
      if (next.has(dotPath)) next.delete(dotPath)
      else next.add(dotPath)
      return next
    })
    setNotice(null)
  }

  const toggleProvider = (id: string, enabled: boolean) => {
    change(
      'disabled_providers',
      order.filter((item) => (item === id ? !enabled : disabledSet.has(item))),
    )
  }

  const openEditor = (provider: SearchBackendMeta) => {
    const fields: Record<string, unknown> = {}
    const secrets: Record<string, string> = {}
    for (const fieldKey of provider.fields) {
      const path = `web_search.${fieldKey}`
      if (WEB_SEARCH_SECRET_FIELDS.has(fieldKey) || secretStatus[path] !== undefined) {
        secrets[path] = secretInputs[path] ?? ''
      } else {
        fields[fieldKey] = draft[fieldKey]
      }
    }
    setEditingDraft({ enabled: !disabledSet.has(provider.id), fields, secrets })
    setEditingId(provider.id)
  }

  const closeEditor = () => {
    setEditingId(null)
    setEditingDraft(null)
  }

  const applyEditor = () => {
    if (!editingProvider || !editingDraft) return
    if (editingDraft.enabled !== !disabledSet.has(editingProvider.id)) {
      toggleProvider(editingProvider.id, editingDraft.enabled)
    }
    for (const [fieldKey, nextValue] of Object.entries(editingDraft.fields)) {
      if (!Object.is(draft[fieldKey], nextValue)) change(fieldKey, nextValue)
    }
    const secretPaths = Object.keys(editingDraft.secrets)
    if (secretPaths.length > 0) {
      const nextSecrets = { ...secretInputs }
      let secretChanged = false
      for (const path of secretPaths) {
        const nextSecret = editingDraft.secrets[path] ?? ''
        if ((secretInputs[path] ?? '') !== nextSecret) {
          secretChanged = true
          if (nextSecret) nextSecrets[path] = nextSecret
          else delete nextSecrets[path]
        }
      }
      if (secretChanged) {
        setSecretInputs(nextSecrets)
        setNotice(null)
      }
    }
    notify({ message: t('notice.draft_applied') })
    closeEditor()
  }

  const handleDiscard = () => {
    setDraft(pickDraft(serverSection))
    setSecretInputs({})
    setClearOverridePaths(new Set())
    setNotice(null)
  }

  const handleSave = async () => {
    if (saving || !isDirty) return
    const rawTimeout = draft.timeout_seconds
    if (rawTimeout !== undefined && rawTimeout !== '') {
      const numeric = Number(rawTimeout)
      if (!Number.isFinite(numeric) || numeric < 1 || numeric > 120) {
        setNotice({ kind: 'error', text: t('notice.invalid_timeout') })
        return
      }
    }

    const secrets: Record<string, string | null> = {}
    for (const [dotPath, value] of Object.entries(secretInputs)) {
      if (value) secrets[dotPath] = value
    }

    const payload: WebConfigPatchPayload = {
      changes: Object.keys(fieldDiff).length > 0 ? { web_search: fieldDiff } : {},
      ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      ...(clearOverridePaths.size > 0 ? { clear_overrides: [...clearOverridePaths] } : {}),
    }

    setSaving(true)
    setNotice(null)
    try {
      const result = webConfig.patch
        ? await webConfig.patch(payload)
        : await (async () => {
            const res = await webApi.request('/api/admin/config', {
              method: 'PATCH',
              body: JSON.stringify(payload),
            })
            await webConfig.refresh()
            return res
          })()
      const freshSection = readWebSearchSection(webConfig.getSnapshot().config)
      setDraft(pickDraft(freshSection))
      setSyncedJson(JSON.stringify(freshSection))
      setSecretInputs({})
      setClearOverridePaths(new Set())
      setNotice({ kind: 'success', text: formatPatchMessage(result, t) })
    } catch (error) {
      // Retain draft, secrets, and pending clears so the operator can fix and retry.
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('notice.save_failed'),
      })
    } finally {
      setSaving(false)
    }
  }

  const strategyChoices = SEARCH_FIELD_META.strategy?.choices ?? []
  const timeoutMeta = SEARCH_FIELD_META.timeout_seconds

  return (
    <SettingsPage data-cw-plugin-panel={TOOL_WEB_SEARCH_PLUGIN_ID}>
      {configSnapshot.pendingRestart && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          {t('warning.pending_restart')}
        </NoticeBanner>
      )}
      {overrideItems.length > 0 && (
        <SettingsOverrideStrip
          items={overrideItems}
          title={t('override.title', { count: overrideItems.length })}
          restoreAllLabel={t('override.restore_all')}
          undoAllLabel={t('override.undo_all')}
          restoreItemLabel={(label) => t('override.restore_item', { label })}
          pendingItemLabel={(label) => t('override.pending_item', { label })}
          onToggle={toggleOverride}
          onToggleAll={() => {
            const allPending = overrideItems.every((item) => item.pending)
            setClearOverridePaths((current) => {
              const next = new Set(current)
              for (const item of overrideItems) {
                if (allPending) next.delete(item.path)
                else next.add(item.path)
              }
              return next
            })
            setNotice(null)
          }}
        />
      )}

      <div className={styles.root}>
        <section className={styles.hero}>
          <div className={styles.heroMark} aria-hidden="true">
            <Globe size={25} />
          </div>
          <div>
            <span className={styles.heroEyebrow}>{t('hero.eyebrow')}</span>
            <h3 className={styles.heroTitle}>{t('hero.title')}</h3>
            <p className={styles.heroDescription}>{t('hero.description')}</p>
          </div>
          <div className={styles.heroFacts}>
            <span className={styles.heroFact}>
              <b
                className={`${styles.heroFactValue}${activeBackend ? '' : ` ${styles.heroFactEmpty}`}`}
              >
                {activeBackend ? t(activeBackend.labelKey) : t('fact.no_backend')}
              </b>
              {t('fact.active')}
            </span>
            <span className={styles.heroFact}>
              <b className={styles.heroFactValue}>{configuredCount}</b>
              {t('fact.configured')}
            </span>
            <span className={styles.heroFact}>
              <b className={styles.heroFactValue}>
                {enabledCount}/{SEARCH_BACKENDS.length}
              </b>
              {t('fact.enabled')}
            </span>
          </div>
        </section>

        <section className={styles.section}>
          <header className={styles.sectionHeader}>
            <div className={styles.sectionTitle}>
              <SlidersHorizontal size={18} className={styles.sectionIcon} />
              <div>
                <b className={styles.sectionHeading}>{t('section.policy.title')}</b>
                <small className={styles.sectionSub}>{t('section.policy.description')}</small>
              </div>
            </div>
          </header>
          <div className={styles.policyGrid}>
            <div id="setting-strategy">
              <Field label={t('field.strategy.label')} hint={t('field.strategy.hint')}>
                {(control) => (
                  <Select
                    {...control}
                    value={strategy}
                    onChange={(next) => change('strategy', next)}
                    options={[
                      ...(!strategyChoices.some((choice) => choice.value === strategy)
                        ? [{ value: strategy, label: strategy }]
                        : []),
                      ...strategyChoices.map((choice) => ({
                        value: choice.value,
                        label: choice.labelKey ? t(choice.labelKey) : choice.value,
                      })),
                    ]}
                  />
                )}
              </Field>
            </div>
            <div id="setting-provider">
              <Field label={t('field.provider.label')} hint={t('field.provider.hint')}>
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
                        const backend = SEARCH_BACKEND_BY_ID.get(id)
                        if (!backend) return []
                        const suffix = !disabledSet.has(id)
                          ? configuredSet.has(id)
                            ? ''
                            : ` · ${t('state.unconfigured')}`
                          : ` · ${t('state.disabled')}`
                        return [{ value: id, label: `${t(backend.labelKey)}${suffix}` }]
                      }),
                    ]}
                  />
                )}
              </Field>
            </div>
            <div id="setting-timeout_seconds">
              <Field
                label={t('field.timeout_seconds.label')}
                hint={t('field.timeout_seconds.hint')}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={timeoutMeta?.min}
                    max={timeoutMeta?.max}
                    step={timeoutMeta?.step ?? 'any'}
                    value={
                      draft.timeout_seconds === undefined || draft.timeout_seconds === ''
                        ? 30
                        : Number(draft.timeout_seconds)
                    }
                    onChange={(event) =>
                      change(
                        'timeout_seconds',
                        event.target.value === '' ? '' : Number(event.target.value),
                      )
                    }
                  />
                )}
              </Field>
            </div>
          </div>
          {strategy === 'fixed' && (!pinnedEnabled || !pinnedConfigured) && (
            <NoticeBanner tone="warning" role="status" className={styles.warningBanner}>
              <TriangleAlert size={16} />
              <span>{t('warning.pinned_unavailable')}</span>
            </NoticeBanner>
          )}
        </section>

        <section className={styles.section}>
          <header className={styles.sectionHeader}>
            <div className={styles.sectionTitle}>
              <ListOrdered size={18} className={styles.sectionIcon} />
              <div>
                <b className={styles.sectionHeading}>{t('section.order.title')}</b>
                <small className={styles.sectionSub}>{t('section.order.description')}</small>
              </div>
            </div>
            <div className={styles.sectionActions}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-expanded={orderOpen}
                onClick={() => setOrderOpen((current) => !current)}
              >
                {t(orderOpen ? 'section.order.collapse' : 'section.order.expand')}
              </Button>
            </div>
          </header>
          {orderOpen ? (
            <SearchBackendOrderEditor value={draft} onChange={change} t={t} heading={false} />
          ) : (
            <div
              className={styles.orderSummary}
              role="list"
              aria-label={t('section.order.list_label')}
            >
              {order.map((id, index) => {
                const backend = SEARCH_BACKEND_BY_ID.get(id)
                if (!backend) return null
                const chipClass = [
                  styles.orderChip,
                  disabledSet.has(id) ? styles.orderChipDisabled : '',
                  id === activeProvider ? styles.orderChipActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')
                return (
                  <span className={chipClass} role="listitem" key={id}>
                    <i className={styles.orderIndex}>{index + 1}</i>
                    {t(backend.labelKey)}
                  </span>
                )
              })}
            </div>
          )}
        </section>

        <section className={styles.section}>
          <header className={styles.sectionHeader}>
            <div className={styles.sectionTitle}>
              <PlugZap size={18} className={styles.sectionIcon} />
              <div>
                <b className={styles.sectionHeading}>{t('section.credentials.title')}</b>
                <small className={styles.sectionSub}>{t('section.credentials.description')}</small>
              </div>
            </div>
          </header>
          <div className={styles.providerList}>
            {SEARCH_BACKENDS.map((provider) => (
              <ProviderCard
                key={provider.id}
                provider={provider}
                active={provider.id === activeProvider}
                disabled={disabledSet.has(provider.id)}
                configured={configuredSet.has(provider.id)}
                t={t}
                onConfigure={() => openEditor(provider)}
                onToggleEnabled={(enabled) => toggleProvider(provider.id, enabled)}
              />
            ))}
          </div>
        </section>

        {configSnapshot.overridePath && (
          <p className={styles.pageMeta}>
            {t('notice.config_meta', { env: '.env', override: configSnapshot.overridePath })}
          </p>
        )}

        {notice && (
          <NoticeBanner
            tone={notice.kind === 'error' ? 'danger' : 'success'}
            role={notice.kind === 'error' ? 'alert' : 'status'}
          >
            {notice.text}
          </NoticeBanner>
        )}
      </div>

      <StickyActionBar
        className={`${styles.saveBar} settings-save-bar`}
        sticky
        status={
          <span className={`${styles.saveState}${isDirty ? ` ${styles.saveStateDirty}` : ''}`}>
            {t(isDirty ? 'notice.dirty' : 'notice.synced')}
          </span>
        }
        save={{
          disabled: saving || !isDirty,
          onClick: () => void handleSave(),
          children: (
            <>
              <Save size={15} />
              {t(saving ? 'action.saving' : 'action.save_apply')}
            </>
          ),
        }}
        cancel={{
          disabled: saving || !isDirty,
          onClick: handleDiscard,
          children: t('action.cancel'),
        }}
      />

      {editingProvider && editingDraft && (
        <Drawer
          size="md"
          eyebrow={t('hero.eyebrow')}
          title={t(editingProvider.labelKey)}
          description={t(editingProvider.summaryKey)}
          closeLabel={t('action.close')}
          footer={
            <>
              <Button variant="ghost" onClick={closeEditor}>
                {t('action.drawer_cancel')}
              </Button>
              <Button variant="primary" onClick={applyEditor}>
                {t('action.apply_draft')}
              </Button>
            </>
          }
          onDismiss={closeEditor}
        >
          <div className={styles.drawerForm}>
            <Switch
              checked={editingDraft.enabled}
              onChange={(event) => {
                const enabled = event.target.checked
                setEditingDraft((current) => (current ? { ...current, enabled } : current))
              }}
            >
              {t('action.enable', { name: t(editingProvider.labelKey) })}
            </Switch>
            {!editingDraft.enabled && (
              <NoticeBanner tone="warning" role="status">
                {t('warning.provider_disabled')}
              </NoticeBanner>
            )}
            <div className={styles.providerFields}>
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
                  t={t}
                />
              ))}
            </div>
          </div>
        </Drawer>
      )}
    </SettingsPage>
  )
}

export default WebSearchSettingsPage
