import { ac } from './adminStyles'
import sharedStyles from '../shared.module.css'
/**
 * Sprite management workbench: directory + detail panel focused on overview,
 * external authorization, conversation handover, and jumps to the shared
 * Runtime, MemoryCenter, Identity, and Model Settings pages. Direct chat lives
 * in the Web Chat dock (`/?chat=sprite:<id>`), not in the console.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  ChevronDown,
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
  NoticeBanner,
  CopyButton,
  DataList,
  KeyValueList,
  MasterDetailLayout,
  MasterDetailPane,
  useConfirm,
} from '@coworker/ui/patterns'
import { noticeTone } from './noticeTone'
import {
  Tag,
  DisclosureRow,
  Chip,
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
import { useDateTime } from '../lib/DateTimeContext'
import { useAdminI18n } from '../i18n/admin'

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
  const { language, t } = useAdminI18n()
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
      description: t('sprites.living_beings_beside_the_main_line_each_with'),
      actions: (
        <Button variant="primary" onClick={beginCreate}>
          <Plus size={15} aria-hidden="true" />
          {t('sprites.new_sprite')}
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
      setCreateError(t('sprites.enter_a_name_and_a_one_sentence_responsibility'))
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
        text: t('sprites.created_sprite_name', { name: created.manifest.name }),
      })
      void list.reload()
    } catch (error) {
      setCreateError(spriteErrorText(error, t('sprites.failed_to_create_sprite'), t))
    } finally {
      setCreatingBusy(false)
    }
  }

  const currentDetail = detail.data && detail.data.manifest.id === activeId ? detail.data : null

  const filters: Array<{ id: SpriteFilter; label: string; count: number }> = [
    { id: 'all', label: t('common.all'), count: sprites.length },
    { id: 'sleeping', label: t('common.sleeping'), count: counts.sleeping },
    { id: 'archived', label: t('sprites.archive'), count: counts.archived },
  ]

  return (
    <MasterDetailLayout className={ac('sprite-workbench')}>
      <MasterDetailPane as="aside" className={ac('sprite-directory')}>
        <div className={ac('sprite-directory-tools')}>
          <SearchField
            className={ac('person-search')}
            aria-label={t('sprites.search_sprites')}
            value={query}
            onChange={setQuery}
            placeholder={t('sprites.search_by_name_or_responsibility')}
            decoration={{
              icon: <Search size={14} aria-hidden="true" />,
              clear: { label: t('common.clear_search'), icon: <X size={13} /> },
            }}
          />
          <Tooltip content={t('sprites.refresh_sprites')}>
            {({ onClick: dismissHint, ...hint }) => (
              <IconButton
                {...hint}
                className={ac('icon-btn sprite-refresh')}
                variant="ghost"
                aria-label={t('sprites.refresh_sprites')}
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
            <div
              className={ac('sprite-filter')}
              role="group"
              aria-label={t('sprites.sprite_status_counts')}
            >
              {filters.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={ac('sprite-filter-chip' + (filter === item.id ? ' active' : ''))}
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
                className={ac('sprite-list')}
                aria-label={t('sprites.sprite_list')}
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
                      className={ac(
                        'sprite-row' +
                          (selected ? ' active' : '') +
                          (status === 'archived' ? ' archived' : ''),
                      )}
                      onClick={() => selectSprite(item.manifest.id)}
                    >
                      <span className={ac(`sprite-row-avatar ${status}`)} aria-hidden="true">
                        {(name || '?').trim().slice(0, 1).toUpperCase()}
                      </span>
                      <span className={ac('sprite-row-copy')}>
                        <b>{name}</b>
                        <small>{item.manifest.role || item.manifest.id}</small>
                        <span className={sharedStyles['sr-only']}>
                          {t(spriteStatusLabel(status))}
                        </span>
                      </span>
                      <Tag shape="pill" tone={statusTone(status)} className={ac('sprite-row-pill')}>
                        {t(spriteStatusLabel(status))}
                      </Tag>
                    </button>
                  )
                }}
              />
            ) : (
              <div className={ac('sprite-directory-empty')}>
                {t(sprites.length ? 'common.no_matching_sprites' : 'sprites.no_sprites_yet')}
              </div>
            )}
          </>
        )}
      </MasterDetailPane>

      <MasterDetailPane as="section" className={ac('sprite-detail')}>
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
          <div className={ac('sprite-onboarding')}>
            <span className={ac('sprite-onboarding-mark')}>
              <Sparkles size={23} />
            </span>
            <b>{t('sprites.no_sprites_yet')}</b>
            <p>{t('sprites.create_a_persistent_sprite_from_the_left_or_let')}</p>
            <Button variant="primary" className={ac('primary')} onClick={beginCreate}>
              <Plus size={15} />
              {t('sprites.new_sprite')}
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
    <div className={ac(`sprite-token${pending ? ' pending' : ''}`)}>
      {channel && <span className={ac('sprite-token-channel')}>{channel}</span>}
      <span className={ac('sprite-token-body')}>
        <code className={ac('sprite-token-address')} title={tooltip || participantId}>
          {address}
        </code>
        {meta}
      </span>
      <span className={ac('sprite-token-actions')}>{actions}</span>
    </div>
  )
}

/** Copy the complete address even though the token only shows a truncated form. */
function CopyParticipantButton({ value, onError }: { value: string; onError: () => void }) {
  const { t } = useAdminI18n()
  return (
    <CopyButton
      value={value}
      iconOnly
      variant="ghost"
      className={ac('sprite-token-icon')}
      label={t('sprites.copy_address')}
      copiedLabel={t('common.copied')}
      failedLabel={t('sprites.copy_failed')}
      onError={onError}
    />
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
  const { t } = useAdminI18n()
  const [palacePick, setPalacePick] = useState('')
  const [participantPick, setParticipantPick] = useState('')
  const [participantWarning, setParticipantWarning] = useState('')
  const set = (patch: Partial<SpriteCreateDraft>) => onChange({ ...draft, ...patch })

  const providerOptions = useMemo(
    () => [
      {
        value: '',
        label: sources.activeProvider
          ? t('sprites.leave_empty_to_inherit_the_main_line_provider', {
              provider: sources.activeProvider,
            })
          : t('sprites.leave_empty_to_inherit_the_main_line'),
      },
      ...sources.providers.map((name) => ({ value: name, label: name })),
    ],
    [sources.activeProvider, sources.providers, t],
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
      setParticipantWarning(t('sprites.enter_a_valid_external_participant_control'))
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
      className={ac('sprite-create')}
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <header className={ac('sprite-create-head')}>
        <span className={ac('sprite-create-mark')}>
          <Sparkles size={18} />
        </span>
        <div>
          <h3>{t('sprites.new_sprite')}</h3>
          <p>{t('sprites.name_it_as_seriously_as_a_real_living_being_it')}</p>
        </div>
      </header>
      <div className={ac('field-grid')}>
        <label className={ac('field')}>
          <span>{t('sprites.name')}</span>
          <Input
            required
            maxLength={32}
            value={draft.name}
            onChange={(event) => set({ name: event.target.value })}
            placeholder={t('sprites.e_g_athena')}
          />
          <small>{t('sprites.unique_not_the_main_lines_name_and_not_an')}</small>
        </label>
        <label className={ac('field')}>
          <span>{t('common.one_line_responsibility')}</span>
          <Input
            required
            maxLength={200}
            value={draft.role}
            onChange={(event) => set({ role: event.target.value })}
            placeholder={t('sprites.e_g_maintains_repository_health_over_time')}
          />
          <small>{t('sprites.what_it_is_responsible_for_long_term_written')}</small>
        </label>
      </div>

      <DisclosureRow
        className={ac('sprite-create-more')}
        summary={
          <>
            <Settings2 size={15} aria-hidden="true" />
            <span>{t('sprites.more_settings_overlay_model_palaces_workspace')}</span>
            <ChevronDown size={16} aria-hidden="true" />
          </>
        }
      >
        <div className={ac('sprite-create-more-body')}>
          <label className={ac('field')}>
            <span>{t('sprites.overlay')}</span>
            <Textarea
              value={draft.system_prompt_overlay}
              onChange={(event) => set({ system_prompt_overlay: event.target.value })}
              placeholder={t('sprites.placed_first_in_the_prompt_how_it_works_its')}
            />
          </label>

          <div className={ac('field-grid')}>
            <div className={ac('field')}>
              <span className={ac('field-label')}>{t('Provider')}</span>
              <Select
                aria-label={t('sprites.sprite_provider')}
                value={draft.provider}
                onChange={(value) =>
                  set({ provider: value, model: value !== draft.provider ? '' : draft.model })
                }
                options={providerOptions}
              />
            </div>
            <div className={ac('field')}>
              <label className={ac('field-label')} htmlFor="sprite-create-model">
                {t('common.model')}
              </label>
              <EditableCombobox
                id="sprite-create-model"
                value={draft.model}
                options={modelOptions}
                onChange={(value) => set({ model: value })}
                placeholder={t('sprites.leave_empty_to_inherit_the_main_line')}
                emptyMessage={t('sprites.this_provider_has_no_model_catalog_type_the')}
                toggleLabel={t('sprites.show_model_list')}
              />
            </div>
          </div>

          <label className={ac('field')}>
            <span>{t('sprites.working_directory')}</span>
            <Input
              value={draft.workspace_path}
              onChange={(event) => set({ workspace_path: event.target.value })}
              placeholder={t('sprites.leave_empty_to_inherit_the_main_lines_workspace')}
            />
          </label>

          <div className={ac('field')}>
            <span className={ac('field-label')}>{t('sprites.claimed_palaces')}</span>
            <div className={ac('sprite-chip-picker')}>
              {sources.palaces.length > 0 ? (
                <Select
                  aria-label={t('sprites.choose_a_palace_to_claim')}
                  value={palacePick}
                  onChange={addPalace}
                  options={[
                    {
                      value: '',
                      label: availablePalaces.length
                        ? t('sprites.choose_a_palace_to_add')
                        : t('sprites.all_palaces_added'),
                    },
                    ...availablePalaces.map((item) => ({
                      value: item.id,
                      label: item.name ? `${item.name} (${item.id})` : item.id,
                    })),
                  ]}
                />
              ) : (
                <small className={ac('sprite-muted-hint')}>
                  {t('sprites.no_palaces_have_been_created_in_capabilities')}
                </small>
              )}
              {draft.palaces.length > 0 && (
                <div className={ac('sprite-chips')}>
                  {draft.palaces.map((id) => (
                    <Chip
                      key={id}
                      onRemove={() => set({ palaces: draft.palaces.filter((item) => item !== id) })}
                      removeLabel={t('sprites.remove_palace_id', { id })}
                    >
                      <code>{id}</code>
                    </Chip>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className={ac('field')}>
            <label className={ac('field-label')} htmlFor="sprite-create-participant">
              {t('sprites.external_communication_allowlist')}
            </label>
            <div className={ac('sprite-chip-picker')}>
              <div className={ac('sprite-picker-row')}>
                <EditableCombobox
                  id="sprite-create-participant"
                  value={participantPick}
                  options={availableParticipants}
                  onChange={(value) => {
                    setParticipantPick(value)
                    setParticipantWarning('')
                  }}
                  placeholder={t('sprites.choose_an_external_participant_from_contacts_or')}
                  emptyMessage={t('sprites.no_matching_contact_or_recent_channel')}
                  toggleLabel={t('sprites.show_participant_list')}
                />
                <Button
                  variant="outline"
                  type="button"
                  className={ac('ghost')}
                  disabled={!participantPick.trim()}
                  onClick={() => addParticipant()}
                >
                  <Plus size={14} />
                  {t('sprites.add')}
                </Button>
              </div>
              {participantWarning && (
                <small className={ac('sprite-field-error')}>{participantWarning}</small>
              )}
              {draft.authorized_participants.length > 0 && (
                <div className={ac('sprite-token-grid')}>
                  {draft.authorized_participants.map((pid) => (
                    <ParticipantToken
                      key={pid}
                      participantId={pid}
                      actions={
                        <button
                          type="button"
                          className={ac('sprite-token-icon danger')}
                          title={t('sprites.remove_authorized_participant_id', { id: pid })}
                          aria-label={t('sprites.remove_authorized_participant_id', { id: pid })}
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
      </DisclosureRow>

      {error && (
        <NoticeBanner tone="danger" role="alert">
          <TriangleAlert size={16} />
          <span>{error}</span>
        </NoticeBanner>
      )}
      <div className={ac('panel-actions')}>
        <Button
          variant="outline"
          type="button"
          className={ac('ghost')}
          disabled={busy}
          onClick={onCancel}
        >
          {t('common.cancel')}
        </Button>
        <Button
          variant="primary"
          type="submit"
          className={ac('primary')}
          disabled={busy || !draft.name.trim() || !draft.role.trim()}
        >
          <Sparkles size={15} />
          {t(busy ? 'common.creating' : 'sprites.create_sprite')}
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
  const { t } = useAdminI18n()
  const { formatDateTime } = useDateTime()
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
      onFeedback({
        kind: 'success',
        text: t('sprites.name_is_continuing', { name: manifest.name }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({ kind: 'error', text: spriteErrorText(error, t('common.failed_to_continue'), t) })
    } finally {
      setResumeBusy(false)
    }
  }

  const requestConfirm = useConfirm()
  const toggleArchive = () => {
    // Wake keeps its data, so the primary tone fits; archiving stops the sprite.
    const title = archived
      ? t('sprites.wake_sprite_name_it_reloads_in_passive_sleeping', { name: manifest.name })
      : t('sprites.archive_sprite_name_it_stops_hands_every', {
          name: manifest.name,
        })
    void (async () => {
      const ok = await requestConfirm({
        title,
        tone: archived ? 'primary' : 'danger',
        confirmLabel: t(archived ? 'sprites.wake_sprite' : 'sprites.archive_sprite'),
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
        text: t(archived ? 'sprites.woke_sprite_name' : 'sprites.archived_sprite_name', {
          name: manifest.name,
        }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({
        kind: 'error',
        text: spriteErrorText(
          error,
          t(archived ? 'sprites.failed_to_wake' : 'sprites.failed_to_archive'),
          t,
        ),
      })
    } finally {
      setLifecycleBusy(false)
    }
  }

  const identityHref = `/admin/identity?subject=${encodeURIComponent(manifest.id)}`

  return (
    <>
      <header className={ac('person-profile-head sprite-detail-head')}>
        <div className={ac(`sprite-avatar ${status}`)} aria-hidden="true">
          {(manifest.name || '?').trim().slice(0, 1).toUpperCase()}
        </div>
        <div className={ac('sprite-head-copy')}>
          <div className={ac('sprite-title-line')}>
            <h2>{manifest.name}</h2>
            <Tag shape="pill" tone={statusTone(status)}>
              {t(spriteStatusLabel(status))}
            </Tag>
          </div>
          <p className={ac('sprite-role-line')}>
            {manifest.role || t('sprites.no_responsibility_recorded')}
          </p>
          <small className={ac('sprite-meta-line')}>
            {manifest.id}
            {' · '}
            {spriteModelLabel(detail)}
          </small>
        </div>
        <div className={ac('row-actions sprite-head-actions')}>
          {!archived && (
            <a
              className={ac('primary mini sprite-web-chat-link')}
              href={`/?chat=sprite:${encodeURIComponent(manifest.id)}`}
            >
              <MessageSquare size={14} />
              {t('sprites.chat_with_it')}
            </a>
          )}
          <a className={ac('ghost mini')} href={identityHref}>
            <Settings2 size={14} />
            {t('sprites.identity_and_prompt')}
          </a>
          <button
            className={ac(archived ? 'primary mini' : 'danger-outline mini')}
            disabled={lifecycleBusy}
            onClick={() => void toggleArchive()}
          >
            {archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            {t(
              lifecycleBusy
                ? archived
                  ? 'sprites.waking'
                  : 'sprites.archiving'
                : archived
                  ? 'sprites.wake'
                  : 'sprites.archive',
            )}
          </button>
        </div>
      </header>

      {sleeping && (
        <div className={ac('sprite-state-strip sleeping')}>
          <span>{t('sprites.sleeping_with_no_model_calls_a_message_an_alarm')}</span>
          <button
            type="button"
            className={ac('primary mini sprite-state-action')}
            disabled={resumeBusy}
            onClick={() => void resume()}
            title={t('sprites.wake_it_for_another_round_without_sending_a')}
          >
            <Play size={13} />
            {t(resumeBusy ? 'common.continuing' : 'common.continue')}
          </button>
        </div>
      )}
      {archived && manifest.archived_at && (
        <div className={ac('sprite-state-strip archived')}>
          <span>
            {t('sprites.archived_time_its_runtime_and_bubbles_are', {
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
        <NoticeBanner
          tone={noticeTone(feedback.kind)}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          {feedback.kind === 'error' && <TriangleAlert size={15} aria-hidden="true" />}
          <span>{feedback.text}</span>
        </NoticeBanner>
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
  const { t } = useAdminI18n()
  const { formatDateTime } = useDateTime()
  const { manifest, runtime } = detail
  const [grantInput, setGrantInput] = useState('')
  const [authorizeBusy, setAuthorizeBusy] = useState(false)
  const [revokePending, setRevokePending] = useState('')
  const [transferParticipant, setTransferParticipant] = useState('')
  const [transferConversation, setTransferConversation] = useState('')
  const [transferNote, setTransferNote] = useState('')
  const [transferBusy, setTransferBusy] = useState(false)
  const [releaseBusy, setReleaseBusy] = useState('')
  const [manageOpen, setManageOpen] = useState(false)

  useEffect(() => {
    setRevokePending('')
    setManageOpen(false)
  }, [manifest.id])

  const reportCopyError = () => {
    onFeedback({
      kind: 'error',
      text: t('sprites.clipboard_access_failed_copy_the_value_manually'),
    })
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
      onFeedback({ kind: 'error', text: t('sprites.enter_a_valid_external_participant_control') })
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
        text: t('sprites.granted_direct_contact_with_participant', { participant: participantId }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({
        kind: 'error',
        text: spriteErrorText(error, t('sprites.authorization_failed'), t),
      })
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
        text: t('sprites.revoked_participants_direct_communication', {
          participant: participantId,
        }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({
        kind: 'error',
        text: spriteErrorText(error, t('sprites.failed_to_revoke_authorization'), t),
      })
    } finally {
      setAuthorizeBusy(false)
    }
  }

  const transfer = async () => {
    const participantId = spriteParticipantGrant(transferParticipant)
    if (!participantId) {
      onFeedback({ kind: 'error', text: t('sprites.enter_a_valid_external_participant_control') })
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
        text: t('sprites.handed_participant_over_to_name', {
          participant: participantId,
          name: manifest.name,
        }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({ kind: 'error', text: spriteErrorText(error, t('sprites.handover_failed'), t) })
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
        text: t('sprites.took_participant_back_the_main_line_handles_it', {
          participant: binding.participant_id,
        }),
      })
      await onRefresh()
    } catch (error) {
      onFeedback({
        kind: 'error',
        text: spriteErrorText(error, t('sprites.failed_to_take_back_the_conversation'), t),
      })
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
  const identityHref = `/admin/identity?subject=${subjectParam}`
  const overlay = manifest.system_prompt_overlay.trim()
  const grantSummary = archived
    ? t('sprites.archived_changes_to_authorizations_are_saved')
    : manifest.authorized_participants.length
      ? [
          authorizedChannels.join(' · '),
          t('sprites.count_authorization_rules', {
            count: manifest.authorized_participants.length,
          }),
        ]
          .filter(Boolean)
          .join(' · ')
      : t('sprites.main_line_relay_only_no_direct_outbound')

  return (
    <div className={ac('sprite-overview')}>
      <div className={ac('sprite-jump-grid')}>
        <a className={ac('sprite-jump-card')} href={`/admin/identity?subject=${subjectParam}`}>
          <div>
            <b>{t('sprites.identity_and_prompt')}</b>
            <small>
              {manifest.prompt_template
                ? t('sprites.custom_template_edit_name_responsibility_and')
                : t('sprites.default_template_edit_name_responsibility_and')}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
        <a className={ac('sprite-jump-card')} href={`/admin/runtime?subject=${subjectParam}`}>
          <div>
            <b>{t('common.runtime_center')}</b>
            <small>
              {t('sprites.tasks_tasks_triggers_alarms_runtime_log', {
                tasks: runtime.task_count,
                alarms: runtime.alarm_count,
              })}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
        <a className={ac('sprite-jump-card')} href={`/admin/memory?subject=${subjectParam}`}>
          <div>
            <b>{t('common.memory_center')}</b>
            <small>
              {t('sprites.short_term_messages_spine_nodes_active_bubbles', {
                messages: runtime.short_term_messages,
                nodes: runtime.memory_tree_nodes,
                bubbles: activeBubbles,
              })}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
        <a className={ac('sprite-jump-card')} href={`/admin/models?subject=${subjectParam}`}>
          <div>
            <b>{t('sprites.model_settings')}</b>
            <small>
              {t('sprites.currently_model_switch_it_or_inherit_the_main', {
                model: spriteModelLabel(detail),
              })}
            </small>
          </div>
          <ArrowUpRight size={15} aria-hidden="true" />
        </a>
      </div>

      <section className={ac('sprite-card sprite-auth-card')}>
        <header className={ac('sprite-card-head')}>
          <div className={ac('sprite-card-copy')}>
            <div className={ac('sprite-card-title-row')}>
              <h3>{t('sprites.external_communication_authorization')}</h3>
              {manifest.authorized_participants.length > 0 && (
                <Tag shape="pill" tone={'success'} dot>
                  {t('sprites.authorized')}
                </Tag>
              )}
            </div>
            <p className={ac('sprite-card-note')}>{grantSummary}</p>
          </div>
          <button
            type="button"
            className={ac('ghost mini sprite-card-btn')}
            aria-expanded={manageOpen}
            aria-controls={`sprite-manage-${manifest.id}`}
            onClick={() => setManageOpen((open) => !open)}
          >
            {t('sprites.manage_authorization')}
          </button>
        </header>
        {manageOpen && (
          <div className={ac('sprite-manage-panel')} id={`sprite-manage-${manifest.id}`}>
            <section className={ac('sprite-section')}>
              <header className={ac('sprite-section-head')}>
                <span className={ac('sprite-section-mark')}>
                  <ShieldCheck size={15} />
                </span>
                <div>
                  <h4>
                    {t('sprites.external_communication_allowlist')}
                    {manifest.authorized_participants.length > 0 && (
                      <span className={ac('sprite-section-count')}>
                        {manifest.authorized_participants.length}
                      </span>
                    )}
                  </h4>
                  <small>{t('sprites.foreground_direct_chat_is_not_limited_by_this')}</small>
                </div>
              </header>
              <form
                className={ac('sprite-authorize-form')}
                onSubmit={(event) => {
                  event.preventDefault()
                  void grant()
                }}
              >
                <div className={ac('field')}>
                  <EditableCombobox
                    id={`sprite-auth-${manifest.id}`}
                    value={grantInput}
                    options={grantOptions}
                    onChange={setGrantInput}
                    placeholder={t('sprites.choose_from_contacts_or_type_e_g_wecom_group')}
                    emptyMessage={t('sprites.no_matching_contact_type_the_external_address')}
                    toggleLabel={t('sprites.show_external_participants')}
                  />
                </div>
                <Button
                  variant="primary"
                  type="submit"
                  className={ac('primary')}
                  disabled={authorizeBusy || !grantInput.trim()}
                >
                  <Plus size={14} />
                  {t(authorizeBusy ? 'sprites.working' : 'sprites.grant')}
                </Button>
              </form>
              {manifest.authorized_participants.length ? (
                <div className={ac('sprite-token-grid')}>
                  {manifest.authorized_participants.map((participantId) => {
                    const confirming = revokePending === participantId
                    return (
                      <ParticipantToken
                        key={participantId}
                        participantId={participantId}
                        pending={confirming}
                        meta={
                          confirming ? (
                            <small className={ac('sprite-token-warning')}>
                              {t('sprites.after_revoking_it_no_longer_replies_to_this')}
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
                                className={ac('ghost mini')}
                                disabled={authorizeBusy}
                                onClick={() => setRevokePending('')}
                              >
                                {t('common.cancel')}
                              </Button>
                              <Button
                                variant="danger"
                                size="sm"
                                type="button"
                                className={ac('danger-outline mini')}
                                disabled={authorizeBusy}
                                onClick={() => void revoke(participantId)}
                              >
                                {t('sprites.confirm_revoke')}
                              </Button>
                            </>
                          ) : (
                            <>
                              <CopyParticipantButton
                                value={participantId}
                                onError={reportCopyError}
                              />
                              <button
                                type="button"
                                className={ac('sprite-token-icon danger')}
                                disabled={authorizeBusy}
                                title={t('sprites.revoke_authorization')}
                                aria-label={t('sprites.revoke_authorization_for_participant', {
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
                <p className={ac('sprite-empty')}>
                  {t('sprites.main_line_relay_only_no_direct_outbound')}
                </p>
              )}
            </section>

            <section className={ac('sprite-section')}>
              <header className={ac('sprite-section-head')}>
                <span className={ac('sprite-section-mark')}>
                  <MessageSquare size={15} />
                </span>
                <div>
                  <h4>
                    {t('sprites.handed_over_conversations')}
                    {manifest.bound_participants.length > 0 && (
                      <span className={ac('sprite-section-count')}>
                        {manifest.bound_participants.length}
                      </span>
                    )}
                  </h4>
                  <small>
                    {t(
                      archived
                        ? 'sprites.archived_all_handed_over_conversations_returned'
                        : 'sprites.name_answers_these_participants_directly_a',
                      { name: manifest.name },
                    )}
                  </small>
                </div>
              </header>
              {manifest.bound_participants.length ? (
                <div className={ac('sprite-token-grid')}>
                  {manifest.bound_participants.map((binding) => {
                    const key = `${binding.participant_id}|${binding.conversation_id || ''}`
                    const tooltip = binding.bound_at
                      ? `${binding.participant_id}\n${t('sprites.handed_over_time', { time: formatDateTime(binding.bound_at) })}`
                      : binding.participant_id
                    return (
                      <ParticipantToken
                        key={key}
                        participantId={binding.participant_id}
                        tooltip={tooltip}
                        meta={
                          binding.conversation_id ? (
                            <small className={ac('sprite-token-meta')}>
                              <span>{t('common.conversation')}</span>
                              <code title={binding.conversation_id}>{binding.conversation_id}</code>
                            </small>
                          ) : (
                            <small className={ac('sprite-token-meta')}>
                              {t('sprites.all_conversations')}
                            </small>
                          )
                        }
                        actions={
                          <>
                            <CopyParticipantButton
                              value={binding.participant_id}
                              onError={reportCopyError}
                            />
                            <button
                              type="button"
                              className={ac('ghost mini sprite-token-release')}
                              disabled={releaseBusy === key}
                              onClick={() => void release(binding)}
                            >
                              <Undo2 size={12} />
                              {t(
                                releaseBusy === key
                                  ? 'sprites.taking_back'
                                  : 'sprites.return_to_main_line',
                              )}
                            </button>
                          </>
                        }
                      />
                    )
                  })}
                </div>
              ) : (
                <p className={ac('sprite-empty')}>
                  {t('sprites.no_conversations_have_been_handed_over_yet')}
                </p>
              )}
              {!archived && (
                <form
                  className={ac('sprite-transfer-form')}
                  onSubmit={(event) => {
                    event.preventDefault()
                    void transfer()
                  }}
                >
                  <div className={ac('sprite-transfer-head')}>
                    <b>{t('sprites.hand_over_a_new_conversation')}</b>
                  </div>
                  <div className={ac('field')}>
                    <label
                      className={ac('field-label')}
                      htmlFor={`sprite-transfer-pid-${manifest.id}`}
                    >
                      {t('sprites.participant')}
                    </label>
                    <EditableCombobox
                      id={`sprite-transfer-pid-${manifest.id}`}
                      value={transferParticipant}
                      options={transferOptions}
                      onChange={handleTransferParticipantChange}
                      placeholder={t('sprites.choose_or_type_an_external_address')}
                      emptyMessage={t('sprites.no_matching_contact_type_the_external_address')}
                      toggleLabel={t('sprites.show_participants')}
                    />
                  </div>
                  <label className={ac('field')}>
                    <span>{t('common.conversation_id_optional')}</span>
                    <Input
                      value={transferConversation}
                      onChange={(event) => setTransferConversation(event.target.value)}
                      placeholder={t('sprites.leave_empty_to_take_over_all_conversations')}
                    />
                  </label>
                  <label className={ac('field sprite-transfer-note')}>
                    <span>{t('sprites.handover_note_optional')}</span>
                    <Input
                      value={transferNote}
                      onChange={(event) => setTransferNote(event.target.value)}
                      placeholder={t('sprites.tell_the_sprite_what_the_participant_is_asking')}
                    />
                  </label>
                  <div className={ac('sprite-transfer-actions')}>
                    <Button
                      variant="primary"
                      type="submit"
                      className={ac('primary')}
                      disabled={transferBusy || !transferParticipant.trim()}
                    >
                      <Send size={14} />
                      {t(transferBusy ? 'sprites.handing_over' : 'sprites.hand_over_to_it')}
                    </Button>
                  </div>
                </form>
              )}
            </section>
          </div>
        )}
      </section>

      {overlay && (
        <section className={ac('sprite-card sprite-overlay-card')}>
          <header className={ac('sprite-card-head')}>
            <div className={ac('sprite-card-copy')}>
              <div className={ac('sprite-card-title-row')}>
                <h3>{t('sprites.prompt_overlay_preview')}</h3>
              </div>
            </div>
            <a className={ac('ghost mini sprite-card-btn')} href={identityHref}>
              {t('common.edit')}
            </a>
          </header>
          <pre className={ac('sprite-overlay-code')}>{manifest.system_prompt_overlay}</pre>
        </section>
      )}

      <DisclosureRow
        className={ac('sprite-facts-details')}
        summary={
          <>
            <span>{t('common.details')}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </>
        }
      >
        <KeyValueList
          className={ac('sprite-facts')}
          layout="cards"
          entries={[
            { id: 'model', term: t('common.model'), value: spriteModelLabel(detail) },
            {
              id: 'palaces',
              term: t('sprites.claimed_palaces'),
              value: manifest.palaces.length
                ? manifest.palaces.join(', ')
                : t('sprites.unspecified'),
            },
            {
              id: 'workspace',
              term: t('sprites.working_directory'),
              value: <code>{manifest.workspace_path || t('sprites.inherits_the_main_line')}</code>,
            },
            {
              id: 'created',
              term: t('sprites.created'),
              value: formatDateTime(manifest.created_at),
            },
            ...(manifest.name_meaning.trim()
              ? [
                  {
                    id: 'name',
                    className: ac('sprite-fact-wide'),
                    term: t('sprites.name_meaning'),
                    value: manifest.name_meaning,
                    valueClassName: 'sprite-name-meaning',
                  },
                ]
              : []),
          ]}
        />
      </DisclosureRow>
    </div>
  )
}
