/*
 * A project's work, as a board of its workflow's columns, as a list, as a
 * table and as a timeline — and the same items in all four.
 *
 * A column is a category of the project's workflow. An item dropped on a
 * column is moved to a state of that column the workflow lets it go to; the
 * workflow is the project's, and nothing is moved that it does not allow.
 */
import { pwClass } from '../classes.js'
import { useMemo, useState, type DragEvent } from 'react'
import { agoOf } from '../models.js'
import { boardOf } from '../models.js'
import { useTr, type Translate } from '../../i18n.js'

import type { ProjectInfoView, WorkItemView } from '../types.js'
import {
  Avatar,
  Button,
  Checkbox,
  EmptyState,
  Input,
  Select,
  Skeleton,
  Tag,
} from '../../primitives/index.js'
import { Failure } from '../ui/controls.js'
import { priorityName, NewWorkItem } from '../ui/dialogs.js'
import { stateCalled, stateName, statesOf } from '../ui/labels.js'
import { Columns, List as ListMark, Clock, Plus, Table } from '../../icons/index.js'
import { HostMark, PageHead, useFollow } from '../ui/shell.js'
import { useLoad, useNames, useSurface } from '../surface.js'

const LAYOUTS = ['list', 'board', 'table', 'timeline'] as const
type Layout = (typeof LAYOUTS)[number]

interface SavedView {
  view_id: string
  name: string
  layout?: string
  filter?: Record<string, unknown>
}

export function ProjectBoard({ projectUri }: { projectUri: string }) {
  const tr = useTr()
  const { client, me, space, go, versions } = useSurface()
  const spaceId = space?.space_id ?? ''
  const follow = useFollow()
  const [layout, setLayout] = useState<Layout>('board')
  const [mine, setMine] = useState(false)
  const [status, setStatus] = useState('')
  const [adding, setAdding] = useState(false)
  const [saving, setSaving] = useState(false)
  const [viewName, setViewName] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [dragging, setDragging] = useState<WorkItemView | null>(null)
  const info = useLoad(spaceId, `project:${projectUri}`, () =>
    client.run<ProjectInfoView>(projectUri, 'project.info'),
  )
  const items = useLoad(spaceId, `items:${projectUri}:${mine}:${status}`, () =>
    client.run<{ items: WorkItemView[] }>(projectUri, 'work.list', {
      ...(mine ? { assignee_id: me.account.account_id } : {}),
      ...(status ? { status: [status] } : {}),
    }),
  )
  const help = useLoad(spaceId, `help:${projectUri}`, () => client.help(projectUri))
  const views = useLoad(spaceId, `views:${projectUri}`, () =>
    client.run<{ views: SavedView[] }>(projectUri, 'view.list'),
  )
  const name = useNames(
    spaceId,
    items.status === 'ready' ? items.data.items.flatMap((item) => item.assignee_ids) : [],
  )
  const held = items.status === 'ready' ? items.data.items : []
  const columns = useMemo(
    () => (info.status === 'ready' ? boardOf(info.data, held) : []),
    [info, held],
  )
  const can = (action: string): boolean =>
    help.status === 'ready' && help.data.actions.some((one) => one.name === action)
  const said = info.status === 'ready' ? info.data : null
  // The states come from the project's workflow and not from what is listed:
  // a list is already filtered by the state chosen, and its other states would
  // be gone from it the moment one was.
  const states = useMemo(() => statesOf(tr, said?.project.workflow), [said])
  const cycle = said?.project
    ? (said.cycles ?? []).find((one) => one.status === 'active')
    : undefined

  const drop = (column: (typeof columns)[number], item: WorkItemView): void => {
    const to = column.targetFor(item)
    if (!to || to === item.status) return
    client
      .run(item.uri, 'work.transition', { status: to, expected_version: item.version })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : tr('platform.ui.common.notDone')),
      )
  }
  const apply = (view: SavedView): void => {
    if (view.layout && (LAYOUTS as readonly string[]).includes(view.layout))
      setLayout(view.layout as Layout)
    const filter = view.filter ?? {}
    setMine(filter['assignee_id'] === me.account.account_id)
    setStatus(Array.isArray(filter['status']) ? String(filter['status'][0] ?? '') : '')
  }
  const save = (): void => {
    client
      .run(projectUri, 'view.save', {
        name: viewName.trim(),
        layout,
        filter: {
          ...(mine ? { assignee_id: me.account.account_id } : {}),
          ...(status ? { status: [status] } : {}),
        },
      })
      .then(() => {
        setViewName('')
        setSaving(false)
        // The view just saved is among the Space's views from now: read them again.
        versions.bump(spaceId)
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : tr('platform.ui.common.notDone')),
      )
  }

  const body = useMemo(() => {
    if (items.status === 'loading') return <Skeleton rows={5} />
    if (items.status === 'failed') return <Failure failure={items.failure} again={items.again} />
    if (held.length === 0) return <EmptyState message={tr('platform.ui.work.empty')} />
    if (layout === 'board')
      return (
        <div className={pwClass('pw-board')} data-pw-layout="board">
          {columns.map((column) => (
            <section
              key={column.category}
              className={pwClass('pw-column-board')}
              data-pw-column={column.category}
              aria-label={tr(`platform.ui.work.category.${column.category}`)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event: DragEvent) => {
                event.preventDefault()
                if (dragging) drop(column, dragging)
                setDragging(null)
              }}
            >
              <header className={pwClass('pw-column-head')}>
                <span>
                  {tr(`platform.ui.work.category.${column.category}`)} ({column.items.length})
                </span>
                {can('work.create') && (
                  <Button
                    variant="plain"
                    type="button"
                    className={pwClass('pw-link-button')}
                    aria-label={tr('platform.ui.work.new')}
                    onClick={() => setAdding(true)}
                  >
                    <Plus />
                  </Button>
                )}
              </header>
              <ul className={pwClass('pw-cards-in-column')}>
                {column.items.map((item) => (
                  <li key={item.item_id}>
                    <Button
                      variant="plain"
                      type="button"
                      className={pwClass('pw-work-card')}
                      data-cw-work-card
                      data-pw-uri={item.uri}
                      data-pw-item={item.item_id}
                      draggable={can('work.transition')}
                      onDragStart={(event) => {
                        setDragging(item)
                        event.dataTransfer.setData('text/plain', item.uri)
                        event.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragEnd={() => setDragging(null)}
                      onClick={() => follow(item.uri)}
                    >
                      <span className={pwClass('pw-work-card-top')} data-cw-work-card-top>
                        <span
                          className={pwClass(`pw-priority pw-priority-${item.priority}`)}
                          aria-hidden="true"
                        />
                        <span className={pwClass('pw-muted')}>{item.item_key}</span>
                        <Tag tone="neutral">{priorityName(tr, item.priority)}</Tag>
                      </span>
                      <span className={pwClass('pw-work-card-title')}>{item.title}</span>
                      <span className={pwClass('pw-work-card-meta')}>
                        <span className={pwClass('pw-muted')}>
                          {stateName(tr, item.status_category)} ·{' '}
                          {agoOf(item.updated_at, Date.now(), agoWords(tr))}
                        </span>
                        <span className={pwClass('pw-faces')}>
                          {item.assignee_ids.map((id) => (
                            <Avatar key={id} name={name(id)} id={id} size={20} />
                          ))}
                        </span>
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )
    const sorted =
      layout === 'timeline'
        ? [...held].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
        : [...held].sort((a, b) => (a.item_key < b.item_key ? -1 : 1))
    if (layout === 'table')
      return (
        <table className={pwClass('pw-table')} data-pw-layout="table">
          <thead>
            <tr>
              <th>{tr('platform.ui.work.key')}</th>
              <th>{tr('platform.ui.common.title')}</th>
              <th>{tr('platform.ui.work.statusLabel')}</th>
              <th>{tr('platform.ui.work.priorityLabel')}</th>
              <th>{tr('platform.ui.work.assignees')}</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((item) => (
              <tr key={item.item_id} data-pw-uri={item.uri}>
                <td className={pwClass('pw-muted')}>{item.item_key}</td>
                <td>
                  <Button
                    variant="plain"
                    type="button"
                    className={pwClass('pw-link-button')}
                    onClick={() => follow(item.uri)}
                  >
                    {item.title}
                  </Button>
                </td>
                <td>{stateCalled(tr, states, item.status)}</td>
                <td>{priorityName(tr, item.priority)}</td>
                <td>{item.assignee_ids.map(name).join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )
    return (
      <ul className={pwClass(`pw-rows pw-rows-${layout}`)} data-pw-layout={layout}>
        {sorted.map((item) => (
          <li key={item.item_id}>
            <Button
              variant="plain"
              type="button"
              className={pwClass('pw-row')}
              data-pw-uri={item.uri}
              onClick={() => follow(item.uri)}
            >
              <span
                className={pwClass(`pw-priority pw-priority-${item.priority}`)}
                aria-hidden="true"
              />
              <span className={pwClass('pw-muted pw-row-key')} data-cw-row-key>
                {item.item_key}
              </span>
              <span className={pwClass('pw-row-title')}>{item.title}</span>
              <Tag tone="neutral">{stateCalled(tr, states, item.status)}</Tag>
              <span className={pwClass('pw-faces')}>
                {item.assignee_ids.map((id) => (
                  <Avatar key={id} name={name(id)} id={id} size={20} />
                ))}
              </span>
              {layout === 'timeline' && (
                <span className={pwClass('pw-muted pw-row-time')}>
                  <Clock /> {agoOf(item.updated_at, Date.now(), agoWords(tr))}
                </span>
              )}
            </Button>
          </li>
        ))}
      </ul>
    )
  }, [items, layout, held, columns, can, dragging, name, follow, client, projectUri, states])

  if (info.status === 'failed')
    return info.failure.kind === 'missing' ? (
      <Failure failure={info.failure} />
    ) : (
      <Failure failure={info.failure} again={info.again} />
    )

  return (
    <div className={pwClass('pw-page pw-page-wide')} data-pw-page="board">
      <PageHead
        crumbs={[
          { label: space?.name ?? '', go: () => go({ view: 'overview', space_id: spaceId }) },
          { label: said?.project.name ?? tr('platform.ui.common.loading') },
        ]}
        right={
          <>
            {cycle && (
              <span className={pwClass('pw-head-optional')}>
                <Tag tone="accent">{cycle.name}</Tag>
              </span>
            )}
            <span className={pwClass('pw-head-host')}>
              <HostMark domain={space?.host_domain ?? ''} />
            </span>
            <div
              className={pwClass('pw-segmented')}
              role="tablist"
              aria-label={tr('platform.ui.work.layout')}
            >
              {LAYOUTS.map((one) => (
                <Button
                  variant="plain"
                  key={one}
                  type="button"
                  role="tab"
                  aria-selected={layout === one}
                  data-pw-layout-pick={one}
                  className={pwClass(`pw-segment${layout === one ? ' is-on' : ''}`)}
                  onClick={() => setLayout(one)}
                >
                  {one === 'board' ? (
                    <Columns />
                  ) : one === 'table' ? (
                    <Table />
                  ) : one === 'timeline' ? (
                    <Clock />
                  ) : (
                    <ListMark />
                  )}
                  {tr(`platform.ui.work.layoutName.${one}`)}
                </Button>
              ))}
            </div>
            {can('work.create') && (
              <Button variant="primary" size="sm" data-pw-new-item onClick={() => setAdding(true)}>
                <Plus /> {tr('platform.ui.work.new')}
              </Button>
            )}
          </>
        }
      />
      <div className={pwClass('pw-toolbar')} data-cw-toolbar>
        <label className={pwClass('pw-check')} data-cw-check>
          <Checkbox checked={mine} onChange={(event) => setMine(event.target.checked)} />
          {tr('platform.ui.work.mine')}
        </label>
        <Select
          aria-label={tr('platform.ui.work.statusLabel')}
          data-pw-status-filter
          value={status}
          onChange={setStatus}
          options={[
            { value: '', label: tr('platform.ui.work.anyStatus') },
            /* A state a saved view names that the workflow no longer has stays selectable until another is chosen. */
            ...(status && !states.some((one) => one.id === status)
              ? [...states, { id: status, label: stateCalled(tr, states, status) }]
              : states
            ).map((one) => ({ value: one.id, label: one.label })),
          ]}
        />
        {views.status === 'ready' && views.data.views.length > 0 && (
          <span className={pwClass('pw-pills')}>
            {views.data.views.map((view) => (
              <Button
                variant="plain"
                key={view.view_id}
                type="button"
                className={pwClass('pw-pill pw-pill-button')}
                data-pw-view={view.view_id}
                onClick={() => apply(view)}
              >
                {view.name}
              </Button>
            ))}
          </span>
        )}
        {saving ? (
          <form
            className={pwClass('pw-form-row')}
            onSubmit={(event) => {
              event.preventDefault()
              save()
            }}
          >
            <Input
              value={viewName}
              maxLength={60}
              autoFocus
              placeholder={tr('platform.ui.work.viewName')}
              aria-label={tr('platform.ui.work.viewName')}
              onChange={(event) => setViewName(event.target.value)}
            />
            <Button variant="primary" size="sm" type="submit" disabled={!viewName.trim()}>
              {tr('platform.ui.common.save')}
            </Button>
          </form>
        ) : (
          <Button
            variant="plain"
            type="button"
            className={pwClass('pw-link-button')}
            data-pw-save-view
            onClick={() => setSaving(true)}
          >
            {tr('platform.ui.work.saveView')}
          </Button>
        )}
      </div>
      {failure && (
        <p className={pwClass('pw-error')} role="alert">
          {failure}
        </p>
      )}
      {body}
      {adding && <NewWorkItem project={projectUri} close={() => setAdding(false)} />}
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
