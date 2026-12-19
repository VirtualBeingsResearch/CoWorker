/*
 * The inbox: every notice of the account on this host, from every Space it is
 * in, in one list — what is waiting for a decision, what names the account,
 * and what the host and other hosts said.
 *
 * Opening a notice marks it read, here and wherever else the account's tray
 * is: the mark is the host's, and every tray of the account is told of it.
 */
import { pwClass } from '../classes.js'
import { useMemo, useState } from 'react'
import { Decisions } from '../ui/Decisions.js'
import { parseUri } from '../uri.js'
import { failureOf, type PlatformFailure } from '../failure.js'
import type { InboxItemView, InboxPageView, SpaceView, ProposalView } from '../types.js'
import { agoOf } from '../models.js'
import { groupInbox, INBOX_FILTERS, type InboxFilter } from '../models.js'
import { useTr, type Translate } from '../../i18n.js'

import {
  Avatar,
  Button,
  Checkbox,
  EmptyState,
  Select,
  Skeleton,
  Tag,
} from '../../primitives/index.js'
import { Failure } from '../ui/controls.js'
import { NoticeBanner } from '../../patterns/NoticeBanner.js'
import { ObjectCards } from '../ui/cards.js'
import { Markdown } from '../ui/Markdown.js'
import { PageHead, useFollow } from '../ui/shell.js'
import { useDrawerPanels, useLoad, useSurface } from '../surface.js'

/**
 * The proposal a notice is about, when it is about one. The host names the
 * thing a proposal would change as the notice's object, and the proposal
 * itself in what it says of the notice.
 */
const proposalOf = (item: InboxItemView): string | null => {
  const value = item.payload['proposal_uri']
  const uri = typeof value === 'string' ? value : item.object_uri
  const address = parseUri(uri)
  return address?.kind === 'proposal' && address.space_id === item.space_id ? uri : null
}

const spaceOfView = (item: InboxItemView, me: { spaces: SpaceView[] }): SpaceView | undefined =>
  item.space_id === null ? undefined : me.spaces.find((one) => one.space_id === item.space_id)

export function Inbox() {
  const tr = useTr()
  const { client, me, go, versions, showDrawer, hideDrawer, accounts } = useSurface()
  const [filter, setFilter] = useState<InboxFilter>('all')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [picked, setPicked] = useState<InboxItemView | null>(null)
  const [accountId, setAccountId] = useState('')
  const [markError, setMarkError] = useState<PlatformFailure | null>(null)
  const selected = accounts?.find(accountId)
  const directoryKey =
    accounts
      ?.all()
      .map((one) => `${one.id}:${one.me?.account.account_id ?? ''}`)
      .join(' ') ?? ''
  const inbox = useLoad<InboxPageView>(
    'inbox',
    `list:${unreadOnly}:${directoryKey}`,
    (progress) => {
      const query = { limit: 200, ...(unreadOnly ? { unread: true } : {}) }
      return accounts ? accounts.inbox(query, progress) : client.inbox(query)
    },
  )
  const page = inbox.status === 'ready' ? inbox.data : null
  const items = (page?.items ?? []).filter(
    (item) =>
      !accounts || (selected ? accounts.source(item) === selected : !!accounts.source(item)),
  )
  const groups = groupInbox(items, filter)
  const mark = (item?: InboxItemView): void => {
    if (item?.read_at) return
    const account = item ? accounts?.source(item) : selected
    if (accounts && (item || accountId) && (!account || account.state !== 'live')) return
    setMarkError(null)
    void (account?.client ?? client)
      .inboxMark('read', item ? [item.inbox_id] : undefined)
      .then(() => versions.bump('inbox'))
      .catch((error: unknown) => setMarkError(failureOf(error)))
  }
  const open = (item: InboxItemView): void => {
    mark(item)
    setPicked(item)
    showDrawer('backrefs')
  }
  const moving = (selected?.me ?? me).spaces.find((one) => one.moving?.state === 'leaving')
  const sourceKey = (item: InboxItemView) =>
    JSON.stringify([accounts?.source(item)?.id, item.inbox_id])
  const pickedKey = picked && sourceKey(picked)
  useDrawerPanels(
    useMemo(
      () => ({
        backrefs: {
          label: tr('platform.ui.inbox.previewTab'),
          body: picked ? (
            <Preview
              key={pickedKey}
              item={picked}
              close={() => {
                setPicked(null)
                hideDrawer()
              }}
            />
          ) : (
            <EmptyState message={tr('platform.ui.inbox.pickOne')} />
          ),
        },
      }),
      [picked, pickedKey, versions],
    ),
  )

  return (
    <div className={pwClass('pw-page')} data-pw-page="inbox">
      <PageHead
        crumbs={[{ label: tr('platform.ui.nav.inbox') }]}
        right={
          <>
            {accounts && (
              <Select
                data-pw-inbox-account
                aria-label={tr('platform.ui.context.account')}
                value={selected?.id ?? ''}
                onChange={(next) => {
                  setAccountId(next)
                  setPicked(null)
                  hideDrawer()
                }}
                options={[
                  {
                    value: '',
                    label: tr('platform.ui.context.allAccounts', { n: accounts.all().length }),
                  },
                  ...accounts.all().map((one) => ({
                    value: one.id,
                    label: one.me
                      ? `${one.me.account.handle}@${one.me.account.home_domain}`
                      : one.origin,
                  })),
                ]}
              />
            )}
            <Button size="sm" data-pw-inbox-read-all onClick={() => mark()}>
              {tr('platform.ui.inbox.readAll')}
            </Button>
          </>
        }
      />
      {markError && <Failure failure={markError} />}
      {moving && (
        <NoticeBanner
          tone="warning"
          role="status"
          data-pw-banner="host-leaving"
          actions={
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                if (selected) accounts?.select(moving.space_id, selected)
                go({ view: 'migration', space_id: moving.space_id })
              }}
            >
              {tr('platform.ui.migration.open')}
            </Button>
          }
        >
          <span>{tr('platform.ui.inbox.hostLeaving', { name: moving.name })}</span>
        </NoticeBanner>
      )}
      {/* The inbox is every account's. One that could not be read is said of here; the others are shown. */}
      {(accounts?.unreadable.length ?? 0) > 0 && (
        <NoticeBanner tone="warning" role="status" data-pw-inbox-unread>
          {accounts?.unreadable.map(({ account }) => (
            <span key={account.id}>
              {tr('platform.ui.account.inboxUnread', {
                who: account.me
                  ? `${account.me.account.handle}@${account.me.account.home_domain}`
                  : account.origin,
              })}
            </span>
          ))}
        </NoticeBanner>
      )}
      <div
        className={pwClass('pw-tabs')}
        role="tablist"
        aria-label={tr('platform.ui.inbox.filters')}
      >
        {INBOX_FILTERS.map((one) => (
          <Button
            variant="plain"
            key={one}
            type="button"
            role="tab"
            aria-selected={filter === one}
            data-pw-inbox-filter={one}
            className={pwClass(`pw-tab${filter === one ? ' is-on' : ''}`)}
            onClick={() => {
              setFilter(one)
              setPicked(null)
              hideDrawer()
            }}
          >
            {tr(`platform.ui.inbox.filter.${one}`)}
            {one !== 'all' && (
              <span className={pwClass('pw-tab-count')}>
                {items.filter((item) => item.category === one).length}
              </span>
            )}
          </Button>
        ))}
        <label className={pwClass('pw-check pw-tabs-right')} data-cw-check>
          <Checkbox
            checked={unreadOnly}
            onChange={(event) => setUnreadOnly(event.target.checked)}
          />
          {tr('platform.ui.inbox.unreadOnly')}
        </label>
      </div>
      {inbox.status === 'loading' && <Skeleton rows={4} />}
      {inbox.status === 'failed' && <Failure failure={inbox.failure} again={inbox.again} />}
      {page && groups.length === 0 && (
        <EmptyState
          message={tr('platform.ui.inbox.empty', {
            unread: String(
              selected ? items.filter((one) => !one.read_at).length : page.unread.total,
            ),
          })}
        />
      )}
      {groups.map((group) => (
        <section
          key={group.category}
          className={pwClass('pw-section')}
          aria-label={tr(`platform.ui.inbox.filter.${group.category}`)}
        >
          <h2 className={pwClass('pw-section-title')}>
            {tr(`platform.ui.inbox.filter.${group.category}`)} · {group.items.length}
          </h2>
          <ul className={pwClass('pw-notices')}>
            {group.items.map((item) => {
              const owner = accounts?.source(item)
              const space = spaceOfView(item, owner?.me ?? me)
              const proposal = proposalOf(item) !== null
              return (
                <li
                  key={sourceKey(item)}
                  data-pw-source={owner?.id}
                  aria-current={pickedKey === sourceKey(item) || undefined}
                  className={pwClass(
                    `pw-notice${item.read_at ? '' : ' is-unread'}${
                      proposal && item.category === 'approval' ? ' is-approval' : ''
                    }`,
                  )}
                  data-pw-inbox-id={item.inbox_id}
                  data-pw-read={item.read_at ? 'true' : 'false'}
                >
                  <Avatar name={item.actor_id ?? item.event_type} id={item.actor_id ?? 'none'} />
                  <Button
                    variant="plain"
                    type="button"
                    className={pwClass('pw-notice-body')}
                    data-cw-notice-body
                    onClick={() => open(item)}
                  >
                    <span className={pwClass('pw-notice-title')}>
                      {item.title || item.event_type}
                    </span>
                    <span className={pwClass('pw-muted pw-notice-meta')}>
                      {space?.name ?? tr('platform.ui.inbox.noSpace')}
                      {space?.host_domain ? ` · ${space.host_domain}` : ''}
                      {owner?.me && ` · ${owner.me.account.handle}@${owner.me.account.home_domain}`}
                      {' · '}
                      <time dateTime={item.created_at}>
                        {agoOf(item.created_at, Date.now(), agoWords(tr))}
                      </time>
                    </span>
                    {item.summary && (
                      <span className={pwClass('pw-notice-summary')}>{item.summary}</span>
                    )}
                  </Button>
                  <span className={pwClass('pw-notice-actions')}>
                    {proposal && item.category === 'approval' && (
                      <Button
                        size="sm"
                        variant="primary"
                        data-pw-inbox-approve
                        onClick={() => open(item)}
                      >
                        {tr('platform.ui.context.review')}
                      </Button>
                    )}
                    <Button size="sm" variant="outline" onClick={() => open(item)}>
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

const agoWords = (tr: Translate) => ({
  justNow: tr('platform.ui.time.justNow'),
  minutesAgo: tr('platform.ui.time.minutesAgo'),
  hoursAgo: tr('platform.ui.time.hoursAgo'),
  daysAgo: tr('platform.ui.time.daysAgo'),
  on: tr('platform.ui.time.on'),
})

/** One notice, opened in the drawer: what it is about, as the host answers it for this account, and what can be done. */
function Preview({ item, close }: { item: InboxItemView; close: () => void }) {
  const tr = useTr()
  const { client: routed, me, accounts } = useSurface()
  const source = accounts?.source(item)
  const client = source?.client ?? routed
  const identity = source?.me ?? me
  const space = spaceOfView(item, identity)
  const available = !!space && (!accounts || (!!source?.me && source.state === 'live'))
  const author = useLoad(
    item.space_id ?? 'inbox',
    `author:${source?.id}:${item.actor_id}:${available}`,
    async () => {
      if (!item.actor_id || !available) return null
      const answer = await client.run<{ accounts: { display_name: string; handle: string }[] }>(
        `space:${item.space_id}`,
        'space.members.describe',
        { account_ids: [item.actor_id] },
      )
      return answer.accounts[0]?.display_name || answer.accounts[0]?.handle
    },
  )
  const follow = useFollow()
  const proposalUri = proposalOf(item) ?? item.object_uri
  const ofProposal = proposalOf(item) !== null
  const proposal = useLoad(
    item.space_id ?? 'inbox',
    `proposal:${proposalUri}:${item.inbox_id}:${available}`,
    () =>
      available && ofProposal
        ? client.run<ProposalView>(proposalUri, 'proposal.read')
        : Promise.resolve(null),
  )
  const pending = proposal.status === 'ready' && proposal.data?.status === 'pending'
  if (!available && ofProposal)
    return (
      <EmptyState
        message={tr(
          source?.state === 'failed'
            ? 'platform.ui.account.unreachable'
            : source?.state === 'expired'
              ? 'platform.ui.account.expired'
              : 'platform.ui.context.unresolved',
        )}
      />
    )
  if (proposal.status === 'failed')
    return <Failure failure={proposal.failure} again={proposal.again} />
  const target = proposal.status === 'ready' ? (proposal.data?.primary_uri ?? item.object_uri) : ''
  const mayOpen = available && parseUri(target)?.space_id === item.space_id
  const openObject = () => {
    if (!mayOpen || !space) return
    if (source) accounts?.select(space.space_id, source)
    close()
    follow(target)
  }
  return (
    <div className={pwClass('pw-stack')} data-pw-preview={item.inbox_id}>
      {available && (
        <>
          <p className={pwClass('pw-trust-line')} data-pw-trust="host">
            {tr('platform.ui.inbox.viaHost', { domain: space.host_domain })}
          </p>
          <span className={pwClass('pw-context')} data-pw-reviewer={identity.account.account_id}>
            {identity.account.handle}@{identity.account.home_domain}
          </span>
        </>
      )}
      {proposal.status === 'loading' && <Skeleton rows={2} />}
      <h3>{item.title || item.event_type}</h3>
      {item.actor_id && (
        <p className={pwClass('pw-muted')}>
          {tr('platform.ui.inbox.from', {
            who: (author.status === 'ready' && author.data) || `…${item.actor_id.slice(-6)}`,
          })}{' '}
          ·{' '}
          <time dateTime={item.created_at}>{agoOf(item.created_at, Date.now(), agoWords(tr))}</time>
        </p>
      )}
      {item.summary && <Markdown text={item.summary} bare />}

      {proposal.status === 'ready' && proposal.data && (
        <>
          <dl className={pwClass('pw-facts')}>
            <dt>{tr('platform.ui.proposal.state')}</dt>
            <dd>
              <Tag
                tone={
                  pending ? 'warning' : proposal.data.status === 'approved' ? 'success' : 'neutral'
                }
              >
                {tr(`platform.ui.proposal.status.${proposal.data.status}`)}
              </Tag>
            </dd>
            <dt>{tr('platform.ui.proposal.summary')}</dt>
            <dd>{proposal.data.summary || tr('platform.ui.common.none')}</dd>
          </dl>
        </>
      )}
      {mayOpen && <ObjectCards uris={[target]} compact session={client} open={openObject} />}
      <div className={pwClass('pw-preview-actions')}>
        {pending && proposal.data && available && mayOpen && (
          <Decisions
            client={client}
            spaceId={space.space_id}
            uri={proposalUri}
            proposal={proposal.data}
            done={close}
            readOnly={!!space.moving}
          />
        )}
        {mayOpen && (
          <Button size="sm" variant="ghost" onClick={openObject}>
            {tr('platform.ui.inbox.openObject')}
          </Button>
        )}
      </div>
      {space?.moving && <p className={pwClass('pw-muted')}>{tr('platform.ui.room.readOnly')}</p>}
    </div>
  )
}
