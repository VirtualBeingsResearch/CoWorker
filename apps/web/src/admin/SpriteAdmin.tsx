/**
 * Sprite management workbench: directory + detail panel focused on overview,
 * external authorization, conversation handover, and jumps to the shared
 * Runtime, MemoryCenter, Identity, and Model Settings pages. Direct chat lives
 * in the Web Chat dock (`/?chat=sprite:<id>`), not in the console.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  Undo2,
  X,
} from 'lucide-react'
import {
  DataList,
  KeyValueList,
  MasterDetailLayout,
  MasterDetailPane,
  useConfirm,
} from '@coworker/ui/patterns'
import {
  Button,
  EditableCombobox,
  IconButton,
  Input,
  SearchField,
  Textarea,
  Tooltip,
  Select,
  type EditableComboboxOption,
} from '@coworker/ui/primitives'
import { Loading, api, useLoad, useUrlParam } from './primitives'
import { usePageChrome, type HubChrome } from './pageChrome'
import {
  SPRITE_ID_PATTERN,
  sortSprites,
  spriteApiPath,
  spriteMatchesQuery,
  spriteModelLabel,
  spriteParticipantAddress,
  spriteParticipantChannel,
  spriteParticipantGrant,
  spriteStatus,
  spriteStatusCounts,
  spriteStatusLabel,
  type SpriteDetail,
  type SpriteListItem,
  type SpriteParticipantBinding,
  type SpriteStatus,
} from './sprites'
import { spriteErrorText } from './spriteWording'
import { formatDateTime } from '../lib/dateTime'
import { t, useAdminI18n } from '../i18n/admin'

type SpriteFeedback = { kind: 'success' | 'error'; text: string }

type SpriteFilter = 'all' | SpriteStatus

type SpriteCreateDraft = {
  name: string
  role: string
  system_prompt_overlay: string
  provider: string
  model: string
  palaces: string[]
  workspace_path: string
  authorized_participants: string[]
}

const EMPTY_DRAFT: SpriteCreateDraft = {
  name: '',
  role: '',
  system_prompt_overlay: '',
  provider: '',
  model: '',
  palaces: [],
  workspace_path: '',
  authorized_participants: [],
}

type ModelOverviewPayload = {
  active?: { provider?: string; model?: string }
  providers?: string[]
}

type ModelCatalogPayload = {
  providers?: Array<{ name?: string; provider?: string; models?: string[] }>
}

type PalaceItem = { id: string; name?: string; description?: string }

type PersonAlias = {
  participant_id: string
  conversation_id?: string | null
  channel?: string
}

type PersonItem = {
  person_id: string
  display_name: string
  aliases?: PersonAlias[]
}

type TrafficEntry = {
  participant_id?: string
  channel?: string
}

type ParticipantSuggestion = EditableComboboxOption & {
  conversationId?: string
}

type SpriteFormSources = {
  activeProvider: string
  providers: string[]
  modelsByProvider: Map<string, string[]>
  palaces: PalaceItem[]
  participants: ParticipantSuggestion[]
}

function isExternalParticipantCandidate(id: string): boolean {
  const value = id.trim()
  if (!value) return false
  const lower = value.toLowerCase()
  if (lower === 'main') return false
  if (lower.startsWith('sprite:') || lower.startsWith('bubble:')) return false
  if (lower.endsWith(':control')) return false
  return true
}

/** The lifecycle pill tone: green while running, amber while resting, neutral once archived. */
function statusTone(status: SpriteStatus): 'success' | 'warning' | 'neutral' {
  if (status === 'active') return 'success'
  if (status === 'sleeping') return 'warning'
  return 'neutral'
}

function useSpriteFormSources(): SpriteFormSources {
  const modelLoad = useLoad<ModelOverviewPayload>(
    () => api<ModelOverviewPayload>('/api/admin/model').catch(() => ({}) as ModelOverviewPayload),
    [],
  )
  const catalogLoad = useLoad<ModelCatalogPayload>(
    () =>
      api<ModelCatalogPayload>('/api/admin/model/catalog').catch(() => ({}) as ModelCatalogPayload),
    [],
  )
  const palacesLoad = useLoad<{ items?: PalaceItem[] }>(
    () => api<{ items?: PalaceItem[] }>('/api/admin/content/palaces').catch(() => ({ items: [] })),
    [],
  )
  const personsLoad = useLoad<{ persons?: PersonItem[] }>(
    () => api<{ persons?: PersonItem[] }>('/api/admin/persons').catch(() => ({ persons: [] })),
    [],
  )
  const trafficLoad = useLoad<{ entries?: TrafficEntry[] }>(
    () =>
      api<{ entries?: TrafficEntry[] }>('/api/admin/channel-traffic?limit=200').catch(() => ({
        entries: [],
      })),
    [],
  )

  return useMemo(() => {
    const activeProvider = String(modelLoad.data?.active?.provider || '')
    const providers = [...new Set((modelLoad.data?.providers || []).filter(Boolean))]
    const modelsByProvider = new Map<string, string[]>()
    for (const item of catalogLoad.data?.providers || []) {
      const key = String(item.name || item.provider || '').trim()
      if (!key) continue
      const models = [...new Set((item.models || []).filter(Boolean))]
      modelsByProvider.set(key, models)
      if (!providers.includes(key)) providers.push(key)
    }

    const palaces = (palacesLoad.data?.items || []).filter((item) => Boolean(item?.id))

    const participantMap = new Map<string, ParticipantSuggestion>()
    for (const person of personsLoad.data?.persons || []) {
      for (const alias of person.aliases || []) {
        const pid = String(alias.participant_id || '').trim()
        if (!isExternalParticipantCandidate(pid)) continue
        const label = [person.display_name, alias.channel].filter(Boolean).join(' · ')
        const conv = alias.conversation_id ? String(alias.conversation_id).trim() : ''
        if (!participantMap.has(pid)) {
          participantMap.set(pid, {
            value: pid,
            label: label || undefined,
            detail: conv || undefined,
            conversationId: conv || undefined,
          })
        }
      }
    }
    for (const entry of trafficLoad.data?.entries || []) {
      const pid = String(entry.participant_id || '').trim()
      if (!isExternalParticipantCandidate(pid) || participantMap.has(pid)) continue
      participantMap.set(pid, {
        value: pid,
        label: entry.channel ? String(entry.channel) : undefined,
      })
    }

    return {
      activeProvider,
      providers,
      modelsByProvider,
      palaces,
      participants: [...participantMap.values()],
    }
  }, [modelLoad.data, catalogLoad.data, palacesLoad.data, personsLoad.data, trafficLoad.data])
}

export function SpritesPage() {
  const [selectedId, setSelectedId] = useUrlParam('sprite', SPRITE_ID_PATTERN)
  const { language } = useAdminI18n()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<SpriteFilter>('all')
  const [creating, setCreating] = useState(false)
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [draft, setDraft] = useState<SpriteCreateDraft>(EMPTY_DRAFT)
  const [feedback, setFeedback] = useState<SpriteFeedback | null>(null)
  const sources = useSpriteFormSources()

  const list = useLoad(() => api<{ sprites: SpriteListItem[] }>('/api/admin/sprites'), [])
  const sprites = useMemo(() => sortSprites(list.data?.sprites || []), [list.data?.sprites])
  const counts = useMemo(() => spriteStatusCounts(sprites), [sprites])
  const visible = useMemo(
    () =>
      sprites.filter(
        (item) =>
          spriteMatchesQuery(item, query) && (filter === 'all' || spriteStatus(item) === filter),
      ),
    [sprites, query, filter],
  )

  const activeId = useMemo(() => {
    if (selectedId && sprites.some((item) => item.manifest.id === selectedId)) return selectedId
    return sprites[0]?.manifest.id || ''
  }, [selectedId, sprites])

  useEffect(() => {
    if (
      selectedId &&
      !list.loading &&
      sprites.length > 0 &&
      !sprites.some((item) => item.manifest.id === selectedId)
    ) {
      setSelectedId('')
    }
  }, [selectedId, list.loading, sprites, setSelectedId])

  const detail = useLoad<SpriteDetail | null>(async () => {
    if (!activeId) return null
    const response = await api<{ sprite: SpriteDetail }>(spriteApiPath(activeId))
    return response.sprite
  }, [activeId])

  const refreshAll = async () => {
    await Promise.all([list.reload(), activeId ? detail.reload() : Promise.resolve()])
  }

  const selectSprite = (id: string) => {
    setCreating(false)
    setCreateError('')
    setFeedback(null)
    setSelectedId(id)
  }

  const beginCreate = useCallback(() => {
    setCreating(true)
    setCreateError('')
    setFeedback(null)
  }, [])

  const chrome = useMemo<HubChrome>(
    () => ({
      description: t('主线之外持续存在的生命体，各有自己的记忆、任务和提示词；休眠时不调用模型。'),
      actions: (
        <Button variant="primary" onClick={beginCreate}>
          <Plus size={15} aria-hidden="true" />
          {t('新建精灵')}
        </Button>
      ),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized chrome copy
    [beginCreate, language],
  )
  usePageChrome(chrome, [chrome])

  const createSprite = async () => {
    setCreateError('')
    if (!draft.name.trim() || !draft.role.trim()) {
      setCreateError(t('请填写名字和一句话职责。'))
      return
    }
    setCreatingBusy(true)
    try {
      const response = await api<{ sprite: SpriteListItem }>('/api/admin/sprites', {
        method: 'POST',
        body: JSON.stringify({
          name: draft.name.trim(),
          role: draft.role.trim(),
          ...(draft.system_prompt_overlay.trim()
            ? { system_prompt_overlay: draft.system_prompt_overlay.trim() }
            : {}),
          ...(draft.provider.trim() ? { provider: draft.provider.trim() } : {}),
          ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
          palaces: draft.palaces,
          ...(draft.workspace_path.trim() ? { workspace_path: draft.workspace_path.trim() } : {}),
          authorized_participants: draft.authorized_participants,
        }),
      })
      const created = response.sprite
      setDraft(EMPTY_DRAFT)
      setCreating(false)
      setQuery('')
      setFilter('all')
      list.setData((prev) => ({
        sprites: [
          created,
          ...(prev?.sprites || []).filter((item) => item.manifest.id !== created.manifest.id),
        ],
      }))
      setSelectedId(created.manifest.id)
      setFeedback({
        kind: 'success',
        text: t('已创建精灵 {{name}}', { name: created.manifest.name }),
      })
      void list.reload()
    } catch (error) {
      setCreateError(spriteErrorText(error, t('创建精灵失败')))
    } finally {
      setCreatingBusy(false)
    }
  }

  const currentDetail = detail.data && detail.data.manifest.id === activeId ? detail.data : null

  const filters: Array<{ id: SpriteFilter; label: string; count: number }> = [
    { id: 'all', label: t('全部'), count: sprites.length },
    { id: 'sleeping', label: t('休眠'), count: counts.sleeping },
    { id: 'archived', label: t('归档'), count: counts.archived },
  ]

  return (
    <MasterDetailLayout className="sprite-workbench">
      <MasterDetailPane as="aside" className="sprite-directory">
        <div className="sprite-directory-tools">
          <SearchField
            className="person-search"
            aria-label={t('搜索精灵')}
            value={query}
            onChange={setQuery}
            placeholder={t('搜索名字或职责')}
            decoration={{
              icon: <Search size={14} aria-hidden="true" />,
              clear: { label: t('清空搜索'), icon: <X size={13} /> },
            }}
          />
          <Tooltip content={t('刷新精灵')}>
            {({ onClick: dismissHint, ...hint }) => (
              <IconButton
                {...hint}
                className="icon-btn sprite-refresh"
                variant="ghost"
                aria-label={t('刷新精灵')}
                onClick={() => {
                  dismissHint()
                  void refreshAll()
                }}
              >
                <RefreshCw size={15} />
              </IconButton>
            )}
          </Tooltip>
        </div>
        {list.loading && !list.data ? (
          <Loading error={list.error} />
        ) : (
          <>
            <div className="sprite-filter" role="group" aria-label={t('精灵状态统计')}>
              {filters.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={'sprite-filter-chip' + (filter === item.id ? ' active' : '')}
                  aria-pressed={filter === item.id}
                  onClick={() => setFilter(item.id)}
                >
                  {item.label}
                  <b>{item.count}</b>
                </button>
              ))}
            </div>
            {visible.length ? (
              <DataList
                className="sprite-list"
                aria-label={t('精灵列表')}
                items={visible}
                itemKey={(item) => item.manifest.id}
                renderItem={(item) => {
                  const status = spriteStatus(item)
                  const selected = !creating && item.manifest.id === activeId
                  const name = item.manifest.name || item.manifest.id
                  return (
                    <button
                      type="button"
                      aria-pressed={selected}
                      title={`${name} · ${t(spriteStatusLabel(status))}`}
                      className={
                        'sprite-row' +
                        (selected ? ' active' : '') +
                        (status === 'archived' ? ' archived' : '')
                      }
                      onClick={() => selectSprite(item.manifest.id)}
                    >
                      <span className={`sprite-row-avatar ${status}`} aria-hidden="true">
                        {(name || '?').trim().slice(0, 1).toUpperCase()}
                      </span>
                      <span className="sprite-row-copy">
                        <b>{name}</b>
                        <small>{item.manifest.role || item.manifest.id}</small>
                        <span className="sr-only">{t(spriteStatusLabel(status))}</span>
                      </span>
                      <span className="hub-pill sprite-row-pill" data-tone={statusTone(status)}>
                        {t(spriteStatusLabel(status))}
                      </span>
                    </button>
                  )
                }}
              />
            ) : (
              <div className="sprite-directory-empty">
                {t(sprites.length ? '没有匹配的精灵' : '还没有精灵')}
              </div>
            )}
          </>
        )}
      </MasterDetailPane>

      <MasterDetailPane as="section" className="sprite-detail">
        {list.loading && !list.data ? (
          <Loading error={list.error} />
        ) : creating ? (
          <SpriteCreateForm
            draft={draft}
            sources={sources}
            busy={creatingBusy}
            error={createError}
            onChange={setDraft}
            onCancel={() => {
              setCreating(false)
              setCreateError('')
            }}
            onSubmit={() => void createSprite()}
          />
        ) : !activeId ? (
          <div className="sprite-onboarding">
            <span className="sprite-onboarding-mark">
              <Sparkles size={23} />
            </span>
            <b>{t('还没有精灵')}</b>
            <p>{t('从左侧新建一个持续存在的精灵，或由主线在需要长期分工时创建。')}</p>
            <Button variant="primary" className="primary" onClick={beginCreate}>
              <Plus size={15} />
              {t('新建精灵')}
            </Button>
          </div>
        ) : !currentDetail ? (
          <Loading error={detail.error} />
        ) : (
          <SpriteDetailBody
            detail={currentDetail}
            sources={sources}
            feedback={feedback}
            onFeedback={setFeedback}
            onRefresh={refreshAll}
          />
        )}
      </MasterDetailPane>
    </MasterDetailLayout>
  )
}

/**
 * One external participant as a compact token: channel prefix, the address
 * itself (truncated in place, complete in the title), an optional second line,
 * and the actions that belong to it.
 */
function ParticipantToken({
  participantId,
  tooltip,
  meta,
  pending = false,
  actions,
}: {
  participantId: string
  tooltip?: string
  meta?: ReactNode
  pending?: boolean
  actions: ReactNode
}) {
  const channel = spriteParticipantChannel(participantId)
  const address = spriteParticipantAddress(participantId)
  return (
    <div className={`sprite-token${pending ? ' pending' : ''}`}>
      {channel && <span className="sprite-token-channel">{channel}</span>}
      <span className="sprite-token-body">
        <code className="sprite-token-address" title={tooltip || participantId}>
          {address}
        </code>
        {meta}
      </span>
      <span className="sprite-token-actions">{actions}</span>
    </div>
  )
}

/** Copy the complete address even though the token only shows a truncated form. */
function CopyParticipantButton({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  return (
    <button
      type="button"
      className={'sprite-token-icon' + (copied ? ' copied' : '')}
      title={t(copied ? '已复制' : '复制到剪贴板')}
      aria-label={t('复制通信地址')}
      onClick={onCopy}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  )
}

function SpriteCreateForm({
  draft,
  sources,
  busy,
  error,
  onChange,
  onCancel,
  onSubmit,
}: {
  draft: SpriteCreateDraft
  sources: SpriteFormSources
  busy: boolean
  error: string
  onChange: (next: SpriteCreateDraft) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  const [palacePick, setPalacePick] = useState('')
  const [participantPick, setParticipantPick] = useState('')
  const [participantWarning, setParticipantWarning] = useState('')
  const set = (patch: Partial<SpriteCreateDraft>) => onChange({ ...draft, ...patch })

  const providerOptions = useMemo(
    () => [
      {
        value: '',
        label: sources.activeProvider
          ? t('留空继承主线（{{provider}}）', { provider: sources.activeProvider })
          : t('留空继承主线'),
      },
      ...sources.providers.map((name) => ({ value: name, label: name })),
    ],
    [sources.activeProvider, sources.providers],
  )

  const effectiveProvider = draft.provider || sources.activeProvider
  const modelOptions = useMemo<EditableComboboxOption[]>(() => {
    const list = sources.modelsByProvider.get(effectiveProvider) || []
    return list.map((modelId) => ({ value: modelId }))
  }, [effectiveProvider, sources.modelsByProvider])

  const availablePalaces = useMemo(
    () => sources.palaces.filter((item) => !draft.palaces.includes(item.id)),
    [sources.palaces, draft.palaces],
  )
  const availableParticipants = useMemo(
    () =>
      sources.participants.filter((item) => !draft.authorized_participants.includes(item.value)),
    [sources.participants, draft.authorized_participants],
  )

  const addPalace = (id: string) => {
    const clean = id.trim()
    if (!clean || draft.palaces.includes(clean)) return
    set({ palaces: [...draft.palaces, clean] })
    setPalacePick('')
  }

  const addParticipant = (raw = participantPick) => {
    const participantId = spriteParticipantGrant(raw)
    if (!participantId) {
      setParticipantWarning(t('请输入有效的外部通信对象，不能授权 *:control 地址。'))
      return
    }
    setParticipantWarning('')
    if (!draft.authorized_participants.includes(participantId)) {
      set({ authorized_participants: [...draft.authorized_participants, participantId] })
    }
    setParticipantPick('')
  }

  return (
    <form
      className="sprite-create"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <header className="sprite-create-head">
        <span className="sprite-create-mark">
          <Sparkles size={18} />
        </span>
        <div>
          <h3>{t('新建精灵')}</h3>
          <p>
            {t(
              '像给一个真实的生命体取名一样认真对待；创建后处于休眠，发消息、到闹钟或任务板变化才会唤醒。',
            )}
          </p>
        </div>
      </header>
      <div className="field-grid">
        <label className="field">
          <span>{t('名字')}</span>
          <Input
            required
            maxLength={32}
            value={draft.name}
            onChange={(event) => set({ name: event.target.value })}
            placeholder={t('例如：Athena')}
          />
          <small>{t('唯一、不与主线同名，也不能使用地址或保留字。')}</small>
        </label>
        <label className="field">
          <span>{t('一句话职责')}</span>
          <Input
            required
            maxLength={200}
            value={draft.role}
            onChange={(event) => set({ role: event.target.value })}
            placeholder={t('例如：长期维护代码库健康度')}
          />
          <small>{t('说明它长期负责什么，会写进它的身份提示词。')}</small>
        </label>
      </div>

      <details className="sprite-create-more">
        <summary>
          <Settings2 size={15} aria-hidden="true" />
          <span>{t('更多设置（专属定位、模型、宫殿、工作目录、白名单）')}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div className="sprite-create-more-body">
          <label className="field">
            <span>{t('专属定位（Overlay）')}</span>
            <Textarea
              value={draft.system_prompt_overlay}
              onChange={(event) => set({ system_prompt_overlay: event.target.value })}
              placeholder={t('默认放在提示词最前面：定义它的工作方式、领域口径或边界')}
            />
          </label>

          <div className="field-grid">
            <div className="field">
              <span className="field-label">{t('Provider')}</span>
              <Select
                aria-label={t('精灵 Provider')}
                value={draft.provider}
                onChange={(value) =>
                  set({ provider: value, model: value !== draft.provider ? '' : draft.model })
                }
                options={providerOptions}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="sprite-create-model">
                {t('模型')}
              </label>
              <EditableCombobox
                id="sprite-create-model"
                value={draft.model}
                options={modelOptions}
                onChange={(value) => set({ model: value })}
                placeholder={t('留空继承主线')}
                emptyMessage={t('当前 Provider 没有预设模型目录，可直接输入模型 ID。')}
                toggleLabel={t('展开模型列表')}
              />
            </div>
          </div>

          <label className="field">
            <span>{t('工作目录')}</span>
            <Input
              value={draft.workspace_path}
              onChange={(event) => set({ workspace_path: event.target.value })}
              placeholder={t('留空继承主线工作目录')}
            />
          </label>

          <div className="field">
            <span className="field-label">{t('认领宫殿')}</span>
            <div className="sprite-chip-picker">
              {sources.palaces.length > 0 ? (
                <Select
                  aria-label={t('选择要认领的宫殿')}
                  value={palacePick}
                  onChange={addPalace}
                  options={[
                    {
                      value: '',
                      label: availablePalaces.length ? t('选择一个宫殿添加…') : t('已添加全部宫殿'),
                    },
                    ...availablePalaces.map((item) => ({
                      value: item.id,
                      label: item.name ? `${item.name} (${item.id})` : item.id,
                    })),
                  ]}
                />
              ) : (
                <small className="sprite-muted-hint">
                  {t('尚未在能力内容中创建宫殿；可创建后再调整。')}
                </small>
              )}
              {draft.palaces.length > 0 && (
                <div className="sprite-chips">
                  {draft.palaces.map((id) => (
                    <span className="sprite-chip" key={id}>
                      <code>{id}</code>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t('移除宫殿 {{id}}', { id })}
                        onClick={() =>
                          set({ palaces: draft.palaces.filter((item) => item !== id) })
                        }
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="sprite-create-participant">
              {t('外部通信白名单')}
            </label>
            <div className="sprite-chip-picker">
              <div className="sprite-picker-row">
                <EditableCombobox
                  id="sprite-create-participant"
                  value={participantPick}
                  options={availableParticipants}
                  onChange={(value) => {
                    setParticipantPick(value)
                    setParticipantWarning('')
                  }}
                  placeholder={t('从通信录选择或输入外部通信对象')}
                  emptyMessage={t('没有匹配的通信录或近期通道对象，可直接输入完整地址。')}
                  toggleLabel={t('展开通信对象列表')}
                />
                <Button
                  variant="outline"
                  type="button"
                  className="ghost"
                  disabled={!participantPick.trim()}
                  onClick={() => addParticipant()}
                >
                  <Plus size={14} />
                  {t('添加')}
                </Button>
              </div>
              {participantWarning && (
                <small className="sprite-field-error">{participantWarning}</small>
              )}
              {draft.authorized_participants.length > 0 && (
                <div className="sprite-token-grid">
                  {draft.authorized_participants.map((pid) => (
                    <ParticipantToken
                      key={pid}
                      participantId={pid}
                      actions={
                        <button
                          type="button"
                          className="sprite-token-icon danger"
                          title={t('移除授权对象 {{id}}', { id: pid })}
                          aria-label={t('移除授权对象 {{id}}', { id: pid })}
                          onClick={() =>
                            set({
                              authorized_participants: draft.authorized_participants.filter(
                                (item) => item !== pid,
                              ),
                            })
                          }
                        >
                          <X size={13} />
                        </button>
                      }
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </details>

      {error && (
        <div className="notice error" role="alert">
          <TriangleAlert size={16} />
          <span>{error}</span>
        </div>
      )}
      <div className="panel-actions">
        <Button
          variant="outline"
          type="button"
          className="ghost"
          disabled={busy}
          onClick={onCancel}
        >
          {t('取消')}
        </Button>
        <Button
          variant="primary"
          type="submit"
          className="primary"
          disabled={busy || !draft.name.trim() || !draft.role.trim()}
        >
          <Sparkles size={15} />
          {t(busy ? '创建中…' : '创建精灵')}
        </Button>
      </div>
    </form>
  )
}

function SpriteDetailBody({
  detail,
  sources,
  feedback,
  onFeedback,
  onRefresh,
}: {
  detail: SpriteDetail
  sources: SpriteFormSources
  feedback: SpriteFeedback | null
  onFeedback: (next: SpriteFeedback | null) => void
  onRefresh: () => Promise<void>
}) {
  const { manifest, runtime } = detail
  const status = spriteStatus(detail)
  const archived = status === 'archived'
  const sleeping = status === 'sleeping'
  const [lifecycleBusy, setLifecycleBusy] = useState(false)
  const [resumeBusy, setResumeBusy] = useState(false)

  /** Wakes the passive rest for one round without queueing a message. */
  const resume = async () => {
    setResumeBusy(true)
    onFeedback(null)
    try {
      await api(spriteApiPath(manifest.id, 'resume'), { method: 'POST' })
      onFeedback({ kind: 'success', text: t('已让 {{name}} 继续运行', { name: manifest.name }) })
      await onRefresh()
    } catch (error) {
      onFeedback({ kind: 'error', text: spriteErrorText(error, t('继续运行失败')) })
    } finally {
      setResumeBusy(false)
    }
  }

  const requestConfirm = useConfirm()
  const toggleArchive = () => {
    // Wake keeps its data, so the primary tone fits; archiving stops the sprite.
    const title = archived
      ? t('唤醒精灵 {{name}}？它会以被动休眠模式重新加载。', { name: manifest.name })
      : t('归档精灵 {{name}}？它会停止运行、交还全部接手会话，并保留记忆与历史供随时唤醒。', {
          name: manifest.name,
        })
    void (async () => {
      const ok = await requestConfirm({
        title,
        tone: archived ? 'primary' : 'danger',
        confirmLabel: t(archived ? '唤醒精灵' : '归档精灵'),
      })
      if (!ok) return
      await runToggleArchive()
    })()
  }
  const runToggleArchive = async () => {
    setLifecycleBusy(true)
    onFeedback(null)
    try {
      await api(spriteApiPath(manifest.id, archived ? 'unarchive' : 'archive'), { method: 'POST' })
      onFeedback({
        kind: 'success',
        text: t(archived ? '已唤醒精灵 {{name}}' : '已归档精灵 {{name}}', { name: manifest.name }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({
        kind: 'error',
        text: spriteErrorText(error, t(archived ? '唤醒失败' : '归档失败')),
      })
    } finally {
      setLifecycleBusy(false)
    }
  }

  const identityHref = `?section=identity&subject=${encodeURIComponent(manifest.id)}`

  return (
    <>
      <header className="person-profile-head sprite-detail-head">
        <div className={`sprite-avatar ${status}`} aria-hidden="true">
          {(manifest.name || '?').trim().slice(0, 1).toUpperCase()}
        </div>
        <div className="sprite-head-copy">
          <div className="sprite-title-line">
            <h2>{manifest.name}</h2>
            <span className="hub-pill" data-tone={statusTone(status)}>
              {t(spriteStatusLabel(status))}
            </span>
          </div>
          <p className="sprite-role-line">{manifest.role || t('未填写职责')}</p>
          <small className="sprite-meta-line">
            {manifest.id}
            {' · '}
            {spriteModelLabel(detail)}
          </small>
        </div>
        <div className="row-actions sprite-head-actions">
          {!archived && (
            <a
              className="primary mini sprite-web-chat-link"
              href={`/?chat=sprite:${encodeURIComponent(manifest.id)}`}
            >
              <MessageSquare size={14} />
              {t('在 Chat 中对话')}
            </a>
          )}
          <a className="ghost mini" href={identityHref}>
            <Settings2 size={14} />
            {t('身份与提示词')}
          </a>
          <button
            className={archived ? 'primary mini' : 'danger-outline mini'}
            disabled={lifecycleBusy}
            onClick={() => void toggleArchive()}
          >
            {archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            {t(lifecycleBusy ? (archived ? '唤醒中…' : '归档中…') : archived ? '唤醒' : '归档')}
          </button>
        </div>
      </header>

      {sleeping && (
        <div className="sprite-state-strip sleeping">
          <span>
            {t('休眠中：零模型调用，收到消息、闹钟、任务板变化或接手会话的新消息时唤醒。')}
          </span>
          <button
            type="button"
            className="primary mini sprite-state-action"
            disabled={resumeBusy}
            onClick={() => void resume()}
            title={t('不用发消息，直接唤醒它开始新一轮')}
          >
            <Play size={13} />
            {t(resumeBusy ? '正在继续…' : '继续运行')}
          </button>
        </div>
      )}
      {archived && manifest.archived_at && (
        <div className="sprite-state-strip archived">
          <span>
            {t('归档于 {{time}}：运行态与泡泡已释放，接手的会话已交还主线，唤醒后不会自动收回。', {
              time: formatDateTime(manifest.archived_at, undefined, {
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              }),
            })}
          </span>
        </div>
      )}

      {feedback && (
        <div
          className={`notice ${feedback.kind}`}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          {feedback.kind === 'error' && <TriangleAlert size={15} />}
          <span>{feedback.text}</span>
        </div>
      )}

      <SpriteOverview
        detail={detail}
        sources={sources}
        archived={archived}
        onFeedback={onFeedback}
        onRefresh={onRefresh}
        activeBubbles={runtime.active_bubbles}
      />
    </>
  )
}

function SpriteOverview({
  detail,
  sources,
  archived,
  activeBubbles,
  onFeedback,
  onRefresh,
}: {
  detail: SpriteDetail
  sources: SpriteFormSources
  archived: boolean
  activeBubbles: number
  onFeedback: (next: SpriteFeedback | null) => void
  onRefresh: () => Promise<void>
}) {
  const { manifest, runtime } = detail
  const [grantInput, setGrantInput] = useState('')
  const [authorizeBusy, setAuthorizeBusy] = useState(false)
  const [revokePending, setRevokePending] = useState('')
  const [transferParticipant, setTransferParticipant] = useState('')
  const [transferConversation, setTransferConversation] = useState('')
  const [transferNote, setTransferNote] = useState('')
  const [transferBusy, setTransferBusy] = useState(false)
  const [releaseBusy, setReleaseBusy] = useState('')
  const [copiedAddress, setCopiedAddress] = useState('')
  const [manageOpen, setManageOpen] = useState(false)
  const copiedTimer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
    },
    [],
  )

  useEffect(() => {
    setRevokePending('')
    setCopiedAddress('')
    setManageOpen(false)
  }, [manifest.id])

  const copyAddress = async (key: string, participantId: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(participantId)
      setCopiedAddress(key)
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopiedAddress(''), 1600)
    } catch {
      onFeedback({ kind: 'error', text: t('无法访问剪贴板，请手动复制。') })
    }
  }

  const grantOptions = useMemo(
    () =>
      sources.participants.filter((item) => !manifest.authorized_participants.includes(item.value)),
    [sources.participants, manifest.authorized_participants],
  )

  const transferOptions = useMemo(() => sources.participants, [sources.participants])

  const authorizedChannels = useMemo(
    () => [
      ...new Set(manifest.authorized_participants.map(spriteParticipantChannel).filter(Boolean)),
    ],
    [manifest.authorized_participants],
  )

  const grant = async () => {
    const participantId = spriteParticipantGrant(grantInput)
    if (!participantId) {
      onFeedback({ kind: 'error', text: t('请输入有效的外部通信对象，不能授权 *:control 地址。') })
      return
    }
    setAuthorizeBusy(true)
    onFeedback(null)
    try {
      await api(spriteApiPath(manifest.id, 'authorize'), {
        method: 'POST',
        body: JSON.stringify({ action: 'grant', participant_id: participantId }),
      })
      setGrantInput('')
      onFeedback({
        kind: 'success',
        text: t('已授权直接联系 {{participant}}', { participant: participantId }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({ kind: 'error', text: spriteErrorText(error, t('授权失败')) })
    } finally {
      setAuthorizeBusy(false)
    }
  }

  const revoke = async (participantId: string) => {
    setAuthorizeBusy(true)
    onFeedback(null)
    try {
      await api(spriteApiPath(manifest.id, 'authorize'), {
        method: 'POST',
        body: JSON.stringify({ action: 'revoke', participant_id: participantId }),
      })
      setRevokePending('')
      onFeedback({
        kind: 'success',
        text: t('已撤销 {{participant}} 的直接通信授权', { participant: participantId }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({ kind: 'error', text: spriteErrorText(error, t('撤销授权失败')) })
    } finally {
      setAuthorizeBusy(false)
    }
  }

  const transfer = async () => {
    const participantId = spriteParticipantGrant(transferParticipant)
    if (!participantId) {
      onFeedback({ kind: 'error', text: t('请输入有效的外部通信对象，不能授权 *:control 地址。') })
      return
    }
    setTransferBusy(true)
    onFeedback(null)
    try {
      await api(spriteApiPath(manifest.id, 'transfer'), {
        method: 'POST',
        body: JSON.stringify({
          participant_id: participantId,
          ...(transferConversation.trim() ? { conversation_id: transferConversation.trim() } : {}),
          ...(transferNote.trim() ? { handover_note: transferNote.trim() } : {}),
        }),
      })
      setTransferParticipant('')
      setTransferConversation('')
      setTransferNote('')
      onFeedback({
        kind: 'success',
        text: t('已把 {{participant}} 转交给 {{name}}', {
          participant: participantId,
          name: manifest.name,
        }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({ kind: 'error', text: spriteErrorText(error, t('转交失败')) })
    } finally {
      setTransferBusy(false)
    }
  }

  const release = async (binding: SpriteParticipantBinding) => {
    const key = `${binding.participant_id}|${binding.conversation_id || ''}`
    setReleaseBusy(key)
    onFeedback(null)
    try {
      await api(spriteApiPath(manifest.id, 'release'), {
        method: 'POST',
        body: JSON.stringify({
          participant_id: binding.participant_id,
          ...(binding.conversation_id ? { conversation_id: binding.conversation_id } : {}),
        }),
      })
      onFeedback({
        kind: 'success',
        text: t('已收回 {{participant}}，交还主线处理', { participant: binding.participant_id }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({ kind: 'error', text: spriteErrorText(error, t('交还失败')) })
    } finally {
      setReleaseBusy('')
    }
  }

  const handleTransferParticipantChange = (nextValue: string) => {
    setTransferParticipant(nextValue)
    const matched = transferOptions.find((item) => item.value === nextValue)
    if (matched?.conversationId && !transferConversation.trim()) {
      setTransferConversation(matched.conversationId)
    }
  }

  const subjectParam = encodeURIComponent(manifest.id)
  const identityHref = `?section=identity&subject=${subjectParam}`
  const overlay = manifest.system_prompt_overlay.trim()
  const grantSummary = archived
    ? t('已归档：授权会保存，唤醒后才生效。')
    : manifest.authorized_participants.length
      ? [
          authorizedChannels.join(' · '),
          t('{{count}} 条授权规则', { count: manifest.authorized_participants.length }),
        ]
          .filter(Boolean)
          .join(' · ')
      : t('仅允许主线转达；没有直接外发对象。')

  return (
    <div className="sprite-overview">
      <div className="sprite-jump-grid">
        <a className="sprite-jump-card" href={`?section=identity&subject=${subjectParam}`}>
          <div>
            <b>{t('身份与提示词')}</b>
            <small>
              {manifest.prompt_template
                ? t('自定义模板 · 编辑名字、职责与 Overlay')
                : t('默认模板 · 编辑名字、职责与 Overlay')}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
        <a className="sprite-jump-card" href={`?section=runtime&subject=${subjectParam}`}>
          <div>
            <b>{t('运行中心')}</b>
            <small>
              {t('任务 {{tasks}} · 触发器 {{alarms}} · 运行日志', {
                tasks: runtime.task_count,
                alarms: runtime.alarm_count,
              })}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
        <a className="sprite-jump-card" href={`?section=memory&subject=${subjectParam}`}>
          <div>
            <b>{t('记忆中心')}</b>
            <small>
              {t('短期 {{messages}} · 脊柱 {{nodes}} · 活跃泡泡 {{bubbles}}', {
                messages: runtime.short_term_messages,
                nodes: runtime.memory_tree_nodes,
                bubbles: activeBubbles,
              })}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
        <a className="sprite-jump-card" href={`?section=models&subject=${subjectParam}`}>
          <div>
            <b>{t('模型设置')}</b>
            <small>
              {t('当前 {{model}} · 可切换或恢复跟随主线', { model: spriteModelLabel(detail) })}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
      </div>

      <section className="sprite-card sprite-auth-card">
        <header className="sprite-card-head">
          <div className="sprite-card-copy">
            <div className="sprite-card-title-row">
              <h3>{t('外部通信授权')}</h3>
              {manifest.authorized_participants.length > 0 && (
                <span className="hub-pill" data-tone="success">
                  <i />
                  {t('已授权')}
                </span>
              )}
            </div>
            <p className="sprite-card-note">{grantSummary}</p>
          </div>
          <button
            type="button"
            className="ghost mini sprite-card-btn"
            aria-expanded={manageOpen}
            aria-controls={`sprite-manage-${manifest.id}`}
            onClick={() => setManageOpen((open) => !open)}
          >
            {t('管理授权')}
          </button>
        </header>
        {manageOpen && (
          <div className="sprite-manage-panel" id={`sprite-manage-${manifest.id}`}>
            <section className="sprite-section">
              <header className="sprite-section-head">
                <span className="sprite-section-mark">
                  <ShieldCheck size={15} />
                </span>
                <div>
                  <h4>
                    {t('外部通信白名单')}
                    {manifest.authorized_participants.length > 0 && (
                      <span className="sprite-section-count">
                        {manifest.authorized_participants.length}
                      </span>
                    )}
                  </h4>
                  <small>{t('前端直聊不受此列表限制；外部 IM 出站始终署名精灵。')}</small>
                </div>
              </header>
              <form
                className="sprite-authorize-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  void grant()
                }}
              >
                <div className="field">
                  <EditableCombobox
                    id={`sprite-auth-${manifest.id}`}
                    value={grantInput}
                    options={grantOptions}
                    onChange={setGrantInput}
                    placeholder={t('从通信录选择或输入，例如 wecom:group:proj1')}
                    emptyMessage={t('没有匹配的通信录对象，可直接输入外部通信地址。')}
                    toggleLabel={t('展开外部通信对象')}
                  />
                </div>
                <Button
                  variant="primary"
                  type="submit"
                  className="primary"
                  disabled={authorizeBusy || !grantInput.trim()}
                >
                  <Plus size={14} />
                  {t(authorizeBusy ? '处理中…' : '授予')}
                </Button>
              </form>
              {manifest.authorized_participants.length ? (
                <div className="sprite-token-grid">
                  {manifest.authorized_participants.map((participantId) => {
                    const confirming = revokePending === participantId
                    return (
                      <ParticipantToken
                        key={participantId}
                        participantId={participantId}
                        pending={confirming}
                        meta={
                          confirming ? (
                            <small className="sprite-token-warning">
                              {t('撤销后它不再直接回复这个对象。')}
                            </small>
                          ) : undefined
                        }
                        actions={
                          confirming ? (
                            <>
                              <Button
                                variant="outline"
                                size="sm"
                                type="button"
                                className="ghost mini"
                                disabled={authorizeBusy}
                                onClick={() => setRevokePending('')}
                              >
                                {t('取消')}
                              </Button>
                              <Button
                                variant="danger"
                                size="sm"
                                type="button"
                                className="danger-outline mini"
                                disabled={authorizeBusy}
                                onClick={() => void revoke(participantId)}
                              >
                                {t('确认撤销')}
                              </Button>
                            </>
                          ) : (
                            <>
                              <CopyParticipantButton
                                copied={copiedAddress === `auth:${participantId}`}
                                onCopy={() =>
                                  void copyAddress(`auth:${participantId}`, participantId)
                                }
                              />
                              <button
                                type="button"
                                className="sprite-token-icon danger"
                                disabled={authorizeBusy}
                                title={t('撤销授权')}
                                aria-label={t('撤销 {{participant}} 的授权', {
                                  participant: participantId,
                                })}
                                onClick={() => setRevokePending(participantId)}
                              >
                                <X size={13} />
                              </button>
                            </>
                          )
                        }
                      />
                    )
                  })}
                </div>
              ) : (
                <p className="sprite-empty">{t('仅允许主线转达；没有直接外发对象。')}</p>
              )}
            </section>

            <section className="sprite-section">
              <header className="sprite-section-head">
                <span className="sprite-section-mark">
                  <MessageSquare size={15} />
                </span>
                <div>
                  <h4>
                    {t('接手的会话')}
                    {manifest.bound_participants.length > 0 && (
                      <span className="sprite-section-count">
                        {manifest.bound_participants.length}
                      </span>
                    )}
                  </h4>
                  <small>
                    {t(
                      archived
                        ? '已归档：所有接手的会话已交还主线；唤醒后不会自动收回。'
                        : '这些通信对象的对话由 {{name}} 直接回复；交还后回到主线。',
                      { name: manifest.name },
                    )}
                  </small>
                </div>
              </header>
              {manifest.bound_participants.length ? (
                <div className="sprite-token-grid">
                  {manifest.bound_participants.map((binding) => {
                    const key = `${binding.participant_id}|${binding.conversation_id || ''}`
                    const tooltip = binding.bound_at
                      ? `${binding.participant_id}\n${t('接手于 {{time}}', { time: formatDateTime(binding.bound_at) })}`
                      : binding.participant_id
                    return (
                      <ParticipantToken
                        key={key}
                        participantId={binding.participant_id}
                        tooltip={tooltip}
                        meta={
                          binding.conversation_id ? (
                            <small className="sprite-token-meta">
                              <span>{t('会话')}</span>
                              <code title={binding.conversation_id}>{binding.conversation_id}</code>
                            </small>
                          ) : (
                            <small className="sprite-token-meta">{t('全部会话')}</small>
                          )
                        }
                        actions={
                          <>
                            <CopyParticipantButton
                              copied={copiedAddress === `bound:${key}`}
                              onCopy={() =>
                                void copyAddress(`bound:${key}`, binding.participant_id)
                              }
                            />
                            <button
                              type="button"
                              className="ghost mini sprite-token-release"
                              disabled={releaseBusy === key}
                              onClick={() => void release(binding)}
                            >
                              <Undo2 size={12} />
                              {t(releaseBusy === key ? '交还中…' : '交还主线')}
                            </button>
                          </>
                        }
                      />
                    )
                  })}
                </div>
              ) : (
                <p className="sprite-empty">{t('还没有接手任何会话。')}</p>
              )}
              {!archived && (
                <form
                  className="sprite-transfer-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void transfer()
                  }}
                >
                  <div className="sprite-transfer-head">
                    <b>{t('转交新会话')}</b>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={`sprite-transfer-pid-${manifest.id}`}>
                      {t('通信对象')}
                    </label>
                    <EditableCombobox
                      id={`sprite-transfer-pid-${manifest.id}`}
                      value={transferParticipant}
                      options={transferOptions}
                      onChange={handleTransferParticipantChange}
                      placeholder={t('从通信录选择或输入外部地址')}
                      emptyMessage={t('没有匹配的通信录对象，可直接输入外部通信地址。')}
                      toggleLabel={t('展开通信对象')}
                    />
                  </div>
                  <label className="field">
                    <span>{t('会话 ID（可选）')}</span>
                    <Input
                      value={transferConversation}
                      onChange={(event) => setTransferConversation(event.target.value)}
                      placeholder={t('留空表示接手全部会话')}
                    />
                  </label>
                  <label className="field sprite-transfer-note">
                    <span>{t('转交说明（可选）')}</span>
                    <Input
                      value={transferNote}
                      onChange={(event) => setTransferNote(event.target.value)}
                      placeholder={t('告诉精灵对方当前在问什么，提交后立即唤醒它')}
                    />
                  </label>
                  <div className="sprite-transfer-actions">
                    <Button
                      variant="primary"
                      type="submit"
                      className="primary"
                      disabled={transferBusy || !transferParticipant.trim()}
                    >
                      <Send size={14} />
                      {t(transferBusy ? '转交中…' : '转交给它')}
                    </Button>
                  </div>
                </form>
              )}
            </section>
          </div>
        )}
      </section>

      {overlay && (
        <section className="sprite-card sprite-overlay-card">
          <header className="sprite-card-head">
            <div className="sprite-card-copy">
              <div className="sprite-card-title-row">
                <h3>{t('提示词 Overlay 预览')}</h3>
              </div>
            </div>
            <a className="ghost mini sprite-card-btn" href={identityHref}>
              {t('编辑')}
            </a>
          </header>
          <pre className="sprite-overlay-code">{manifest.system_prompt_overlay}</pre>
        </section>
      )}

      <details className="sprite-facts-details">
        <summary>
          <span>{t('详情')}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </summary>
        <KeyValueList
          className="sprite-facts"
          layout="cards"
          entries={[
            { id: 'model', term: t('模型'), value: spriteModelLabel(detail) },
            {
              id: 'palaces',
              term: t('认领宫殿'),
              value: manifest.palaces.length ? manifest.palaces.join(', ') : t('未指定'),
            },
            {
              id: 'workspace',
              term: t('工作目录'),
              value: <code>{manifest.workspace_path || t('继承主线')}</code>,
            },
            { id: 'created', term: t('创建时间'), value: formatDateTime(manifest.created_at) },
            ...(manifest.name_meaning.trim()
              ? [
                  {
                    id: 'name',
                    className: 'sprite-fact-wide',
                    term: t('名字寓意'),
                    value: manifest.name_meaning,
                    valueClassName: 'sprite-name-meaning',
                  },
                ]
              : []),
          ]}
        />
      </details>
    </div>
  )
}
