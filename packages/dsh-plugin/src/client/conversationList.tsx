import { useMemo, type ReactNode, type RefObject } from 'react'
import {
  matchesConversation,
  type ConversationKind,
  type ConversationRow,
} from './conversations.js'
import type { Translate } from './index.js'

export type SecondaryPane = 'inbox' | 'create' | 'pairing' | 'workbench'
const panes: SecondaryPane[] = ['inbox', 'create', 'pairing', 'workbench']
const paneLabels = {
  inbox: 'rooms.inbox',
  create: 'rooms.create',
  pairing: 'nav.pairing',
  workbench: 'nav.workbench',
} as const

export function kindLabel(t: Translate, kind: ConversationKind) {
  return t(kind === 'direct' ? 'conversations.direct' : `rooms.kind.${kind}`)
}

const kindSymbols = { group: '◉', channel: '#', voice: '♪', space: '▦' } as const

export function ConversationAvatar({ kind, title }: Pick<ConversationRow, 'kind' | 'title'>) {
  const symbol =
    kind === 'direct' ? (Array.from(title.trim())[0]?.toUpperCase() ?? '•') : kindSymbols[kind]
  return (
    <span className={`cwi-avatar cwi-avatar-${kind}`} aria-hidden="true">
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
  setPane,
  inboxCount,
  refreshing,
  loading,
  onboarding,
  onRefresh,
  notices,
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
  setPane: (pane: SecondaryPane) => void
  inboxCount: number
  refreshing: boolean
  loading: boolean
  onboarding: boolean
  onRefresh: () => void
  notices: ReactNode
  searchRef: RefObject<HTMLInputElement>
  t: Translate
  locale: string
}) {
  const matches = rows.filter((row) => matchesConversation(row, query, kindLabel(t, row.kind)))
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
  return (
    <aside className="cwi-list-pane" aria-label={t('conversations.title')}>
      <header className="cwi-list-head">
        <div className="cwi-list-title">
          <h1>{t('conversations.title')}</h1>
          <button type="button" className="cwi-action" onClick={onRefresh} disabled={refreshing}>
            {t(refreshing ? 'refreshing' : 'refresh')}
          </button>
        </div>
        <input
          ref={searchRef}
          className="cwi-search"
          type="search"
          autoComplete="off"
          aria-label={t('conversations.search')}
          placeholder={t('conversations.search')}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        <nav className="cwi-actions" aria-label={t('conversations.tools')}>
          {panes.map((entry) => (
            <button
              key={entry}
              className="cwi-action"
              type="button"
              aria-current={pane === entry ? 'page' : undefined}
              onClick={() => setPane(entry)}
            >
              {entry === 'inbox' && inboxCount
                ? t('rooms.inboxCount', { count: inboxCount })
                : t(paneLabels[entry])}
            </button>
          ))}
        </nav>
        {notices}
      </header>
      <nav className="cwi-list-scroll" aria-label={t('conversations.title')}>
        {matches.length > 0 ? (
          <ul className="cwi-list">
            {matches.map((row) => (
              <li key={row.key}>
                <button
                  className="cwi-row-button"
                  type="button"
                  aria-current={!pane && selected === row.key ? 'page' : undefined}
                  onClick={() => select(row.key)}
                >
                  <ConversationAvatar {...row} />
                  <span className="cwi-row-body">
                    <span className="cwi-row-title">
                      <bdi className="cwi-ellipsize" title={row.title}>
                        {row.title}
                      </bdi>
                      {row.time !== undefined && Number.isFinite(row.time) && (
                        <time dateTime={new Date(row.time).toISOString()}>
                          {(new Date(row.time).toDateString() === today
                            ? format.time
                            : format.date
                          ).format(row.time)}
                        </time>
                      )}
                    </span>
                    <span className="cwi-row-kind">
                      <span>{kindLabel(t, row.kind)}</span>
                      {row.kind === 'direct' && row.subtitle !== row.title && (
                        <bdi className="cwi-ellipsize">· {row.subtitle}</bdi>
                      )}
                      {(row.unread || row.roomNotice) && (
                        <span
                          className="cwi-dot"
                          role="img"
                          aria-label={t(
                            row.unread ? 'conversations.unread' : 'rooms.inbox.roomUnread',
                          )}
                        />
                      )}
                    </span>
                    <span className="cwi-preview cwi-ellipsize" dir="auto" title={row.preview}>
                      {row.state && <span className="cwi-row-state">{row.state} · </span>}
                      {row.preview}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="cwi-list-empty">
            <p className="cwim-muted" role="status">
              {t(
                loading
                  ? 'loading'
                  : query.trim()
                    ? 'conversations.noMatches'
                    : 'conversations.none',
              )}
            </p>
            {onboarding && !query.trim() && (
              <button
                className="cwim-button cwim-primary"
                type="button"
                onClick={() => setPane('pairing')}
              >
                {t('conversations.onboard')}
              </button>
            )}
          </div>
        )}
      </nav>
    </aside>
  )
}
