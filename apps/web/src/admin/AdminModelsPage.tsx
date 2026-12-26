import { useMemo, useRef, useState, type ReactNode } from 'react'
import { TriangleAlert, Check } from 'lucide-react'
import { useNavigationGuard } from './useAdminNavigation'
import { Tag, Button, EditableCombobox, Select, Switch } from '@coworker/ui/primitives'
import type { Json } from './settings/types'
import { t, useAdminI18n } from '../i18n/admin'
import { LineNumberTextarea } from './LineNumberTextarea'
import { SubjectContextBar, SubjectPill, useAdminSubject } from './SubjectBar'
import { useLoad, api, Loading, Panel, Field } from './primitives'
import { usePageChrome } from './pageChrome'
import { providerOptions, thinkingEffortOptions } from './providerSettings'
import './styles/models-page.css'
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
  return (
    <span className="hub-effort-inline">
      <span aria-hidden="true">{t('思考强度：')}</span>
      <Select
        aria-label={t('选择思考强度')}
        value={value}
        onChange={onChange}
        options={thinkingEffortOptions()}
        disabled={disabled}
      />
    </span>
  )
}

function MainModelSettings() {
  const { language } = useAdminI18n()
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
          t('模型目录刷新完成，但 {{count}} 个 Provider 拉取失败：{{providers}}', {
            count: failedProviders.length,
            providers: failedProviders.join(', '),
          }),
        )
      } else {
        setActionMessage(t('模型目录已刷新。'))
      }
    } catch (catalogError) {
      setSwitchError(catalogError instanceof Error ? catalogError.message : t('模型目录刷新失败'))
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
      setActionMessage(t('模型编排已保存并热更新。'))
    } catch (saveError) {
      setSwitchError(saveError instanceof Error ? saveError.message : t('模型编排更新失败'))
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
            ? '主线模型已切换至 {{provider}}/{{model}}。'
            : '主线模型未变化，当前仍为 {{provider}}/{{model}}。',
          { provider: next.active.provider, model: next.active.model },
        ),
      )
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : t('切换模型失败'))
    } finally {
      setSwitching(false)
    }
  }
  const refreshRef = useRef(refreshCatalog)
  refreshRef.current = refreshCatalog
  const actions = useMemo(
    () => (
      <Button size="sm" disabled={refreshingCatalog} onClick={() => void refreshRef.current()}>
        {t(refreshingCatalog ? '正在刷新目录…' : '刷新模型目录')}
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
        ? t('跟随主线（{{provider}} / {{model}}）', {
            provider: draft.active.provider,
            model: draft.active.model,
          })
        : t('跟随主线'),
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
        : t('{{model}}（跟随主线 Provider）', { model: draft.mem0.model }),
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
    <div className="hub-models">
      <Panel
        title="主线模型"
        note="切换立即生效，并会中断正在执行的主线调用（可用来解卡）"
        action={<ModelCardHeader>{t('立即生效')}</ModelCardHeader>}
      >
        <div className="hub-model-active">
          <div>
            <span>{t('当前生效模型')}</span>
            <strong>
              {draft.active.provider} / {draft.active.model}
            </strong>
          </div>
          <Tag shape="pill" tone={'success'} dot>
            {t('已连接')}
          </Tag>
        </div>
        <div className="hub-model-main">
          <Select
            aria-label={t('选择 Provider')}
            value={switchTo.provider}
            onChange={(provider) => {
              setActionMessage('')
              setSwitchError('')
              setSwitchDraft({ ...switchTo, provider })
            }}
            options={[
              { value: '', label: t('选择 Provider') },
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
            placeholder={t('模型 ID（留空使用默认）')}
            emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
            toggleLabel={t('展开模型目录')}
          />
          <div className="hub-model-effort-field">
            <span aria-hidden="true">{t('思考强度：')}</span>
            <Select
              aria-label={t('主线思考强度')}
              value={draft.thinking_effort || ''}
              onChange={(effort) => set('thinking_effort', effort)}
              options={thinkingEffortOptions()}
            />
          </div>
          <Button
            variant="primary"
            disabled={!switchTo.provider || switching}
            onClick={() => void switchModel()}
          >
            {switching ? t('正在切换…') : t('切换模型')}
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
      <div className="hub-model-columns">
        <Panel title="摘要与压缩" note="控制上下文压缩与记忆归并时使用的模型">
          <ModelPair
            provider={draft.summary.provider}
            onProvider={(provider) => set('summary.provider', provider)}
            providerOptionsList={[
              {
                value: '',
                label: t('跟随主线（{{provider}}）', { provider: draft.active.provider }),
              },
              ...providerOptions(draft.providers),
            ]}
            providerHint={t('留空跟随主线模型')}
            modelControl={
              <EditableCombobox
                id="summary-model-input"
                value={draft.summary.model}
                options={summaryModelOptions}
                onChange={(next) => set('summary.model', next)}
                placeholder={draft.active.model}
                emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
                toggleLabel={t('展开模型目录')}
              />
            }
            modelHint={t('完整显示模型 ID，支持下拉或自定义输入')}
          />
          <div className="hub-model-toggles">
            <Switch
              checked={draft.summary.thinking}
              onChange={(e) => set('summary.thinking', e.target.checked)}
            >
              {t('启用 Thinking')}
            </Switch>
            <EffortInline
              value={draft.summary.thinking_effort || ''}
              onChange={(effort) => set('summary.thinking_effort', effort)}
            />
          </div>
        </Panel>
        <Panel title="视觉理解" note="为纯文本主模型提供图片分析与理解能力">
          <ModelPair
            provider={draft.vision.provider}
            onProvider={(provider) => set('vision.provider', provider)}
            providerOptionsList={[
              { value: '', label: t('已关闭（留空）') },
              ...providerOptions(draft.providers),
            ]}
            providerHint={t('留空时关闭视觉分析')}
            modelControl={
              <EditableCombobox
                id="vision-model-input"
                value={draft.vision.model}
                options={visionModelOptions}
                onChange={(next) => set('vision.model', next)}
                placeholder={t('选择推荐模型或输入模型 ID')}
                emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
                toggleLabel={t('展开模型目录')}
                disabled={!draft.vision.provider}
              />
            }
            modelHint={t('完整显示模型 ID，支持下拉或自定义输入')}
          />
          <div className="hub-model-toggles">
            <Switch
              checked={draft.vision.thinking}
              disabled={!draft.vision.provider}
              onChange={(e) => set('vision.thinking', e.target.checked)}
            >
              {t('启用 Thinking')}
            </Switch>
            <EffortInline
              value={draft.vision.thinking_effort || ''}
              onChange={(effort) => set('vision.thinking_effort', effort)}
              disabled={!draft.vision.provider}
            />
          </div>
        </Panel>
      </div>
      <div className="hub-model-columns">
        <Panel
          title="记忆 LLM（mem0 抽取）"
          note="控制长期记忆抽取与去重推断使用的模型，修改后立即生效"
        >
          <div className="hub-memory-field">
            <div className="hub-memory-field-head">
              <span id="memory-model-label">{t('Provider / 模型')}</span>
              <Switch
                checked={draft.mem0.thinking}
                onChange={(e) => set('mem0.thinking', e.target.checked)}
              >
                {t('启用 Thinking')}
              </Switch>
            </div>
            <Select
              aria-labelledby="memory-model-label"
              value={memoryModelValue}
              onChange={chooseMemoryModel}
              options={memoryModelOptions}
            />
            <small>{t('留空即跟随当前主线模型')}</small>
          </div>
        </Panel>
        <Panel
          className="hub-model-fallback-panel"
          title="失败降级链"
          note="主线模型不可用时按从上到下顺序接管，支持后台自动探测恢复"
        >
          <LineNumberTextarea
            className="code-area"
            wrapperClassName="hub-model-fallbacks"
            showSummary={false}
            aria-label={t('失败降级链')}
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
      <div className="hub-save-bar" data-dirty={modelsDirty || undefined}>
        <span className="hub-save-status">
          <i aria-hidden="true" />
          {modelsDirty
            ? t('有 {{count}} 项未保存的编排修改（保存后立即热更新）', { count: dirtyItems })
            : t('当前模型编排已保存')}
        </span>
        <div className="hub-save-actions">
          <Button
            disabled={saving || !modelsDirty}
            onClick={() => {
              setActionMessage('')
              resetDrafts()
              void reload()
            }}
          >
            {t('放弃修改')}
          </Button>
          <Button variant="primary" disabled={saving || !modelsDirty} onClick={() => void save()}>
            {t(saving ? '正在保存…' : '保存并热更新')}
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
    <div className="hub-model-fields">
      <Field label="Provider" hint={providerHint}>
        <Select value={provider} onChange={onProvider} options={providerOptionsList} />
      </Field>
      <Field label="模型" hint={modelHint}>
        {modelControl}
      </Field>
    </div>
  )
}

export function Models({ hostName }: { hostName: string }) {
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
    <div className="hub-models-page">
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
  const { language } = useAdminI18n()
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
          t('模型目录刷新完成，但 {{count}} 个 Provider 拉取失败：{{providers}}', {
            count: failed.length,
            providers: failed.join(', '),
          }),
        )
      } else {
        setMessage(t('模型目录已刷新。'))
      }
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : t('模型目录刷新失败'))
    } finally {
      setRefreshing(false)
    }
  }
  const refreshRef = useRef(refreshCatalog)
  refreshRef.current = refreshCatalog
  const actions = useMemo(
    () => (
      <Button size="sm" disabled={refreshing} onClick={() => void refreshRef.current()}>
        {t(refreshing ? '正在刷新目录…' : '刷新模型目录')}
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
          ? t('已把精灵 {{name}} 切换到 {{provider}}/{{model}}。', {
              name: currentSpriteName,
              provider: next.active?.provider || provider,
              model: next.active?.model || modelId,
            })
          : t('已让精灵 {{name}} 跟随主线模型（{{provider}}/{{model}}）。', {
              name: currentSpriteName,
              provider: next.active?.provider || activeProvider,
              model: next.active?.model || activeModel,
            }),
      )
    } catch (switchError) {
      setError(switchError instanceof Error ? switchError.message : t('切换精灵模型失败'))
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
          ? t('已保存精灵 {{name}} 的思考强度。', { name: currentSpriteName })
          : t('已让精灵 {{name}} 跟随主线的思考强度。', { name: currentSpriteName }),
      )
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : t('保存精灵思考强度失败'))
    } finally {
      setSaving(false)
    }
  }

  if (model.loading || !view) return <Loading error={model.error} />

  const hostEffort = view.host_thinking_effort || ''
  return (
    <div className="hub-models">
      <Panel
        title="精灵模型"
        note="只覆盖这只精灵的主模型与思考强度；摘录、视觉、记忆 LLM 与失败降级链仍在主线模型设置中统一配置。"
        action={<ModelCardHeader>{t('仅此精灵')}</ModelCardHeader>}
      >
        <div className="hub-model-active">
          <div>
            <span>{t('当前生效模型')}</span>
            <strong>
              {activeProvider} / {activeModel}
            </strong>
            <small>
              {inheritedModel
                ? t('继承自主线')
                : t('精灵显式覆盖（{{provider}}/{{model}}）', {
                    provider: view.configured?.provider || '—',
                    model: view.configured?.model || '—',
                  })}
            </small>
          </div>
          <Tag shape="pill" tone={'success'} dot>
            {t('已连接')}
          </Tag>
        </div>
        {spriteStatus === 'archived' && (
          <NoticeBanner tone="warning" role="status">
            <TriangleAlert size={15} />
            <span>{t('这只精灵已归档；模型设置会保存，唤醒后生效。')}</span>
          </NoticeBanner>
        )}
        <div className="hub-model-main hub-model-main-sprite">
          <Select
            aria-label={t('选择 Provider')}
            value={provider}
            onChange={(next) => {
              setMessage('')
              setError('')
              setProvider(next)
              setModelId('')
            }}
            options={[
              { value: '', label: t('跟随主线（{{provider}}）', { provider: hostProvider }) },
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
            placeholder={provider ? t('模型 ID（留空使用默认）') : t('留空跟随主线模型')}
            emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
            toggleLabel={t('展开模型目录')}
          />
          <Button variant="primary" disabled={switching} onClick={() => void switchSpriteModel()}>
            {switching ? t('正在切换…') : t('切换模型')}
          </Button>
        </div>
        <div className="hub-model-toggles">
          <label className="hub-model-effort">
            <span>{t('精灵思考强度')}</span>
            <Select
              aria-label={t('选择思考强度')}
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
                    ? t('跟随主线（{{effort}}）', { effort: hostEffort })
                    : t('跟随主线'),
                },
                ...thinkingEffortOptions().filter((option) => option.value),
              ]}
            />
          </label>
          <Button variant="primary" disabled={saving} onClick={() => void saveThinkingEffort()}>
            {saving ? t('正在保存…') : t('保存思考强度')}
          </Button>
        </div>
        <p className="hub-field-hint">
          {t('留空跟随主线；选择关闭思考即停止思考，其余档位按 Provider 原生能力映射')}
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
        title="继承自主线"
        note="精灵只覆盖自己的主模型；其他模型编排统一跟随主线，避免同一实例内出现两套摘要或记忆模型。"
      >
        <div className="sprite-model-inherited-note">
          <p>
            {t(
              '摘要与压缩、视觉理解、记忆 LLM（mem0 抽取）和失败降级链都继承主线设置。要调整这些，请回到主线模型设置。',
            )}
          </p>
          <a className="ghost mini" href="?section=models">
            {t('回到主线模型设置')}
          </a>
        </div>
      </Panel>
    </div>
  )
}
