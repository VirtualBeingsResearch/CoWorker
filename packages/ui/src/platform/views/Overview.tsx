/*
 * The overview of a Space: what it is, what its Tags are, what the account may
 * reach in it across its four modules, and — for whoever administers it — its
 * Tags and who holds them.
 *
 * A Tag is the one way a Space says who may reach what, so the overview can
 * be read as a Tag would read it. What that shows is what the host says that
 * Tag may see; nothing is worked out here.
 */
import { pwClass } from '../classes.js'
import { useMemo, useState } from 'react'
import { PlatformFailure } from '../failure.js'
import { agoOf, tagIdOf } from '../models.js'
import { useTr, type Translate } from '../../i18n.js'

import type { MemberView, SpaceInfoView, SpaceTreeView } from '../types.js'
import {
  Avatar,
  Button,
  Checkbox,
  EmptyState,
  Input,
  Select,
  Skeleton,
  Spinner,
  Tag,
} from '../../primitives/index.js'
import { Failure, isAState } from '../ui/controls.js'
import { NoticeBanner } from '../../patterns/NoticeBanner.js'
import { Board, Chat, Doc, Folder, Plus } from '../../icons/index.js'
import { HostMark, PageHead, useFollow } from '../ui/shell.js'
import { NONE, useDrawerPanels, useLoad, useNames, useSurface } from '../surface.js'

const ROLES = ['owner', 'admin', 'member'] as const
type Tag = SpaceInfoView['tags'][number]
const role = (tr: Translate, said: string | undefined): string =>
  ROLES.find((one) => one === said) ? tr(`platform.ui.role.${said}`) : (said ?? '')

/** What a Tag would see of a Space: for each thing, whether it is there at all and what may be done with it. */
interface Seen {
  uri: string
  visible: boolean
  permissions: string[]
}

interface Tile {
  uri: string
  title: string
  kind: 'im' | 'doc' | 'work' | 'drive'
  note?: string
  permissions?: string[]
}

export function Overview({ spaceId }: { spaceId: string }) {
  const tr = useTr()
  const { client, space, showDrawer, me } = useSurface()
  const target = `space:${spaceId}`
  const info = useLoad(spaceId, 'info', () => client.run<SpaceInfoView>(target, 'space.info'))
  const tree = useLoad(spaceId, 'tree', () => client.tree(spaceId))
  const members = useLoad(spaceId, 'members', () =>
    client.run<{ members: MemberView[] }>(target, 'space.members.list'),
  )
  const [asTag, setAsTag] = useState('')
  const preview = useLoad(spaceId, `preview:${asTag}`, () =>
    asTag
      ? client.run<{ entries: Seen[] }>(target, 'space.preview_by_tags', { tag_ids: [asTag] })
      : Promise.resolve(null),
  )
  const follow = useFollow()
  const isAdmin = info.status === 'ready' && ['owner', 'admin'].includes(info.data.role)
  const tags: readonly Tag[] = info.status === 'ready' ? info.data.tags : NONE
  const said = info.status === 'ready' ? info.data : null

  const cards = useMemo(() => {
    const held: SpaceTreeView = tree.status === 'ready' ? tree.data : emptyTree
    const seen = new Map(
      (preview.status === 'ready' ? (preview.data?.entries ?? []) : []).map((one) => [
        one.uri,
        one,
      ]),
    )
    const of = (kind: 'im' | 'doc' | 'work' | 'drive') =>
      space?.enabled_modules.includes(kind) ?? true
    const mark = (kind: 'im' | 'doc' | 'work' | 'drive', uri: string): string[] => {
      const entry = seen.get(uri)
      if (!entry) return []
      return entry.visible ? entry.permissions : ['hidden']
    }
    const all: Tile[] = [
      ...(of('im')
        ? held.rooms.map((row) => ({ uri: row.uri, title: row.name, kind: 'im' as const }))
        : []),
      ...(of('doc')
        ? held.pages.map((row) => ({
            uri: row.uri,
            title: row.title,
            kind: 'doc' as const,
            note: `v${row.version} · ${agoOf(row.updated_at, Date.now(), agoWords(tr))}`,
          }))
        : []),
      ...(of('work')
        ? held.projects.map((row) => ({
            uri: row.uri,
            title: row.name,
            kind: 'work' as const,
            note: row.project_key,
          }))
        : []),
      ...(of('drive')
        ? held.drive.map((row) => ({
            uri: row.uri,
            title: row.name,
            kind: 'drive' as const,
            note: row.kind === 'file' ? `${row.mime_type ?? ''} · ${row.version}` : '',
          }))
        : []),
    ]
    return asTag
      ? all
          .map((row) => ({ ...row, permissions: mark(row.kind, row.uri) }))
          .filter((row) => seen.get(row.uri)?.visible)
      : all.map((row) => ({ ...row, permissions: mark(row.kind, row.uri) }))
  }, [tree, preview, asTag, space])

  const own: readonly MemberView[] = members.status === 'ready' ? members.data.members : NONE
  const name = useNames(
    spaceId,
    own.map((member) => member.account_id),
  )
  const admins = own.filter((member) => member.role === 'owner' || member.role === 'admin')
  const mine = own.find((member) => member.account_id === me.account.account_id)
  const shown = cards.length

  useDrawerPanels(
    useMemo(
      () => ({
        ...(isAdmin
          ? {
              backrefs: {
                label: tr('platform.ui.overview.tagsTab'),
                body: <TagAdmin spaceId={spaceId} tags={tags} members={own} nameOf={name} />,
              },
            }
          : {}),
        discussion: {
          label: tr('platform.ui.overview.aboutTab'),
          body: (
            <div className={pwClass('pw-stack')}>
              <dl className={pwClass('pw-facts')}>
                <dt>{tr('platform.ui.overview.host')}</dt>
                <dd>{space?.host_domain}</dd>
                <dt>{tr('platform.ui.overview.modules')}</dt>
                <dd>{(space?.enabled_modules ?? []).join(' · ')}</dd>
              </dl>
              <section>
                <h3>{tr('platform.ui.overview.sovereignty')}</h3>
                <dl className={pwClass('pw-facts')}>
                  <dt>{tr('platform.ui.overview.owner')}</dt>
                  <dd>
                    {own
                      .filter((member) => member.role === 'owner')
                      .map((member) => name(member.account_id))
                      .join(', ') || tr('platform.ui.common.hidden')}
                  </dd>
                  <dt>{tr('platform.ui.overview.host')}</dt>
                  <dd>{space?.host_domain}</dd>
                  <dt>{tr('platform.ui.overview.members')}</dt>
                  <dd>
                    {said?.members_visible
                      ? tr('platform.ui.overview.membersVisible')
                      : tr('platform.ui.overview.membersHidden')}
                  </dd>
                </dl>
              </section>
            </div>
          ),
        },
      }),
      [isAdmin, spaceId, tags, own, name, space, info.status],
    ),
  )

  if (info.status === 'failed' && isAState(info.failure)) return <Failure failure={info.failure} />
  if (info.status === 'failed') return <Failure failure={info.failure} again={info.again} />

  return (
    <div className={pwClass('pw-page')} data-pw-page="overview">
      <PageHead
        crumbs={[{ label: said?.name ?? tr('platform.ui.common.loading') }]}
        right={
          <>
            <span className={pwClass('pw-head-optional')}>
              <Tag tone="accent">{tr('platform.ui.overview.space')}</Tag>
            </span>
            <span className={pwClass('pw-head-host')}>
              <HostMark domain={space?.host_domain ?? ''} />
            </span>
            {said && (
              <Select
                aria-label={tr('platform.ui.overview.previewAs')}
                data-pw-preview-as
                value={asTag}
                onChange={setAsTag}
                options={[
                  { value: '', label: tr('platform.ui.overview.previewAll') },
                  ...tags.map((tag) => ({ value: tag.tag_id, label: `#${tag.name}` })),
                ]}
              />
            )}
            {isAdmin && (
              <Button
                size="sm"
                variant="outline"
                data-pw-open-tags
                onClick={() => showDrawer('backrefs')}
              >
                {tr('platform.ui.overview.tagsTab')}
              </Button>
            )}
          </>
        }
      />
      {info.status === 'loading' && <Skeleton rows={4} />}
      {asTag && (
        <NoticeBanner
          tone="info"
          data-pw-preview-tag={asTag}
          role="status"
          actions={
            <Button size="sm" onClick={() => setAsTag('')}>
              {tr('platform.ui.context.exit')}
            </Button>
          }
        >
          <span>
            {tr('platform.ui.context.preview', {
              tag: tags.find((one) => one.tag_id === asTag)?.name ?? asTag,
              n: shown,
            })}
          </span>
        </NoticeBanner>
      )}
      {preview.status === 'failed' && <Failure failure={preview.failure} again={preview.again} />}
      {tree.status === 'failed' && <Failure failure={tree.failure} again={tree.again} />}
      {said && (
        <>
          <NoticeBanner tone="info" role="note">
            {tr('platform.ui.overview.banner', { name: said.name })}
          </NoticeBanner>
          <section className={pwClass('pw-section')} aria-label={tr('platform.ui.overview.myTags')}>
            <h2 className={pwClass('pw-section-title')}>{tr('platform.ui.overview.myTags')}</h2>
            <div className={pwClass('pw-pills')}>
              {mine?.tag_ids.length ? (
                mine.tag_ids.map((id) => (
                  <Tag key={id} tone="accent" data-pw-tag={id}>
                    #{tags.find((tag) => tag.tag_id === id)?.name ?? id}
                  </Tag>
                ))
              ) : (
                <span className={pwClass('pw-muted')}>{tr('platform.ui.overview.noTags')}</span>
              )}
            </div>
          </section>
          <section
            className={pwClass('pw-section')}
            aria-label={tr('platform.ui.overview.reachable')}
          >
            <h2 className={pwClass('pw-section-title')}>
              {tr('platform.ui.overview.reachable', { n: shown })}
            </h2>
            {preview.status === 'loading' && <Spinner label={tr('platform.ui.common.loading')} />}
            {tree.status === 'loading' ? (
              <Skeleton rows={3} />
            ) : shown === 0 && preview.status === 'ready' && tree.status === 'ready' ? (
              <EmptyState message={tr('platform.ui.overview.nothing')} />
            ) : (
              <ul className={pwClass('pw-grid')}>
                {cards.map((row) => (
                  <li key={row.uri}>
                    <Button
                      variant="plain"
                      type="button"
                      className={pwClass('pw-tile')}
                      data-cw-tile
                      data-pw-uri={row.uri}
                      onClick={() => follow(row.uri)}
                    >
                      <span className={pwClass('pw-tile-mark')} aria-hidden="true">
                        {row.kind === 'im' ? (
                          <Chat />
                        ) : row.kind === 'doc' ? (
                          <Doc />
                        ) : row.kind === 'work' ? (
                          <Board />
                        ) : (
                          <Folder />
                        )}
                      </span>
                      <span className={pwClass('pw-tile-body')}>
                        <span className={pwClass('pw-tile-title')} data-cw-tile-title>
                          {row.title || tr('platform.ui.common.untitled')}
                        </span>
                        <span className={pwClass('pw-muted pw-tile-note')}>{row.note ?? ''}</span>
                        {asTag && (
                          <span className={pwClass('pw-card-chips')}>
                            {row.permissions.map((permission) => (
                              <Tag
                                key={permission}
                                tone={permission === 'hidden' ? 'neutral' : 'accent'}
                              >
                                {permission === 'hidden'
                                  ? tr('platform.ui.card.forbidden')
                                  : tr(`platform.ui.share.level.${permission}`)}
                              </Tag>
                            ))}
                          </span>
                        )}
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {said?.members_visible && (
            <section
              className={pwClass('pw-section')}
              aria-label={tr('platform.ui.overview.admins')}
            >
              <h2 className={pwClass('pw-section-title')}>{tr('platform.ui.overview.admins')}</h2>
              <ul className={pwClass('pw-people')}>
                {admins.map((member) => (
                  <li
                    key={member.account_id}
                    className={pwClass('pw-person')}
                    data-pw-person={member.account_id}
                  >
                    <Avatar name={name(member.account_id)} id={member.account_id} size={32} />
                    <span>{name(member.account_id)}</span>
                    <Tag tone={member.role === 'owner' ? 'accent' : 'neutral'}>
                      {role(tr, member.role)}
                    </Tag>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  )
}

const emptyTree: SpaceTreeView = {
  space_id: '',
  name: '',
  rooms: [],
  collections: [],
  pages: [],
  projects: [],
  drive: [],
}

const agoWords = (tr: Translate) => ({
  justNow: tr('platform.ui.time.justNow'),
  minutesAgo: tr('platform.ui.time.minutesAgo'),
  hoursAgo: tr('platform.ui.time.hoursAgo'),
  daysAgo: tr('platform.ui.time.daysAgo'),
  on: tr('platform.ui.time.on'),
})

/** The Tags of a Space and who holds them. Only an admin is offered this; a member's page never makes it. */
function TagAdmin({
  spaceId,
  tags,
  members,
  nameOf,
}: {
  spaceId: string
  tags: readonly Tag[]
  members: readonly MemberView[]
  nameOf: (id: string) => string
}) {
  const tr = useTr()
  const { client } = useSurface()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<PlatformFailure | null>(null)
  const govern = (action: string, params: Record<string, unknown>): void => {
    setBusy(true)
    client
      .govern(spaceId, action, params)
      .then(() => setFailure(null))
      .catch((error: unknown) => setFailure(error instanceof PlatformFailure ? error : null))
      .finally(() => setBusy(false))
  }
  const make = (): void => {
    const tag_id = tagIdOf(name)
    // A name with no letters or digits in it gives no id of its own, and the
    // host makes one: not every such name in a Space is the same Tag.
    govern('space.tag.create', { name: name.trim(), ...(tag_id ? { tag_id } : {}) })
    setName('')
  }
  return (
    <div className={pwClass('pw-stack')} data-pw-tags-admin>
      <h3>{tr('platform.ui.overview.tagDictionary')}</h3>
      {tags.length === 0 && (
        <p className={pwClass('pw-muted')}>{tr('platform.ui.overview.noTagsYet')}</p>
      )}
      <ul className={pwClass('pw-pills')}>
        {tags.map((tag) => (
          <li key={tag.tag_id}>
            <Tag tone="accent" data-pw-tag={tag.tag_id}>
              #{tag.name} ·{' '}
              {tr('platform.ui.context.members', {
                n: members.filter((member) => member.tag_ids.includes(tag.tag_id)).length,
              })}
            </Tag>
          </li>
        ))}
      </ul>
      <form
        className={pwClass('pw-form-row')}
        onSubmit={(event) => {
          event.preventDefault()
          make()
        }}
      >
        <Input
          value={name}
          maxLength={40}
          placeholder={tr('platform.ui.overview.newTag')}
          aria-label={tr('platform.ui.overview.newTag')}
          onChange={(event) => setName(event.target.value)}
        />
        <Button variant="primary" size="sm" type="submit" disabled={busy || !name.trim()}>
          <Plus /> {tr('platform.ui.overview.newTag')}
        </Button>
      </form>
      <h3>{tr('platform.ui.overview.membersTitle')}</h3>
      <ul className={pwClass('pw-people pw-people-tall')}>
        {members.map((member) => (
          <li
            key={member.account_id}
            className={pwClass('pw-person')}
            data-pw-person={member.account_id}
          >
            <Avatar name={nameOf(member.account_id)} id={member.account_id} size={28} />
            <span className={pwClass('pw-person-name')}>{nameOf(member.account_id)}</span>
            <Select
              aria-label={tr('platform.ui.overview.roleOf', { who: nameOf(member.account_id) })}
              value={member.role}
              disabled={busy || member.role === 'owner'}
              onChange={(next) =>
                govern('space.members.set_role', {
                  member_id: `${member.account_id}@${member.node_id}`,
                  role: next,
                })
              }
              options={ROLES.map((one) => ({ value: one, label: role(tr, one) }))}
            />
            <div
              className={pwClass('pw-person-tags')}
              role="group"
              aria-label={tr('platform.ui.overview.tagsOf', { who: nameOf(member.account_id) })}
            >
              {tags.map((tag) => (
                <label key={tag.tag_id} className={pwClass('pw-check')}>
                  <Checkbox
                    checked={member.tag_ids.includes(tag.tag_id)}
                    disabled={busy}
                    onChange={(event) =>
                      govern('space.member.set_tags', {
                        member_id: `${member.account_id}@${member.node_id}`,
                        tag_ids: event.target.checked
                          ? [...member.tag_ids, tag.tag_id]
                          : member.tag_ids.filter((id) => id !== tag.tag_id),
                      })
                    }
                  />
                  #{tag.name}
                </label>
              ))}
            </div>
          </li>
        ))}
      </ul>
      {failure && <Failure failure={failure} />}
      {busy && <Spinner label={tr('platform.ui.common.working')} />}
    </div>
  )
}
