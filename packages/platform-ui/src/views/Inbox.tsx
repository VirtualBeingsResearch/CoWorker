/*
 * The inbox: every notice of the account on this host, from every Space it is
 * in, in one list — what is waiting for a decision, what names the account,
 * and what the host and other hosts said.
 *
 * Opening a notice marks it read, here and wherever else the account's tray
 * is: the mark is the host's, and every tray of the account is told of it.
 */
import { useMemo, useState } from 'react'
import type { InboxItemView, InboxPageView, SpaceView } from '../types.js'
import { agoOf } from '../models.js'
import { groupInbox, INBOX_FILTERS, type InboxFilter } from '../models.js'
import { tr } from '../strings.js'
import { Avatar, Button, Chip, Empty, Failure, Skeleton } from '../ui/atoms.js'
import { ObjectCards } from '../ui/cards.js'
import { Markdown } from '../ui/Markdown.js'
import { PageHead, useFollow } from '../ui/shell.js'
import { useDrawerPanels, useLoad, useNames, useSurface } from '../ui/surface.js'

/**
 * The proposal a notice is about, when it is about one. The host names the
 * thing a proposal would change as the notice's object, and the proposal
 * itself in what it says of the notice.
 */
const proposalOf = (item: InboxItemView): string | null => {
  const named = item.payload['proposal_uri']
  if (typeof named === 'string') return named
  return item.object_uri.startsWith('proposal:') ? item.object_uri : null
}

const spaceOfView = (item: InboxItemView, me: { spaces: SpaceView[] }): SpaceView | undefined =>
  item.space_id === null ? undefined : me.spaces.find((one) => one.space_id === item.space_id)

export function Inbox() {
  const { client, me, go, versions, showDrawer, accounts } = useSurface()
  const [filter, setFilter] = useState<InboxFilter>('all')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [picked, setPicked] = useState<InboxItemView | null>(null)
  const inbox = useLoad('inbox', `list:${unreadOnly}`, () =>
    client.inbox({ limit: 200, ...(unreadOnly ? { unread: true } : {}) }),
  )
  const page: InboxPageView | null = inbox.status === 'ready' ? inbox.data : null
  const groups = useMemo(() => groupInbox(page?.items ?? [], filter), [page, filter])
  const inSpace = page?.items.find((item) => item.space_id)?.space_id
  const name = useNames(
    inSpace ?? undefined,
    (page?.items ?? []).map((item) => item.actor_id),
  )

  const read = (item: InboxItemView): void => {
    if (item.read_at) return
    client
      .inboxMark('read', [item.inbox_id])
      .then(() => versions.bump('inbox'))
      .catch(() => undefined)
  }
  const open = (item: InboxItemView): void => {
    read(item)
    setPicked(item)
    showDrawer('backrefs')
  }
  const moving = me.spaces.find((one) => one.moving?.state === 'leaving')
  const spaceOf = (item: InboxItemView): SpaceView | undefined =>
    item.space_id === null ? undefined : me.spaces.find((one) => one.space_id === item.space_id)

  useDrawerPanels(
    useMemo(
      () => ({
        backrefs: {
          label: tr('platform.ui.inbox.previewTab'),
          body: picked ? (
            <Preview
              item={picked}
              nameOf={name}
              again={() => versions.bump('inbox')}
              close={() => setPicked(null)}
            />
          ) : (
            <Empty title={tr('platform.ui.inbox.pickOne')} />
          ),
        },
      }),
      [picked, name],
    ),
  )

  return (
    <div className="pw-page" data-pw-page="inbox">
      <PageHead
        crumbs={[{ label: tr('platform.ui.nav.inbox') }]}
        right={
          <button
            type="button"
            className="pw-link-button"
            data-pw-inbox-read-all
            onClick={() =>
              client
                .inboxMark('read')
                .then(() => versions.bump('inbox'))
                .catch(() => undefined)
            }
          >
            {tr('platform.ui.inbox.readAll')}
          </button>
        }
      />
      {moving && (
        <div className="pw-banner pw-banner-warn" role="status" data-pw-banner="host-leaving">
          <span>{tr('platform.ui.inbox.hostLeaving', { name: moving.name })}</span>
          <Button
            small
            variant="primary"
            onClick={() => go({ view: 'migration', space_id: moving.space_id })}
          >
            {tr('platform.ui.migration.open')}
          </Button>
        </div>
      )}
      {/* The inbox is every account's. One that could not be read is said of here; the others are shown. */}
      {(accounts?.unreadable.length ?? 0) > 0 && (
        <div className="pw-banner pw-banner-warn" role="status" data-pw-inbox-unread>
          {accounts?.unreadable.map(({ account }) => (
            <span key={account.id}>
              {tr('platform.ui.account.inboxUnread', {
                who: account.me
                  ? `${account.me.account.handle}@${account.me.account.home_domain}`
                  : account.origin,
              })}
            </span>
          ))}
        </div>
      )}
      <div className="pw-tabs" role="tablist" aria-label={tr('platform.ui.inbox.filters')}>
        {INBOX_FILTERS.map((one) => (
          <button
            key={one}
            type="button"
            role="tab"
            aria-selected={filter === one}
            data-pw-inbox-filter={one}
            className={`pw-tab${filter === one ? ' is-on' : ''}`}
            onClick={() => setFilter(one)}
          >
            {tr(`platform.ui.inbox.filter.${one}`)}
            {page && one !== 'all' && page.unread[one] > 0 ? (
              <span className="pw-tab-count">{page.unread[one]}</span>
            ) : null}
          </button>
        ))}
        <label className="pw-check pw-tabs-right">
          <input
            type="checkbox"
            checked={unreadOnly}
            onChange={(event) => setUnreadOnly(event.target.checked)}
          />
          {tr('platform.ui.inbox.unreadOnly')}
        </label>
      </div>
      {inbox.status === 'loading' && <Skeleton rows={4} />}
      {inbox.status === 'failed' && <Failure failure={inbox.failure} again={inbox.again} />}
      {page && groups.length === 0 && (
        <Empty title={tr('platform.ui.inbox.empty', { unread: String(page.unread.total) })} />
      )}
      {groups.map((group) => (
        <section
          key={group.category}
          className="pw-section"
          aria-label={tr(`platform.ui.inbox.filter.${group.category}`)}
        >
          <h2 className="pw-section-title">
            {tr(`platform.ui.inbox.filter.${group.category}`)} · {group.items.length}
          </h2>
          <ul className="pw-notices">
            {group.items.map((item) => {
              const proposal = proposalOf(item) !== null
              return (
                <li
                  key={item.inbox_id}
                  className={`pw-notice${item.read_at ? '' : ' is-unread'}`}
                  data-pw-inbox-id={item.inbox_id}
                  data-pw-read={item.read_at ? 'true' : 'false'}
                >
                  <Avatar name={name(item.actor_id)} id={item.actor_id ?? 'none'} />
                  <button type="button" className="pw-notice-body" onClick={() => open(item)}>
                    <span className="pw-notice-title">{item.title || item.event_type}</span>
                    <span className="pw-muted pw-notice-meta">
                      {spaceOf(item)?.name ?? tr('platform.ui.inbox.noSpace')}
                      {spaceOf(item)?.host_domain ? ` · ${spaceOf(item)?.host_domain}` : ''}
                      {' · '}
                      <time dateTime={item.created_at}>
                        {agoOf(item.created_at, Date.now(), agoWords())}
                      </time>
                    </span>
                    {item.summary && <span className="pw-notice-summary">{item.summary}</span>}
                  </button>
                  <span className="pw-notice-actions">
                    {proposal && item.category === 'approval' && (
                      <Button
                        small
                        variant="primary"
                        data-pw-inbox-approve
                        onClick={() => open(item)}
                      >
                        {tr('platform.ui.inbox.approve')}
                      </Button>
                    )}
                    <Button small variant="ghost" onClick={() => open(item)}>
                      {tr('platform.ui.inbox.detail')}
                    </Button>
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}

const agoWords = () => ({
  justNow: tr('platform.ui.time.justNow'),
  minutesAgo: tr('platform.ui.time.minutesAgo'),
  hoursAgo: tr('platform.ui.time.hoursAgo'),
  daysAgo: tr('platform.ui.time.daysAgo'),
  on: tr('platform.ui.time.on'),
})

/** One notice, opened in the drawer: what it is about, as the host answers it for this account, and what can be done. */
function Preview({
  item,
  nameOf,
  again,
  close,
}: {
  item: InboxItemView
  nameOf: (id: string | null | undefined) => string
  again: () => void
  close: () => void
}) {
  const { client, me } = useSurface()
  const follow = useFollow()
  const proposalUri = proposalOf(item) ?? item.object_uri
  const ofProposal = proposalOf(item) !== null
  const proposal = useLoad(
    item.space_id ?? 'inbox',
    `proposal:${proposalUri}:${item.inbox_id}`,
    () =>
      ofProposal
        ? client.run<{
            status: string
            title: string
            summary: string
            primary_uri: string
            actions: Record<string, unknown>[]
            reviewer_ids: string[]
          }>(proposalUri, 'proposal.read')
        : Promise.resolve(null),
  )
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const decide = (verb: 'approve' | 'request_changes' | 'reject'): void => {
    setBusy(true)
    client
      .run(proposalUri, `proposal.${verb}`, {})
      .then(() => {
        close()
        again()
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => setBusy(false))
  }
  const space = spaceOfView(item, me)
  const pending = proposal.status === 'ready' && proposal.data?.status === 'pending'
  const reviewer =
    proposal.status === 'ready' && proposal.data && Array.isArray(proposal.data.reviewer_ids)
      ? proposal.data.reviewer_ids.includes(me.account.account_id)
      : false

  return (
    <div className="pw-stack" data-pw-preview={item.inbox_id}>
      <p className="pw-trust-line" data-pw-trust="host">
        <span aria-hidden="true">✓</span>{' '}
        {tr('platform.ui.inbox.viaHost', { domain: space?.host_domain ?? '' })}
      </p>
      <h3>{item.title || item.event_type}</h3>
      {item.actor_id && (
        <p className="pw-muted">
          {tr('platform.ui.inbox.from', { who: nameOf(item.actor_id) })} ·{' '}
          <time dateTime={item.created_at}>{agoOf(item.created_at, Date.now(), agoWords())}</time>
        </p>
      )}
      {item.summary && <Markdown text={item.summary} bare />}
      {!ofProposal && item.object_uri && <ObjectCards uris={[item.object_uri]} />}
      {proposal.status === 'ready' && proposal.data && (
        <>
          <dl className="pw-facts">
            <dt>{tr('platform.ui.proposal.state')}</dt>
            <dd>
              <Chip
                tone={
                  pending ? 'warn' : proposal.data.status === 'approved' ? 'success' : 'neutral'
                }
              >
                {tr(`platform.ui.proposal.status.${proposal.data.status}`)}
              </Chip>
            </dd>
            <dt>{tr('platform.ui.proposal.summary')}</dt>
            <dd>{proposal.data.summary || tr('platform.ui.common.none')}</dd>
          </dl>
          <ObjectCards uris={[proposal.data.primary_uri]} compact />
        </>
      )}
      <div className="pw-preview-actions">
        {pending && reviewer && (
          <>
            <Button
              variant="primary"
              small
              disabled={busy}
              data-pw-decision="approve"
              onClick={() => decide('approve')}
            >
              {tr('platform.ui.inbox.approveClose')}
            </Button>
            <Button
              small
              disabled={busy}
              data-pw-decision="request_changes"
              onClick={() => decide('request_changes')}
            >
              {tr('platform.ui.inbox.returnForChanges')}
            </Button>
            <Button
              small
              variant="ghost"
              disabled={busy}
              data-pw-decision="reject"
              onClick={() => decide('reject')}
            >
              {tr('platform.ui.inbox.reject')}
            </Button>
          </>
        )}
        {proposal.status === 'ready' && proposal.data && (
          <Button
            small
            variant="ghost"
            onClick={() => {
              close()
              follow(proposal.data!.primary_uri)
            }}
          >
            {tr('platform.ui.inbox.openObject')}
          </Button>
        )}
      </div>
      {failure && (
        <p className="pw-error" role="alert">
          {failure.message}
        </p>
      )}
    </div>
  )
}
