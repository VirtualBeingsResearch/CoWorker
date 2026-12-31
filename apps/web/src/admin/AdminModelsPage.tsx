import { ac } from './adminStyles'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { TriangleAlert, Check } from 'lucide-react'
import { useNavigationGuard } from './useAdminNavigation'
import { Tag, Button, EditableCombobox, Select, Switch } from '@coworker/ui/primitives'
import type { Json } from './settings/types'
import { useAdminI18n } from '../i18n/admin'
import { LineNumberTextarea } from './LineNumberTextarea'
import { SubjectContextBar, SubjectPill, useAdminSubject } from './SubjectBar'
import { useLoad, api, Loading, Panel, Field } from './primitives'
import { usePageChrome } from './pageChrome'
import { providerOptions, thinkingEffortOptions } from './providerSettings'
import { NoticeBanner } from '@coworker/ui/patterns'

/** The combined memory-model select stores its provider/model pair in one value. */
const MEMORY_MODEL_SEPARATOR = '\u0000'

function ModelCardHeader({ children }: { children: ReactNode }) {
  return <Tag tone={'accent'}>{children}</Tag>
}

function EffortInline({
  value,
  onChange,
  disabled,
}: {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const { t } = useAdminI18n()
  return (
    <span className={ac('hub-effort-inline')}>
      <span aria-hidden="true">{t('models.thinking_effort')}</span>
      <Select
        aria-label={t('models.choose_thinking_effort')}
        value={value}
        onChange={onChange}
        options={thinkingEffortOptions(t)}
        disabled={disabled}
      />
    </span>
  )
}

function MainModelSettings() {
  const { language, t } = useAdminI18n()
  const { data, error, loading, reload, setData } = useLoad(() => api<Json>('/api/admin/model'), [])
  const catalog = useLoad(() => api<Json>('/api/admin/model/catalog'), [])
  const [switchDraft, setSwitchDraft] = useState<{ provider: string; model_id: string } | null>(
    null,
  )
  const [switchError, setSwitchError] = useState('')
  const [actionMessage, setActionMessage] = useState('')
  const [switching, setSwitching] = useState(false)
  const [saving, setSaving] = useState(false)
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)
  const [draftEdits, setDraftEdits] = useState<Json | null>(null)
  const [fallbackEdits, setFallbackEdits] = useState<string | null>(null)
  const draft = draftEdits ?? data
  const fallbackText = fallbackEdits ?? (data?.fallbacks || []).join('\n')
  const switchTo = switchDraft ?? {
    provider: data?.active.provider || '',
    model_id: data?.active.model || '',
  }
  const resetDrafts = () => {
    setDraftEdits(null)
    setFallbackEdits(null)
    setSwitchDraft(null)
  }
  const selectedCatalog = (catalog.data?.providers || []).find(
    (item: Json) => item.name === switchTo.provider,
  )
  const switchModels: string[] = selectedCatalog?.models || []
  const refreshCatalog = async () => {
    setSwitchError('')
    setActionMessage('')
    setRefreshingCatalog(true)
    try {
      const next = await api<Json>('/api/admin/model/catalog/refresh', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      catalog.setData(next)
      const failedProviders = (next.providers || [])
        .filter((provider: Json) => provider.error)
        .map((provider: Json) => provider.name)
      if (failedProviders.length) {
        setSwitchError(
          t('models.model_catalog_refresh_completed_but_count', {
            count: failedProviders.length,
            providers: failedProviders.join(', '),
          }),
        )
      } else {
        setActionMessage(t('models.model_catalog_refreshed'))
      }
    } catch (catalogError) {
      setSwitchError(
        catalogError instanceof Error
          ? catalogError.message
          : t('models.failed_to_refresh_the_model_catalog'),
      )
    } finally {
      setRefreshingCatalog(false)
    }
  }
  const dirtyItems =
    data && draft
      ? [
          draft.thinking_effort !== data.thinking_effort,
          JSON.stringify(draft.summary) !== JSON.stringify(data.summary),
          JSON.stringify(draft.vision) !== JSON.stringify(data.vision),
          JSON.stringify(draft.mem0) !== JSON.stringify(data.mem0),
          JSON.stringify(draft.fallbacks) !== JSON.stringify(data.fallbacks),
        ].filter(Boolean).length
      : 0
  const modelsDirty = dirtyItems > 0
  useNavigationGuard('models', modelsDirty)
  const save = async () => {
    if (!draft) return
    setSwitchError('')
    setActionMessage('')
    setSaving(true)
    try {
      const next = await api<Json>('/api/admin/model', {
        method: 'PATCH',
        body: JSON.stringify({
          thinking_effort: draft.thinking_effort,
          summary: draft.summary,
          fallbacks: draft.fallbacks,
          vision: draft.vision,
          mem0: draft.mem0,
        }),
      })
      setData(next)
      resetDrafts()
      setActionMessage(t('models.model_orchestration_saved_and_hot_updated'))
    } catch (saveError) {
      setSwitchError(
        saveError instanceof Error
          ? saveError.message
          : t('models.failed_to_update_model_orchestration'),
      )
    } finally {
      setSaving(false)
    }
  }
  const switchModel = async () => {
    setSwitchError('')
    setActionMessage('')
    setSwitching(true)
    try {
      const next = await api<Json>('/api/admin/model/switch', {
        method: 'POST',
        body: JSON.stringify(switchTo),
      })
      setData(next)
      resetDrafts()
      setActionMessage(
        t(
          next.active_changed
            ? 'models.main_model_switched_to_provider_model'
            : 'models.main_model_unchanged_it_is_still_provider_model',
          { provider: next.active.provider, model: next.active.model },
        ),
      )
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : t('models.failed_to_switch_model'))
    } finally {
      setSwitching(false)
    }
  }
  const refreshRef = useRef(refreshCatalog)
  refreshRef.current = refreshCatalog
  const actions = useMemo(
    () => (
      <Button size="sm" disabled={refreshingCatalog} onClick={() => void refreshRef.current()}>
        {t(refreshingCatalog ? 'models.refreshing_catalog' : 'models.refresh_model_catalog')}
      </Button>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes the localized button label
    [language, refreshingCatalog],
  )
  usePageChrome({ actions }, [actions])
  if (loading || !draft) return <Loading error={error} />
  const set = (path: string, value: unknown) => {
    setActionMessage('')
    setDraftEdits((old) => {
      const next = structuredClone(old ?? draft)
      const [section, field] = path.split('.')
      if (field === undefined) next[section] = value
      else next[section][field] = value
      return next
    })
  }
  const modelOptionsFor = (provider: string): Array<{ value: string }> => {
    const providerCatalog = (catalog.data?.providers || []).find(
      (item: Json) => item.name === provider,
    )
    return (providerCatalog?.models || []).map((modelId: string) => ({ value: modelId }))
  }
  const summaryModelOptions = modelOptionsFor(draft.summary.provider || draft.active.provider)
  const visionModelOptions = modelOptionsFor(draft.vision.provider)
  const memoryModelValue =
    draft.mem0.provider || draft.mem0.model
      ? `${draft.mem0.provider}${MEMORY_MODEL_SEPARATOR}${draft.mem0.model || ''}`
      : ''
  const memoryModelOptions: Array<{ value: string; label: string }> = [
    {
      value: '',
      label: draft.active.provider
        ? t('models.follow_primary_provider_model', {
            provider: draft.active.provider,
            model: draft.active.model,
          })
        : t('common.follow_primary'),
    },
  ]
  const knownMemoryModels = new Set([''])
  for (const provider of draft.providers || []) {
    for (const modelId of modelOptionsFor(provider).map((option) => option.value)) {
      const value = `${provider}${MEMORY_MODEL_SEPARATOR}${modelId}`
      if (knownMemoryModels.has(value)) continue
      knownMemoryModels.add(value)
      memoryModelOptions.push({ value, label: `${provider} / ${modelId}` })
    }
  }
  if (memoryModelValue && !knownMemoryModels.has(memoryModelValue)) {
    memoryModelOptions.push({
      value: memoryModelValue,
      label: draft.mem0.provider
        ? draft.mem0.model
          ? `${draft.mem0.provider} / ${draft.mem0.model}`
          : draft.mem0.provider
        : t('models.model_follows_the_primary_provider', { model: draft.mem0.model }),
    })
  }
  const chooseMemoryModel = (value: string) => {
    setActionMessage('')
    setDraftEdits((old) => {
      const next = structuredClone(old ?? draft)
      const [provider, model] = value.split(MEMORY_MODEL_SEPARATOR)
      next.mem0.provider = provider || ''
      next.mem0.model = model || ''
      return next
    })
  }
  return (
    <div className={ac('hub-models')}>
      <Panel
        title="models.primary_model"
        note="models.changes_apply_immediately_and_abort_the_main"
        action={<ModelCardHeader>{t('common.applies_now')}</ModelCardHeader>}
      >
        <div className={ac('hub-model-active')}>
          <div>
            <span>{t('models.active_model')}</span>
            <strong>
              {draft.active.provider} / {draft.active.model}
            </strong>
          </div>
          <Tag shape="pill" tone={'success'} dot>
            {t('common.connected_2')}
          </Tag>
        </div>
        <div className={ac('hub-model-main')}>
          <Select
            aria-label={t('models.select_provider')}
            value={switchTo.provider}
            onChange={(provider) => {
              setActionMessage('')
              setSwitchError('')
              setSwitchDraft({ ...switchTo, provider })
            }}
            options={[
              { value: '', label: t('models.select_provider') },
              ...providerOptions(draft.providers),
            ]}
          />
          <EditableCombobox
            id="switch-model-input"
            value={switchTo.model_id}
            options={switchModels.map((modelId: string) => ({ value: modelId }))}
            onChange={(next) => {
              setActionMessage('')
              setSwitchError('')
              setSwitchDraft({ ...switchTo, model_id: next })
            }}
            placeholder={t('models.model_id_leave_empty_for_default')}
            emptyMessage={t('models.this_provider_has_no_cached_model_catalog_enter')}
            toggleLabel={t('models.show_model_catalog')}
          />
          <div className={ac('hub-model-effort-field')}>
            <span aria-hidden="true">{t('models.thinking_effort')}</span>
            <Select
              aria-label={t('common.primary_thinking_effort')}
              value={draft.thinking_effort || ''}
              onChange={(effort) => set('thinking_effort', effort)}
              options={thinkingEffortOptions(t)}
            />
          </div>
          <Button
            variant="primary"
            disabled={!switchTo.provider || switching}
            onClick={() => void switchModel()}
          >
            {switching ? t('models.switching') : t('common.switch_model')}
          </Button>
        </div>
        {(switchError || selectedCatalog?.error || catalog.error) && (
          <NoticeBanner tone="danger" role="alert">
            <TriangleAlert size={16} />
            <span>{switchError || selectedCatalog?.error || catalog.error}</span>
          </NoticeBanner>
        )}
        {actionMessage && (
          <NoticeBanner tone="success" role="status">
            <Check size={16} />
            <span>{actionMessage}</span>
          </NoticeBanner>
        )}
      </Panel>
      <div className={ac('hub-model-columns')}>
        <Panel
          title="models.summarization_compression"
          note="models.model_used_for_context_compression_and_memory"
        >
          <ModelPair
            provider={draft.summary.provider}
            onProvider={(provider) => set('summary.provider', provider)}
            providerOptionsList={[
              {
                value: '',
                label: t('models.follow_primary_provider', { provider: draft.active.provider }),
              },
              ...providerOptions(draft.providers),
            ]}
            providerHint={t('models.leave_empty_to_follow_the_main_lines_model')}
            modelControl={
              <EditableCombobox
                id="summary-model-input"
                value={draft.summary.model}
                options={summaryModelOptions}
                onChange={(next) => set('summary.model', next)}
                placeholder={draft.active.model}
                emptyMessage={t('models.this_provider_has_no_cached_model_catalog_enter')}
                toggleLabel={t('models.show_model_catalog')}
              />
            }
            modelHint={t('models.shows_the_full_model_id_pick_from_the_catalog')}
          />
          <div className={ac('hub-model-toggles')}>
            <Switch
              checked={draft.summary.thinking}
              onChange={(e) => set('summary.thinking', e.target.checked)}
            >
              {t('models.enable_thinking')}
            </Switch>
            <EffortInline
              value={draft.summary.thinking_effort || ''}
              onChange={(effort) => set('summary.thinking_effort', effort)}
            />
          </div>
        </Panel>
        <Panel title="models.vision" note="models.adds_image_analysis_and_understanding_to_a_text">
          <ModelPair
            provider={draft.vision.provider}
            onProvider={(provider) => set('vision.provider', provider)}
            providerOptionsList={[
              { value: '', label: t('models.off_empty') },
              ...providerOptions(draft.providers),
            ]}
            providerHint={t('models.leave_empty_to_disable_vision_analysis')}
            modelControl={
              <EditableCombobox
                id="vision-model-input"
                value={draft.vision.model}
                options={visionModelOptions}
                onChange={(next) => set('vision.model', next)}
                placeholder={t('common.choose_a_recommended_model_or_enter_a_model_id')}
                emptyMessage={t('models.this_provider_has_no_cached_model_catalog_enter')}
                toggleLabel={t('models.show_model_catalog')}
                disabled={!draft.vision.provider}
              />
            }
            modelHint={t('models.shows_the_full_model_id_pick_from_the_catalog')}
          />
          <div className={ac('hub-model-toggles')}>
            <Switch
              checked={draft.vision.thinking}
              disabled={!draft.vision.provider}
              onChange={(e) => set('vision.thinking', e.target.checked)}
            >
              {t('models.enable_thinking')}
            </Switch>
            <EffortInline
              value={draft.vision.thinking_effort || ''}
              onChange={(effort) => set('vision.thinking_effort', effort)}
              disabled={!draft.vision.provider}
            />
          </div>
        </Panel>
      </div>
      <div className={ac('hub-model-columns')}>
        <Panel
          title="models.memory_llm_mem0_extraction"
          note="models.controls_the_model_for_long_term_memory"
        >
          <div className={ac('hub-memory-field')}>
            <div className={ac('hub-memory-field-head')}>
              <span id="memory-model-label">{t('models.provider_model')}</span>
              <Switch
                checked={draft.mem0.thinking}
                onChange={(e) => set('mem0.thinking', e.target.checked)}
              >
                {t('models.enable_thinking')}
              </Switch>
            </div>
            <Select
              aria-labelledby="memory-model-label"
              value={memoryModelValue}
              onChange={chooseMemoryModel}
              options={memoryModelOptions}
            />
            <small>{t('models.leave_empty_to_follow_the_current_primary_model')}</small>
          </div>
        </Panel>
        <Panel
          className={ac('hub-model-fallback-panel')}
          title="models.fallback_chain"
          note="models.takes_over_top_to_bottom_when_the_primary_model"
        >
          <LineNumberTextarea
            className={ac('code-area')}
            wrapperClassName={ac('hub-model-fallbacks')}
            showSummary={false}
            aria-label={t('models.fallback_chain')}
            value={fallbackText}
            onChange={(e) => {
              const text = e.target.value
              setFallbackEdits(text)
              set(
                'fallbacks',
                text
                  .split('\n')
                  .map((x) => x.trim())
                  .filter(Boolean),
              )
            }}
          />
        </Panel>
      </div>
      <div className={ac('hub-save-bar')} data-dirty={modelsDirty || undefined}>
        <span className={ac('hub-save-status')}>
          <i aria-hidden="true" />
          {modelsDirty
            ? t('models.count_unsaved_orchestration_changes_hot', { count: dirtyItems })
            : t('models.model_orchestration_is_saved')}
        </span>
        <div className={ac('hub-save-actions')}>
          <Button
            disabled={saving || !modelsDirty}
            onClick={() => {
              setActionMessage('')
              resetDrafts()
              void reload()
            }}
          >
            {t('common.discard_changes')}
          </Button>
          <Button variant="primary" disabled={saving || !modelsDirty} onClick={() => void save()}>
            {t(saving ? 'common.saving' : 'models.save_hot_apply')}
          </Button>
        </div>
      </div>
    </div>
  )
}

function ModelPair({
  provider,
  onProvider,
  providerOptionsList,
  providerHint,
  modelControl,
  modelHint,
}: {
  provider: string
  onProvider: (value: string) => void
  providerOptionsList: Array<{ value: string; label: string }>
  providerHint: string
  modelControl: ReactNode
  modelHint: string
}) {
  return (
    <div className={ac('hub-model-fields')}>
      <Field label="Provider" hint={providerHint}>
        <Select value={provider} onChange={onProvider} options={providerOptionsList} />
      </Field>
      <Field label="common.model" hint={modelHint}>
        {modelControl}
      </Field>
    </div>
  )
}

export function Models({ hostName }: { hostName: string }) {
  const { t } = useAdminI18n()
  const subject = useAdminSubject(hostName)
  const status = subject.selectedSprite?.manifest.status || ''
  const guard = useMemo(
    () => (subject.subjectId ? <SubjectPill subject={subject} /> : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subject.subjectId, subject.subjectName, status],
  )
  const banner = useMemo(
    () => (subject.subjectId ? <SubjectContextBar subject={subject} /> : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subject.subjectId, subject.subjectName],
  )
  usePageChrome({ subject: guard, banner }, [guard, banner])
  return (
    <div className={ac('hub-models-page')}>
      {subject.unavailable && (
        <NoticeBanner tone="danger" role="alert">
          {t('web.hub.sprite_unavailable')}
        </NoticeBanner>
      )}
      {!subject.unavailable &&
        (subject.subjectId ? (
          <SpriteModelSettings
            key={subject.subjectId}
            spriteId={subject.subjectId}
            spriteName={subject.subjectName}
          />
        ) : (
          <MainModelSettings />
        ))}
    </div>
  )
}

type SpriteModelView = {
  subject?: string
  sprite?: { id?: string; name?: string; status?: string }
  active?: { provider?: string; model?: string }
  configured?: { provider?: string; model?: string; thinking_effort?: string | null }
  inherits_model?: boolean
  inherits_thinking_effort?: boolean
  thinking_effort?: string | null
  host_active?: { provider?: string; model?: string }
  host_thinking_effort?: string | null
  providers?: string[]
}

function SpriteModelSettings({ spriteId, spriteName }: { spriteId: string; spriteName: string }) {
  const { language, t } = useAdminI18n()
  const model = useLoad(
    () => api<SpriteModelView>(`/api/admin/model?sprite=${encodeURIComponent(spriteId)}`),
    [spriteId],
  )
  const catalog = useLoad(() => api<Json>('/api/admin/model/catalog'), [spriteId])
  const [providerDraft, setProvider] = useState<string | null>(null)
  const [modelIdDraft, setModelId] = useState<string | null>(null)
  const [effortDraft, setEffort] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const view = model.data
  const provider = providerDraft ?? view?.configured?.provider ?? ''
  const modelId = modelIdDraft ?? view?.configured?.model ?? ''
  const effort = effortDraft ?? view?.configured?.thinking_effort ?? ''
  const resetDrafts = () => {
    setProvider(null)
    setModelId(null)
    setEffort(null)
  }

  const hostProvider = view?.host_active?.provider || ''
  const hostModel = view?.host_active?.model || ''
  const providers = useMemo(() => {
    const names: string[] = [...(view?.providers || [])]
    for (const item of catalog.data?.providers || []) {
      names.push(String((item as Json).name || (item as Json).provider || ''))
    }
    return [...new Set(names.filter(Boolean))]
  }, [view?.providers, catalog.data])
  const providerNames = useMemo(
    () =>
      new Set(
        (catalog.data?.providers || [])
          .map((item: Json) => String(item.name || item.provider || ''))
          .filter(Boolean),
      ),
    [catalog.data],
  )
  const modelsFor = (name: string): string[] => {
    const catalogProvider = (catalog.data?.providers || []).find(
      (item: Json) => String(item.name || item.provider || '') === name,
    )
    const rawModels: unknown = catalogProvider ? catalogProvider.models : null
    const models: string[] = Array.isArray(rawModels) ? rawModels.map((model) => String(model)) : []
    return [...new Set(models.filter(Boolean))]
  }
  const effectiveProvider = provider || hostProvider
  const effectiveModels =
    providerNames.has(effectiveProvider) || providers.includes(effectiveProvider)
      ? modelsFor(effectiveProvider)
      : []
  const activeProvider = view?.active?.provider || hostProvider
  const activeModel = view?.active?.model || hostModel
  const inheritedModel = Boolean(view?.inherits_model)
  const currentSpriteName = view?.sprite?.name || spriteName
  const spriteStatus = view?.sprite?.status || ''

  const refreshCatalog = async () => {
    setError('')
    setMessage('')
    setRefreshing(true)
    try {
      const next = await api<Json>('/api/admin/model/catalog/refresh', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      catalog.setData(next)
      const failed = (next.providers || [])
        .filter((item: Json) => item.error)
        .map((item: Json) => item.name)
      if (failed.length) {
        setError(
          t('models.model_catalog_refresh_completed_but_count', {
            count: failed.length,
            providers: failed.join(', '),
          }),
        )
      } else {
        setMessage(t('models.model_catalog_refreshed'))
      }
    } catch (refreshError) {
      setError(
        refreshError instanceof Error
          ? refreshError.message
          : t('models.failed_to_refresh_the_model_catalog'),
      )
    } finally {
      setRefreshing(false)
    }
  }
  const refreshRef = useRef(refreshCatalog)
  refreshRef.current = refreshCatalog
  const actions = useMemo(
    () => (
      <Button size="sm" disabled={refreshing} onClick={() => void refreshRef.current()}>
        {t(refreshing ? 'models.refreshing_catalog' : 'models.refresh_model_catalog')}
      </Button>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes the localized button label
    [language, refreshing],
  )
  usePageChrome({ actions }, [actions])

  const switchSpriteModel = async () => {
    setError('')
    setMessage('')
    setSwitching(true)
    try {
      const next = await api<SpriteModelView & { active_changed?: boolean }>(
        `/api/admin/model/switch?sprite=${encodeURIComponent(spriteId)}`,
        { method: 'POST', body: JSON.stringify({ provider, model_id: modelId }) },
      )
      model.setData(next)
      resetDrafts()
      setMessage(
        provider
          ? t('models.switched_sprite_name_to_provider_model', {
              name: currentSpriteName,
              provider: next.active?.provider || provider,
              model: next.active?.model || modelId,
            })
          : t('models.name_now_follows_the_main_lines_model_provider', {
              name: currentSpriteName,
              provider: next.active?.provider || activeProvider,
              model: next.active?.model || activeModel,
            }),
      )
    } catch (switchError) {
      setError(
        switchError instanceof Error
          ? switchError.message
          : t('models.failed_to_switch_the_sprites_model'),
      )
    } finally {
      setSwitching(false)
    }
  }

  const saveThinkingEffort = async () => {
    setError('')
    setMessage('')
    setSaving(true)
    try {
      const next = await api<SpriteModelView>(
        `/api/admin/model?sprite=${encodeURIComponent(spriteId)}`,
        { method: 'PATCH', body: JSON.stringify({ thinking_effort: effort || null }) },
      )
      model.setData(next)
      resetDrafts()
      setMessage(
        effort
          ? t('models.saved_the_thinking_effort_for_sprite_name', { name: currentSpriteName })
          : t('models.name_now_follows_the_main_lines_thinking_effort', {
              name: currentSpriteName,
            }),
      )
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : t('models.failed_to_save_the_sprites_thinking_effort'),
      )
    } finally {
      setSaving(false)
    }
  }

  if (model.loading || !view) return <Loading error={model.error} />

  const hostEffort = view.host_thinking_effort || ''
  return (
    <div className={ac('hub-models')}>
      <Panel
        title="models.sprite_model"
        note="models.overrides_only_this_sprites_primary_model_and"
        action={<ModelCardHeader>{t('models.this_sprite_only')}</ModelCardHeader>}
      >
        <div className={ac('hub-model-active')}>
          <div>
            <span>{t('models.active_model')}</span>
            <strong>
              {activeProvider} / {activeModel}
            </strong>
            <small>
              {inheritedModel
                ? t('models.inherited_from_the_main_line')
                : t('models.explicit_sprite_override_provider_model', {
                    provider: view.configured?.provider || '—',
                    model: view.configured?.model || '—',
                  })}
            </small>
          </div>
          <Tag shape="pill" tone={'success'} dot>
            {t('common.connected_2')}
          </Tag>
        </div>
        {spriteStatus === 'archived' && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={15} />
            <span>{t('models.this_sprite_is_archived_model_changes_are_saved')}</span>
          </NoticeBanner>
        )}
        <div className={ac('hub-model-main hub-model-main-sprite')}>
          <Select
            aria-label={t('models.select_provider')}
            value={provider}
            onChange={(next) => {
              setMessage('')
              setError('')
              setProvider(next)
              setModelId('')
            }}
            options={[
              { value: '', label: t('models.follow_primary_provider', { provider: hostProvider }) },
              ...providers.map((name) => ({ value: name, label: name })),
            ]}
          />
          <EditableCombobox
            id="sprite-switch-model-input"
            value={modelId}
            options={effectiveModels.map((name) => ({ value: name }))}
            onChange={(next) => {
              setMessage('')
              setError('')
              setModelId(next)
            }}
            placeholder={
              provider
                ? t('models.model_id_leave_empty_for_default')
                : t('models.leave_empty_to_follow_the_main_lines_model')
            }
            emptyMessage={t('models.this_provider_has_no_cached_model_catalog_enter')}
            toggleLabel={t('models.show_model_catalog')}
          />
          <Button variant="primary" disabled={switching} onClick={() => void switchSpriteModel()}>
            {switching ? t('models.switching') : t('common.switch_model')}
          </Button>
        </div>
        <div className={ac('hub-model-toggles')}>
          <label className={ac('hub-model-effort')}>
            <span>{t('models.sprite_thinking_effort')}</span>
            <Select
              aria-label={t('models.choose_thinking_effort')}
              value={effort}
              onChange={(next) => {
                setMessage('')
                setError('')
                setEffort(next)
              }}
              options={[
                {
                  value: '',
                  label: hostEffort
                    ? t('models.follow_the_main_line_effort', { effort: hostEffort })
                    : t('common.follow_primary'),
                },
                ...thinkingEffortOptions(t).filter((option) => option.value),
              ]}
            />
          </label>
          <Button variant="primary" disabled={saving} onClick={() => void saveThinkingEffort()}>
            {saving ? t('common.saving') : t('models.save_thinking_effort')}
          </Button>
        </div>
        <p className={ac('hub-field-hint')}>
          {t('models.leave_empty_to_follow_the_main_line_choosing')}
        </p>
        {(error || catalog.error) && (
          <NoticeBanner tone="danger" role="alert">
            <TriangleAlert size={16} />
            <span>{error || catalog.error}</span>
          </NoticeBanner>
        )}
        {message && (
          <NoticeBanner tone="success" role="status">
            <Check size={16} />
            <span>{message}</span>
          </NoticeBanner>
        )}
      </Panel>
      <Panel
        title="models.inherited_from_the_main_line"
        note="models.a_sprite_overrides_only_its_primary_model_all"
      >
        <div className={ac('sprite-model-inherited-note')}>
          <p>{t('models.summaries_and_compression_vision_the_memory_llm')}</p>
          <a className={ac('ghost mini')} href="/admin/models">
            {t('models.back_to_main_line_model_settings')}
          </a>
        </div>
      </Panel>
    </div>
  )
}
