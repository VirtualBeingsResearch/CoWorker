import {
  Avatar,
  Button,
  EmptyState,
  IconButton,
  LoadingState,
  SearchField,
  Spinner,
} from '../primitives/index.js'
import { roomClass } from './rooms/classes.js'
import { MasterDetailPane } from '../patterns/index.js'
import { useId, useState, type ReactNode, type RefObject } from 'react'
import { ConversationRowControls, type ConversationActions } from './conversationActions.js'
import {
  PERSONAL_SPACE_ID,
  isRoomConversation,
  spaceContextSections,
  type ConversationKind,
  type ConversationRow,
  type SearchConversationHit,
  type SpaceContextId,
  type SpaceConversationRow,
  type Translate,
} from './model.js'
import { SpaceSwitcher } from './spaceSwitcher.js'
import type { RoomKind, RoomView } from './rooms/types.js'
import { Inbox, Plus, Retry, Settings, Shield, Space, Speaker, Topic } from '../icons/index.js'

export type SecondaryPane = 'inbox' | 'create' | 'pairing'
export type CreateRoomPreset = { kind?: RoomKind; parentSpace?: RoomView }

const paneLabels = {
  inbox: 'rooms.inbox',
  create: 'rooms.create',
  pairing: 'conversations.nodes',
} as const

export function kindLabel(t: Translate, kind: ConversationKind) {
  if (kind === 'direct') return t('conversations.direct')
  if (kind === 'room-dm') return t('rooms.dm.tab')
  return t(`rooms.kind.${kind}`)
}

const kindSymbols = { group: '◉', channel: '#', voice: '♪', space: '▦' } as const

export function ConversationAvatar({
  kind,
  title,
  id,
  size = 24,
}: Pick<ConversationRow, 'kind' | 'title'> & { id?: string; size?: number }) {
  if (kind === 'group')
    return (
      <span className={roomClass('cwi-avatar cwi-avatar-room')} aria-hidden="true">
        <Topic />
      </span>
    )
  if (kind === 'channel')
    return (
      <span className={roomClass('cwi-avatar cwi-avatar-room')} aria-hidden="true">
        📢
      </span>
    )
  if (kind === 'voice')
    return (
      <span className={roomClass('cwi-avatar cwi-avatar-room')} aria-hidden="true">
        <Speaker />
      </span>
    )
  if (kind === 'direct' || kind === 'room-dm')
    return (
      <span className={roomClass('cwi-avatar-slot')} aria-hidden="true">
        <Avatar name={title} id={id ?? title} size={size} />
      </span>
    )
  return (
    <span className={roomClass('cwi-avatar cwi-avatar-space')} aria-hidden="true">
      {kindSymbols.space}
    </span>
  )
}

export function ConversationList({
  rows,
  activeSpace,
  onSelectSpace,
  localNodeId,
  selected,
  pane,
  query,
  setQuery,
  select,
  actions,
  setPane,
  onStartDirect,
  onCreateRoom,
  inboxCount,
  refreshing,
  loading,
  onboarding,
  hasPeers = false,
  onRefresh,
  notices,
  openSpace,
  searchRef,
  t,
}: {
  rows: readonly ConversationRow[]
  activeSpace: SpaceContextId
  onSelectSpace: (spaceId: SpaceContextId) => void
  localNodeId: string
  selected: string
  pane: SecondaryPane | undefined
  query: string
  setQuery: (query: string) => void
  select: (key: string, targetSpace?: SpaceContextId) => void
  actions: ConversationActions
  setPane: (pane: SecondaryPane) => void
  onStartDirect?: () => void
  onCreateRoom: (preset?: CreateRoomPreset) => void
  inboxCount: number
  refreshing: boolean
  loading: boolean
  onboarding: boolean
  hasPeers?: boolean
  onRefresh: () => void
  notices: ReactNode
  /** Opens the collaboration space this panel's conversations are beside. Absent where there is none. */
  openSpace?: () => void
  searchRef: RefObject<HTMLInputElement | null>
  t: Translate
  locale?: string
}) {
  const id = useId()
  const startDirect = onStartDirect ?? (() => setPane('pairing'))
  const [expanded, setExpanded] = useState<string>()
  const [feedback, setFeedback] = useState('')
  const withFeedback: ConversationActions = {
    ...actions,
    saveAlias(row, value) {
      actions.saveAlias(row, value)
      setFeedback(t('conversations.aliasSaved'))
    },
    pin(row, value) {
      actions.pin(row, value)
      setFeedback(t(value ? 'conversations.pinned' : 'conversations.unpin'))
    },
    mute(row, value) {
      actions.mute(row, value)
      // The dot and the next menu label already show the state, so just clear old feedback.
      setFeedback('')
    },
    read(row) {
      actions.read(row)
      setFeedback(t('conversations.markedRead'))
    },
    async remove(row) {
      const removed = await actions.remove(row)
      if (removed) setFeedback(t('conversations.deleted'))
      return removed
    },
  }

  const view = spaceContextSections({
    rows,
    activeSpace,
    query,
    kindLabel: (kind) => kindLabel(t, kind),
  })
  const activeSpaceRow = view.activeSpaceRow
  const isPersonal = view.activeSpace === PERSONAL_SPACE_ID
  const canManageSpace = Boolean(
    activeSpaceRow && !activeSpaceRow.room.archived && activeSpaceRow.room.role !== 'member',
  )
  const hasSearchMatches =
    view.search.direct.length + view.search.spaces.length + view.search.rooms.length > 0
  const hasSpaceItems =
    view.pinned.length +
      view.direct.length +
      view.groups.length +
      view.channels.length +
      view.voice.length >
    0

  function triggerSpaceChildCreate(kind: Exclude<RoomKind, 'space'>) {
    if (!activeSpaceRow) {
      onCreateRoom({ kind })
      return
    }
    if (activeSpaceRow.room.host_node_id === localNodeId) {
      onCreateRoom({ kind, parentSpace: activeSpaceRow.room })
    } else {
      actions.room(activeSpaceRow, 'open')
    }
  }

  function renderFeatureRow(entry: SecondaryPane, icon: ReactNode) {
    const count = entry === 'inbox' ? inboxCount : 0
    return (
      <button
        type="button"
        className={roomClass('cwi-feature-row')}
        data-kind={entry === 'inbox' ? 'inbox' : undefined}
        aria-current={pane === entry ? 'page' : undefined}
        aria-label={count > 0 ? t('rooms.inboxCount', { count }) : undefined}
        onClick={() => (entry === 'create' ? onCreateRoom() : setPane(entry))}
      >
        <span className={roomClass('cwi-feature-icon')} aria-hidden="true">
          {icon}
        </span>
        <span className={roomClass('cwi-feature-label')}>{t(paneLabels[entry])}</span>
        {count > 0 && (
          <span className={roomClass('cwi-count-badge')} aria-hidden="true">
            {count}
          </span>
        )}
      </button>
    )
  }

  function rowNotices(row: ConversationRow) {
    const eviction =
      isRoomConversation(row) &&
      row.room.role === 'owner' &&
      row.room.eviction_at !== undefined &&
      !row.room.archived
    return [
      eviction && t('rooms.eviction.title'),
      row.roomNotice && t('rooms.inbox.roomUnread'),
    ].filter((value): value is string => Boolean(value))
  }

  function rowMetadata(row: ConversationRow, spaceTitle?: string) {
    return [
      kindLabel(t, row.kind),
      spaceTitle,
      row.subtitle !== row.title && row.subtitle,
      row.kind === 'room-dm' && `${row.scope.actorId}@${row.scope.peerNodeId}`,
      row.kind === 'room-dm' && row.scope.hostNodeId,
      row.state,
      row.pinned && t('conversations.pinned'),
      row.muted && t('conversations.muted'),
    ]
      .filter(Boolean)
      .join(' · ')
  }

  function rowInlineContext(row: ConversationRow, spaceTitle?: string): string | undefined {
    if (row.kind === 'room-dm') return `#${row.subtitle}`
    if (row.kind === 'direct' && (row.peer.actors?.length ?? 0) > 1 && row.subtitle !== row.title) {
      return row.subtitle
    }
    if (spaceTitle) return spaceTitle
    if (row.kind === 'space' && view.searching) return row.room.host_node_id
    return undefined
  }

  function renderSpaceOverviewRow(row: SpaceConversationRow) {
    const noticeList = rowNotices(row)
    const metadata = rowMetadata(row)
    const isCurrent = !pane && selected === row.key
    const showUnread = Boolean(row.unread && !row.muted)
    return (
      <div className={roomClass('cwi-space-overview')}>
        <ul className={roomClass('cwi-list')}>
          <ConversationRowControls
            key={row.key}
            row={row}
            open={expanded === row.key}
            toggle={(open) =>
              setExpanded((key) => (open ? row.key : key === row.key ? undefined : key))
            }
            select={() => select(row.key, row.key)}
            restoreFocus={() => searchRef.current?.focus()}
            actions={withFeedback}
            metadata={metadata}
            t={t}
          >
            <button
              className={roomClass('cwi-row-button')}
              data-kind="space"
              data-overview=""
              type="button"
              aria-current={isCurrent ? 'page' : undefined}
              onClick={() => select(row.key, row.key)}
            >
              <span className={roomClass('cwi-avatar cwi-avatar-room')} aria-hidden="true">
                <Settings size={16} />
              </span>
              <span className={roomClass('cwi-row-body')}>
                <span className={roomClass('cwi-row-title')}>
                  <bdi
                    className={roomClass('cwi-ellipsize cwi-row-name')}
                    data-unread={showUnread || undefined}
                    title={`${row.title} · ${metadata}`}
                  >
                    {t('conversations.spaceOverview')}
                  </bdi>
                  {showUnread && (
                    <span
                      className={roomClass('cwi-dot')}
                      role="img"
                      aria-label={t('conversations.unread')}
                      title={t('conversations.unread')}
                    />
                  )}
                  {noticeList.length > 0 && (
                    <span
                      className={roomClass('cwi-notice-mark')}
                      role="img"
                      aria-label={noticeList.join(' · ')}
                      title={noticeList.join(' · ')}
                    >
                      !
                    </span>
                  )}
                </span>
                <span className={roomClass('cwi-row-metadata')}>{metadata}</span>
              </span>
            </button>
          </ConversationRowControls>
        </ul>
      </div>
    )
  }

  function renderRow(
    row: ConversationRow,
    options?: { spaceId?: SpaceContextId; spaceTitle?: string },
  ) {
    const noticeList = rowNotices(row)
    const metadata = rowMetadata(row, options?.spaceTitle)
    const contextTag = rowInlineContext(row, options?.spaceTitle)
    const isCurrent = !pane && selected === row.key
    const showUnread = Boolean(row.unread && !row.muted)
    const tooltip = [row.title, metadata, row.preview].filter(Boolean).join(' · ')
    const targetSpace =
      options?.spaceId === undefined
        ? undefined
        : row.kind === 'direct' && view.isProjectedInSpace(row, view.activeSpace)
          ? view.activeSpace
          : options.spaceId

    return (
      <ConversationRowControls
        key={row.key}
        row={row}
        open={expanded === row.key}
        toggle={(open) =>
          setExpanded((key) => (open ? row.key : key === row.key ? undefined : key))
        }
        select={() => select(row.key, targetSpace)}
        restoreFocus={() => searchRef.current?.focus()}
        actions={withFeedback}
        metadata={metadata}
        t={t}
      >
        <button
          className={roomClass('cwi-row-button')}
          data-kind={row.kind}
          type="button"
          aria-current={isCurrent ? 'page' : undefined}
          onClick={() => select(row.key, targetSpace)}
        >
          <ConversationAvatar kind={row.kind} title={row.title} id={row.key} size={20} />
          <span className={roomClass('cwi-row-body')}>
            <span className={roomClass('cwi-row-title')}>
              <bdi
                className={roomClass('cwi-ellipsize cwi-row-name')}
                data-unread={showUnread || undefined}
                title={tooltip}
              >
                {row.title}
              </bdi>
              {contextTag && (
                <bdi className={roomClass('cwi-row-context cwi-ellipsize')} aria-hidden="true">
                  {contextTag}
                </bdi>
              )}
              {row.state && (
                <span className={roomClass('cwi-row-state-tag')} aria-hidden="true">
                  {row.state}
                </span>
              )}
              {showUnread && (
                <span
                  className={roomClass('cwi-dot')}
                  role="img"
                  aria-label={t('conversations.unread')}
                  title={t('conversations.unread')}
                />
              )}
              {noticeList.length > 0 && (
                <span
                  className={roomClass('cwi-notice-mark')}
                  role="img"
                  aria-label={noticeList.join(' · ')}
                  title={noticeList.join(' · ')}
                >
                  !
                </span>
              )}
            </span>
            <span className={roomClass('cwi-row-metadata')}>{metadata}</span>
          </span>
        </button>
      </ConversationRowControls>
    )
  }

  function renderSection(
    key: string,
    label: string,
    items: ReactNode[],
    add?: { label: string; onClick: () => void },
    options?: { showWhenEmpty?: boolean },
  ) {
    if (!items.length && !options?.showWhenEmpty) return null
    const heading = `${id}-${key}`
    return (
      <section className={roomClass('cwi-list-section')} aria-labelledby={heading}>
        <div className={roomClass('cwi-section-head')}>
          <h2 id={heading} className={roomClass('cwi-section-title')}>
            {label}
          </h2>
          {add && (
            <button
              type="button"
              className={roomClass('cwi-section-add')}
              aria-label={add.label}
              title={add.label}
              onClick={add.onClick}
            >
              <Plus size={14} />
            </button>
          )}
        </div>
        {items.length > 0 && <ul className={roomClass('cwi-list')}>{items}</ul>}
      </section>
    )
  }

  function renderSearchHits(key: string, label: string, hits: readonly SearchConversationHit[]) {
    return renderSection(
      `search-${key}`,
      label,
      hits.map((hit) => renderRow(hit.row, { spaceId: hit.spaceId, spaceTitle: hit.spaceTitle })),
    )
  }

  return (
    <MasterDetailPane
      as="aside"
      className={roomClass('cwi-list-pane')}
      aria-label={t('conversations.title')}
    >
      <header className={roomClass('cwi-list-head')}>
        <h1 className={roomClass('cwi-sr-only')} tabIndex={-1}>
          {t('conversations.title')}
        </h1>
        <SpaceSwitcher
          activeSpace={view.activeSpace}
          personal={view.personal}
          spaces={view.spaces}
          hasOtherUnread={view.hasOtherUnread}
          localNodeId={localNodeId}
          onSelectSpace={onSelectSpace}
          onCreateSpace={() => onCreateRoom({ kind: 'space' })}
          t={t}
        />
        <div className={roomClass('cwi-list-tools')}>
          <SearchField
            ref={searchRef}
            className={roomClass('cwi-search')}
            autoComplete="off"
            aria-label={t('conversations.search')}
            placeholder={t('conversations.search')}
            value={query}
            onChange={setQuery}
          />
          <IconButton
            type="button"
            variant="outline"
            size="sm"
            className={roomClass('cwi-refresh')}
            onClick={onRefresh}
            disabled={refreshing}
            aria-label={t(refreshing ? 'refreshing' : 'refresh')}
            title={t(refreshing ? 'refreshing' : 'refresh')}
            aria-busy={refreshing || undefined}
          >
            {refreshing ? <Spinner label={t('refreshing')} size={14} /> : <Retry />}
          </IconButton>
        </div>
        {notices}
        <p className={roomClass('cwi-feedback cwim-muted')} role="status">
          {feedback}
        </p>
      </header>
      <nav className={roomClass('cwi-list-scroll')} aria-label={t('conversations.title')}>
        {view.searching ? (
          hasSearchMatches ? (
            <>
              {renderSearchHits('direct', t('conversations.sections.direct'), view.search.direct)}
              {renderSearchHits('spaces', t('conversations.sections.spaces'), view.search.spaces)}
              {renderSearchHits(
                'rooms',
                t('conversations.sections.searchRooms'),
                view.search.rooms,
              )}
            </>
          ) : (
            <div className={roomClass('cwi-list-empty')}>
              <EmptyState announce message={t('conversations.noMatches')} />
            </div>
          )
        ) : isPersonal ? (
          hasSpaceItems ? (
            <>
              {renderSection(
                'pinned',
                t('conversations.sections.pinned'),
                view.pinned.map((row) => renderRow(row)),
              )}
              {renderSection(
                'direct',
                t('conversations.sections.direct'),
                view.direct.map((row) => renderRow(row)),
                { label: t('conversations.startDirect'), onClick: startDirect },
                { showWhenEmpty: true },
              )}
              {renderSection(
                'groups',
                t('conversations.sections.standaloneGroups'),
                view.groups.map((row) => renderRow(row)),
                {
                  label: t('conversations.createGroup'),
                  onClick: () => onCreateRoom({ kind: 'group' }),
                },
              )}
              {renderSection(
                'channels',
                t('conversations.sections.channels'),
                view.channels.map((row) => renderRow(row)),
                {
                  label: t('conversations.createChannel'),
                  onClick: () => onCreateRoom({ kind: 'channel' }),
                },
              )}
              {renderSection(
                'voice',
                t('conversations.sections.voice'),
                view.voice.map((row) => renderRow(row)),
                { label: t('rooms.create'), onClick: () => onCreateRoom({ kind: 'voice' }) },
              )}
            </>
          ) : (
            <div className={roomClass('cwi-list-empty')}>
              {loading ? (
                <LoadingState message={t('loading')} />
              ) : (
                <EmptyState announce message={t('conversations.none')} />
              )}
              {!loading &&
                (onboarding ? (
                  <Button variant="primary" onClick={() => setPane('pairing')}>
                    {t('conversations.onboard')}
                  </Button>
                ) : hasPeers ? (
                  <Button variant="primary" onClick={startDirect}>
                    {t('conversations.startDirect')}
                  </Button>
                ) : null)}
            </div>
          )
        ) : (
          activeSpaceRow && (
            <>
              {renderSpaceOverviewRow(activeSpaceRow)}
              {hasSpaceItems ? (
                <>
                  {renderSection(
                    'pinned',
                    t('conversations.sections.pinned'),
                    view.pinned.map((row) => renderRow(row)),
                  )}
                  {renderSection(
                    'groups',
                    t('conversations.sections.groups'),
                    view.groups.map((row) => renderRow(row)),
                    canManageSpace
                      ? {
                          label: t('conversations.createGroup'),
                          onClick: () => triggerSpaceChildCreate('group'),
                        }
                      : undefined,
                  )}
                  {renderSection(
                    'channels',
                    t('conversations.sections.channels'),
                    view.channels.map((row) => renderRow(row)),
                    canManageSpace
                      ? {
                          label: t('conversations.createChannel'),
                          onClick: () => triggerSpaceChildCreate('channel'),
                        }
                      : undefined,
                  )}
                  {renderSection(
                    'voice',
                    t('conversations.sections.voice'),
                    view.voice.map((row) => renderRow(row)),
                    canManageSpace
                      ? {
                          label: t('rooms.create'),
                          onClick: () => triggerSpaceChildCreate('voice'),
                        }
                      : undefined,
                  )}
                  {renderSection(
                    'direct',
                    t('conversations.sections.direct'),
                    view.direct.map((row) => renderRow(row)),
                    {
                      label: t('conversations.startDirect'),
                      onClick: () => actions.room(activeSpaceRow, 'members'),
                    },
                    { showWhenEmpty: true },
                  )}
                </>
              ) : (
                <>
                  <div className={roomClass('cwi-list-empty')}>
                    <EmptyState announce message={t('rooms.space.noRooms')} />
                  </div>
                  {renderSection(
                    'direct',
                    t('conversations.sections.direct'),
                    [],
                    {
                      label: t('conversations.startDirect'),
                      onClick: () => actions.room(activeSpaceRow, 'members'),
                    },
                    { showWhenEmpty: true },
                  )}
                </>
              )}
            </>
          )
        )}
      </nav>
      <footer className={roomClass('cwi-list-footer')}>
        <nav className={roomClass('cwi-feature-rows')} aria-label={t('settings.tools')}>
          {/* The way back to the collaboration space, which has no row of its own to be selected while this panel is. */}
          {openSpace && (
            <button
              type="button"
              className={roomClass('cwi-feature-row')}
              data-cwim-open-space
              onClick={openSpace}
            >
              <span className={roomClass('cwi-feature-icon')} aria-hidden="true">
                <Space />
              </span>
              <span className={roomClass('cwi-feature-label')}>{t('nav.space')}</span>
            </button>
          )}
          {renderFeatureRow('create', <Plus />)}
          {renderFeatureRow('pairing', <Shield />)}
          {renderFeatureRow('inbox', <Inbox />)}
        </nav>
      </footer>
    </MasterDetailPane>
  )
}
