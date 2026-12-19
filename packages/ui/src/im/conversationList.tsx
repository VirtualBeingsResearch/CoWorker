import { Avatar, Button, EmptyState, LoadingState, SearchField } from '../primitives/index.js'
import { roomClass } from './rooms/classes.js'
import { MasterDetailPane } from '../patterns/index.js'
import { useId, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { ConversationRowControls, type ConversationActions } from './conversationActions.js'
import {
  conversationSections,
  isRoomConversation,
  matchesConversation,
  type ConversationKind,
  type ConversationRow,
} from './model.js'
import {
  ChevronDown,
  ChevronUp,
  Grid,
  Inbox,
  Plus,
  Shield,
  Space,
  Speaker,
  Topic,
} from '../icons/index.js'
import type { Translate } from './model.js'

export type SecondaryPane = 'inbox' | 'create' | 'pairing' | 'workbench'
const paneLabels = {
  inbox: 'rooms.inbox',
  create: 'rooms.create',
  pairing: 'conversations.nodes',
  workbench: 'nav.workbench',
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
    return <Avatar name={title} id={id ?? title} size={size} />
  return (
    <span className={roomClass('cwi-avatar cwi-avatar-space')} aria-hidden="true">
      {kindSymbols.space}
    </span>
  )
}

const spaceChildSections = [
  { key: 'groups', kinds: ['group'] },
  { key: 'channels', kinds: ['channel'] },
  { key: 'voice', kinds: ['voice'] },
] as const

export function ConversationList({
  rows,
  selected,
  pane,
  query,
  setQuery,
  select,
  actions,
  setPane,
  inboxCount,
  pendingReviews,
  refreshing,
  loading,
  onboarding,
  onRefresh,
  notices,
  callRoomKey,
  callMembers,
  openSpace,
  searchRef,
  t,
  locale,
}: {
  rows: readonly ConversationRow[]
  selected: string
  pane: SecondaryPane | undefined
  query: string
  setQuery: (query: string) => void
  select: (key: string) => void
  actions: ConversationActions
  setPane: (pane: SecondaryPane) => void
  inboxCount: number
  pendingReviews: number
  refreshing: boolean
  loading: boolean
  onboarding: boolean
  onRefresh: () => void
  notices: ReactNode
  callRoomKey?: string
  callMembers?: ReactNode
  /** Opens the collaboration space this panel's conversations are beside. Absent where there is none. */
  openSpace?: () => void
  searchRef: RefObject<HTMLInputElement | null>
  t: Translate
  locale: string
}) {
  const id = useId()
  const [expanded, setExpanded] = useState<string>()
  const [collapsedSpaces, setCollapsedSpaces] = useState<ReadonlySet<string>>(() => new Set())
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
      setFeedback(t(value ? 'conversations.muted' : 'conversations.unmute'))
    },
    read(row) {
      actions.read(row)
      setFeedback(t('conversations.markedRead'))
    },
  }
  const searching = Boolean(query.trim())
  const sections = conversationSections(rows, (row) =>
    matchesConversation(row, query, kindLabel(t, row.kind)),
  )
  const hasMatches = sections.direct.length + sections.spaces.length + sections.rooms.length > 0
  const format = useMemo(() => {
    const formatter = (options: Intl.DateTimeFormatOptions) => {
      try {
        return new Intl.DateTimeFormat(locale, options)
      } catch {
        return new Intl.DateTimeFormat(undefined, options)
      }
    }
    return {
      time: formatter({ timeStyle: 'short' }),
      date: formatter({ month: 'short', day: 'numeric' }),
    }
  }, [locale])
  const today = new Date().toDateString()
  function renderFeatureRow(entry: SecondaryPane, icon: ReactNode, badge?: number) {
    return (
      <button
        type="button"
        className={roomClass('cwi-feature-row')}
        aria-current={pane === entry ? 'page' : undefined}
        onClick={() => setPane(entry)}
      >
        <span className={roomClass('cwi-feature-icon')} aria-hidden="true">
          {icon}
        </span>
        <span className={roomClass('cwi-feature-label')}>{t(paneLabels[entry])}</span>
        {badge ? (
          <span
            className={roomClass('cwi-count-badge')}
            aria-label={t('workbench.commands.reviewCount', { count: badge })}
          >
            {badge}
          </span>
        ) : undefined}
      </button>
    )
  }
  function renderRow(row: ConversationRow, spaceChildren?: readonly ConversationRow[]) {
    const nestedId = `${id}-${encodeURIComponent(row.key)}`
    const hasChildren = Boolean(spaceChildren?.length)
    const isExpanded = hasChildren && (searching || !collapsedSpaces.has(row.key))
    const childUnread =
      !isExpanded &&
      spaceChildren?.some((child) => child.roomNotice || (child.unread && !child.muted))
    const activeCall = row.key === callRoomKey
    const eviction =
      isRoomConversation(row) &&
      row.room.role === 'owner' &&
      row.room.eviction_at !== undefined &&
      !row.room.archived
    const notices = [
      eviction && t('rooms.eviction.title'),
      row.roomNotice && t('rooms.inbox.roomUnread'),
    ].filter(Boolean)
    const metadata = [
      kindLabel(t, row.kind),
      row.subtitle !== row.title && row.subtitle,
      row.kind === 'room-dm' && `${row.scope.actorId}@${row.scope.peerNodeId}`,
      row.kind === 'room-dm' && row.scope.hostNodeId,
      row.pinned && t('conversations.pinned'),
      row.muted && t('conversations.muted'),
    ]
      .filter(Boolean)
      .join(' · ')
    const preview = row.state ? `${row.state} · ${row.preview}` : row.preview
    const date = row.time === undefined ? undefined : new Date(row.time)
    const time = date && Number.isFinite(date.getTime()) ? date : undefined
    const plainRoom = row.kind !== 'space' && row.kind !== 'direct' && row.kind !== 'room-dm'
    const spaceSubtitle = isRoomConversation(row) ? row.room.host_node_id : undefined
    return (
      <ConversationRowControls
        key={row.key}
        row={row}
        open={expanded === row.key}
        toggle={(open) =>
          setExpanded((key) => (open ? row.key : key === row.key ? undefined : key))
        }
        select={() => select(row.key)}
        restoreFocus={() => searchRef.current?.focus()}
        actions={withFeedback}
        metadata={metadata}
        t={t}
        trailing={
          hasChildren ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={roomClass('cwi-space-toggle')}
              data-current-child={
                (!pane && !isExpanded && spaceChildren?.some((child) => child.key === selected)) ||
                undefined
              }
              aria-expanded={isExpanded}
              aria-controls={nestedId}
              aria-label={t('conversations.spaceChildren', { name: row.title })}
              disabled={searching}
              onClick={() =>
                setCollapsedSpaces((previous) => {
                  const next = new Set(previous)
                  if (!next.delete(row.key)) next.add(row.key)
                  return next
                })
              }
            >
              {isExpanded ? <ChevronUp /> : <ChevronDown />}
            </Button>
          ) : undefined
        }
        nested={
          hasChildren ? (
            <ul
              className={roomClass('cwi-list cwi-space-children')}
              data-cw-space-children=""
              id={nestedId}
              hidden={!isExpanded}
            >
              {isExpanded &&
                spaceChildSections.map(({ key, kinds }) => {
                  const groupRows = (spaceChildren ?? []).filter((child) =>
                    (kinds as readonly string[]).includes(child.kind),
                  )
                  if (!groupRows.length) return null
                  const sectionId = `${nestedId}-${key}`
                  return (
                    <li key={key} className={roomClass('cwi-space-section')}>
                      <div className={roomClass('cwi-section-head')} id={sectionId}>
                        <span className={roomClass('cwi-section-title')}>
                          {t(`conversations.sections.${key}`)}
                        </span>
                        <button
                          type="button"
                          className={roomClass('cwi-section-add')}
                          aria-label={t('rooms.create')}
                          onClick={() => setPane('create')}
                        >
                          <Plus />
                        </button>
                      </div>
                      <ul className={roomClass('cwi-list')} aria-labelledby={sectionId}>
                        {groupRows.map((child) => renderRow(child))}
                      </ul>
                    </li>
                  )
                })}
            </ul>
          ) : activeCall ? (
            callMembers
          ) : undefined
        }
      >
        <button
          className={roomClass('cwi-row-button')}
          data-kind={row.kind}
          data-plain={plainRoom || undefined}
          data-space-card={row.kind === 'space' || undefined}
          data-active-call={activeCall || undefined}
          type="button"
          aria-current={!pane && selected === row.key ? 'page' : undefined}
          onClick={() => select(row.key)}
        >
          <ConversationAvatar kind={row.kind} title={row.title} id={row.key} size={24} />
          <span className={roomClass('cwi-row-body')}>
            <span className={roomClass('cwi-row-title')}>
              <bdi className={roomClass('cwi-ellipsize')} title={`${row.title} · ${metadata}`}>
                {row.title}
              </bdi>
              {row.pinned && (
                <span
                  className={roomClass('cwi-pin-mark')}
                  aria-hidden="true"
                  title={t('conversations.pinned')}
                >
                  ◆
                </span>
              )}
              {time && !plainRoom && (
                <time className={roomClass('cwi-ellipsize')} dateTime={time.toISOString()}>
                  {(time.toDateString() === today ? format.time : format.date).format(time)}
                </time>
              )}
              {row.unread && (
                <span
                  className={roomClass(row.muted ? 'cwi-dot cwi-dot-muted' : 'cwi-dot')}
                  role="img"
                  aria-label={t('conversations.unread')}
                  title={t('conversations.unread')}
                />
              )}
              {childUnread && (
                <span
                  className={roomClass('cwi-dot')}
                  role="img"
                  aria-label={t('conversations.childUnread')}
                  title={t('conversations.childUnread')}
                />
              )}
              {notices.length > 0 && (
                <span
                  className={roomClass('cwi-notice-mark')}
                  role="img"
                  aria-label={notices.join(' · ')}
                  title={notices.join(' · ')}
                >
                  !
                </span>
              )}
            </span>
            {row.kind === 'space' ? (
              spaceSubtitle && (
                <span className={roomClass('cwi-space-host cwi-ellipsize')}>
                  <bdi>{spaceSubtitle}</bdi>
                </span>
              )
            ) : (
              <>
                <span className={roomClass('cwi-row-metadata')}>{metadata}</span>
                {!plainRoom && (
                  <span className={roomClass('cwi-row-preview')}>
                    {row.kind === 'room-dm' && (
                      <bdi
                        className={roomClass('cwi-preview-scope cwi-ellipsize')}
                        aria-hidden="true"
                      >
                        {row.subtitle}
                      </bdi>
                    )}
                    <span
                      className={roomClass('cwi-preview cwi-ellipsize')}
                      dir="auto"
                      title={preview}
                    >
                      {row.state && (
                        <span className={roomClass('cwi-row-state')}>{row.state} · </span>
                      )}
                      {row.preview}
                    </span>
                  </span>
                )}
              </>
            )}
          </span>
        </button>
      </ConversationRowControls>
    )
  }

  function renderSection(key: 'direct' | 'spaces' | 'rooms', items: ReactNode[]) {
    if (!items.length) return null
    const heading = `${id}-${key}`
    return (
      <section className={roomClass('cwi-list-section')} aria-labelledby={heading}>
        <h2 id={heading}>{t(`conversations.sections.${key}`)}</h2>
        <ul className={roomClass('cwi-list')}>{items}</ul>
      </section>
    )
  }

  return (
    <MasterDetailPane
      as="aside"
      className={roomClass('cwi-list-pane')}
      aria-label={t('conversations.title')}
    >
      <header className={roomClass('cwi-list-head')}>
        <div className={roomClass('cwi-list-title')}>
          <h1 tabIndex={-1}>{t('conversations.title')}</h1>
          <div className={roomClass('cwi-title-actions')}>
            <Button
              variant="outline"
              size="sm"
              className={roomClass('cwi-action')}
              onClick={onRefresh}
              disabled={refreshing}
            >
              {t(refreshing ? 'refreshing' : 'refresh')}
            </Button>
          </div>
        </div>
        <SearchField
          ref={searchRef}
          className={roomClass('cwi-search')}
          autoComplete="off"
          aria-label={t('conversations.search')}
          placeholder={t('conversations.search')}
          value={query}
          onChange={setQuery}
        />
        {notices}
        <p className={roomClass('cwi-feedback cwim-muted')} role="status">
          {feedback}
        </p>
      </header>
      <nav className={roomClass('cwi-list-scroll')} aria-label={t('conversations.title')}>
        <ul className={roomClass('cwi-list cwi-inbox-list')}>
          <li>
            <button
              type="button"
              className={roomClass('cwi-row-button')}
              data-kind="inbox"
              aria-current={pane === 'inbox' ? 'page' : undefined}
              onClick={() => setPane('inbox')}
            >
              <span className={roomClass('cwi-avatar cwi-avatar-room')} aria-hidden="true">
                <Inbox />
              </span>
              <span className={roomClass('cwi-row-body')}>
                <span className={roomClass('cwi-row-title')}>
                  <bdi className={roomClass('cwi-ellipsize')}>{t('rooms.inbox')}</bdi>
                  {inboxCount > 0 && (
                    <span
                      className={roomClass('cwi-count-badge')}
                      aria-label={t('rooms.inboxCount', { count: inboxCount })}
                    >
                      {inboxCount}
                    </span>
                  )}
                </span>
              </span>
            </button>
          </li>
        </ul>
        {hasMatches ? (
          <>
            {renderSection(
              'direct',
              sections.direct.map((row) => renderRow(row)),
            )}
            {renderSection(
              'spaces',
              sections.spaces.map(({ row, children }) => renderRow(row, children)),
            )}
            {renderSection(
              'rooms',
              sections.rooms.map((row) => renderRow(row)),
            )}
          </>
        ) : (
          <div className={roomClass('cwi-list-empty')}>
            {loading ? (
              <LoadingState message={t('loading')} />
            ) : (
              <EmptyState
                announce
                message={t(query.trim() ? 'conversations.noMatches' : 'conversations.none')}
              />
            )}
            {onboarding && !query.trim() && (
              <Button variant="primary" onClick={() => setPane('pairing')}>
                {t('conversations.onboard')}
              </Button>
            )}
          </div>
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
          {renderFeatureRow('pairing', <Shield />)}
          {renderFeatureRow('create', <Plus />)}
          {renderFeatureRow('workbench', <Grid />, pendingReviews)}
        </nav>
      </footer>
    </MasterDetailPane>
  )
}
