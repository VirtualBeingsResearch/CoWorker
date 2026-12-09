import { Button, EmptyState, LoadingState, SearchField } from '@coworker/ui/primitives'
import { MasterDetailPane } from '@coworker/ui/patterns'
import { useId, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { ConversationRowControls, type ConversationActions } from './conversationActions.js'
import {
  conversationSections,
  isRoomConversation,
  matchesConversation,
  type ConversationKind,
  type ConversationRow,
} from './conversations.js'
import type { Translate } from './index.js'

export type SecondaryPane = 'inbox' | 'create' | 'pairing' | 'workbench'
const paneLabels = {
  inbox: 'rooms.inbox',
  create: 'rooms.create',
  pairing: 'nav.pairing',
  workbench: 'nav.workbench',
} as const

export function kindLabel(t: Translate, kind: ConversationKind) {
  if (kind === 'direct') return t('conversations.direct')
  if (kind === 'room-dm') return t('rooms.dm.tab')
  return t(`rooms.kind.${kind}`)
}

const kindSymbols = { group: '◉', channel: '#', voice: '♪', space: '▦' } as const

export function ConversationAvatar({ kind, title }: Pick<ConversationRow, 'kind' | 'title'>) {
  const privateChat = kind === 'direct' || kind === 'room-dm'
  const symbol = privateChat
    ? (Array.from(title.trim())[0]?.toUpperCase() ?? '•')
    : kindSymbols[kind]
  return (
    <span className={`cwi-avatar cwi-avatar-${privateChat ? 'direct' : kind}`} aria-hidden="true">
      {symbol}
    </span>
  )
}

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
  searchRef: RefObject<HTMLInputElement>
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
  function renderPaneButton(entry: SecondaryPane) {
    return (
      <Button
        variant={entry === 'create' && pane !== entry ? 'primary' : 'ghost'}
        size="sm"
        className="cwi-action"

        aria-current={pane === entry ? 'page' : undefined}
        onClick={() => setPane(entry)}
      >
        {entry === 'create' && <span aria-hidden="true">+</span>}
        {entry === 'inbox' && inboxCount
          ? t('rooms.inboxCount', { count: inboxCount })
          : entry === 'workbench' && pendingReviews
            ? t('workbench.commands.reviewCount', { count: pendingReviews })
            : t(paneLabels[entry])}
      </Button>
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
        nested={
          hasChildren ? (
            <ul className="cwi-list cwi-space-children" id={nestedId} hidden={!isExpanded}>
              {isExpanded && spaceChildren?.map((child) => renderRow(child))}
            </ul>
          ) : activeCall ? (
            callMembers
          ) : undefined
        }
      >
        {hasChildren && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="cwi-space-toggle"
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
            <span aria-hidden="true" />
          </Button>
        )}
        <button
          className="cwi-row-button"
          data-kind={row.kind}
          data-active-call={activeCall || undefined}
          type="button"
          aria-current={!pane && selected === row.key ? 'page' : undefined}
          onClick={() => select(row.key)}
        >
          <ConversationAvatar {...row} />
          <span className="cwi-row-body">
            <span className="cwi-row-title">
              <bdi className="cwi-ellipsize" title={`${row.title} · ${metadata}`}>
                {row.title}
              </bdi>
              {row.pinned && (
                <span className="cwi-pin-mark" aria-hidden="true" title={t('conversations.pinned')}>
                  ◆
                </span>
              )}
              {time && row.kind !== 'space' && (
                <time className="cwi-ellipsize" dateTime={time.toISOString()}>
                  {(time.toDateString() === today ? format.time : format.date).format(time)}
                </time>
              )}
              {row.unread && (
                <span
                  className={row.muted ? 'cwi-dot cwi-dot-muted' : 'cwi-dot'}
                  role="img"
                  aria-label={t('conversations.unread')}
                  title={t('conversations.unread')}
                />
              )}
              {childUnread && (
                <span
                  className="cwi-dot"
                  role="img"
                  aria-label={t('conversations.childUnread')}
                  title={t('conversations.childUnread')}
                />
              )}
              {notices.length > 0 && (
                <span
                  className="cwi-notice-mark"
                  role="img"
                  aria-label={notices.join(' · ')}
                  title={notices.join(' · ')}
                >
                  !
                </span>
              )}
            </span>
            <span className="cwi-row-metadata">{metadata}</span>
            {row.kind !== 'space' && (
              <span className="cwi-row-preview">
                {row.kind === 'room-dm' && (
                  <bdi className="cwi-preview-scope cwi-ellipsize" aria-hidden="true">
                    {row.subtitle}
                  </bdi>
                )}
                <span className="cwi-preview cwi-ellipsize" dir="auto" title={preview}>
                  {row.state && <span className="cwi-row-state">{row.state} · </span>}
                  {row.preview}
                </span>
              </span>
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
      <section className="cwi-list-section" aria-labelledby={heading}>
        <h2 id={heading}>{t(`conversations.sections.${key}`)}</h2>
        <ul className="cwi-list">{items}</ul>
      </section>
    )
  }

  return (
    <MasterDetailPane as="aside" className="cwi-list-pane" aria-label={t('conversations.title')}>
      <header className="cwi-list-head">
        <div className="cwi-list-title">
          <h1 tabIndex={-1}>{t('conversations.title')}</h1>
          <div className="cwi-title-actions">
            {renderPaneButton('create')}
            <Button
              variant="outline"
              size="sm"
              className="cwi-action"
              onClick={onRefresh}
              disabled={refreshing}
            >
              {t(refreshing ? 'refreshing' : 'refresh')}
            </Button>
          </div>
        </div>
        <SearchField
          ref={searchRef}
          className="cwi-search"
          autoComplete="off"
          aria-label={t('conversations.search')}
          placeholder={t('conversations.search')}
          value={query}
          onChange={setQuery}
        />
        <nav className="cwi-actions cwi-primary-tools" aria-label={t('conversations.tools')}>
          {renderPaneButton('inbox')}
        </nav>
        {notices}
        <p className="cwi-feedback cwim-muted" role="status">
          {feedback}
        </p>
      </header>
      <nav className="cwi-list-scroll" aria-label={t('conversations.title')}>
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
          <div className="cwi-list-empty">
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
      <footer className="cwi-list-footer">
        <nav className="cwi-actions" aria-label={t('settings.tools')}>
          {renderPaneButton('pairing')}
          {renderPaneButton('workbench')}
        </nav>
      </footer>
    </MasterDetailPane>
  )
}
