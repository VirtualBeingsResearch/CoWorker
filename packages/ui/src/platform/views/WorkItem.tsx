/*
 * One piece of work: what it is, where it stands, who has it, what it says
 * (its body is a document, written together like any other), what it is
 * linked to, and the discussion under it.
 *
 * A change that is somebody else's to approve is asked as a proposal. While
 * it waits, the page says so at the top, and whoever was asked may decide it
 * there.
 */
import { pwClass } from '../classes.js'
import { Decisions } from '../ui/Decisions.js'
import { useCallback, useMemo, useState } from 'react'
import { PlatformFailure } from '../failure.js'
import { useTr } from '../../i18n.js'
import type {
  EdgeView,
  ExternalLinkView,
  ProjectInfoView,
  ProposalView,
  ThreadView,
  WorkItemDetailView,
} from '../types.js'
import { Avatar, Button, Tag, Skeleton } from '../../primitives/index.js'
import { Failure } from '../ui/controls.js'
import { ObjectCards } from '../ui/cards.js'
import { NewProposal, priorityName, typeName } from '../ui/dialogs.js'
import { Discussion } from '../ui/discussion.js'
import { Proposal as ProposalMark } from '../../icons/index.js'
import { stateCalled, statesOf } from '../ui/labels.js'
import { safeHref } from '../models.js'
import type { RenderCollabEditor } from '../collabEditorSlot.js'
import { HostMark, PageHead, useFollow } from '../ui/shell.js'
import { NONE, useDrawerPanels, useLoad, useSurface } from '../surface.js'

const PRIORITIES = ['p0', 'p1', 'p2', 'p3'] as const
const TYPES = ['task', 'bug', 'story', 'test_case'] as const

/** What a piece of work is linked to before its links have been read. */
const NO_LINKS: { edges: readonly EdgeView[]; external: readonly ExternalLinkView[] } = {
  edges: [],
  external: [],
}

/** What the host appended to a projection under a name, as the words it wrote. */
const sectionOf = (markdown: string, name: string): string => {
  const start = markdown.indexOf(`<!-- ${name} -->`)
  if (start === -1) return ''
  const rest = markdown.slice(start + `<!-- ${name} -->`.length)
  const end = rest.search(/<!-- [\w_]+ -->/)
  return (end === -1 ? rest : rest.slice(0, end)).trim()
}

export function WorkItem({
  uri,
  renderCollabEditor,
}: {
  uri: string
  renderCollabEditor?: RenderCollabEditor
}) {
  const tr = useTr()
  const { client, space, me, showDrawer, go } = useSurface()
  const spaceId = space?.space_id ?? ''
  const item = useLoad(spaceId, `item:${uri}`, () =>
    client.run<WorkItemDetailView>(uri, 'work.read', { include: ['runs'] }),
  )
  const help = useLoad(spaceId, `help:${uri}`, () => client.help(uri))
  const links = useLoad(spaceId, `links:${uri}`, () =>
    client.run<{ edges: EdgeView[]; external: ExternalLinkView[] }>(uri, 'work.links'),
  )
  const tree = useLoad(spaceId, 'tree', () => client.tree(spaceId))
  const proposals = useLoad(spaceId, `proposals:${spaceId}`, () =>
    client
      .run<{ proposals: ProposalView[] }>(`space:${spaceId}`, 'space.proposal.list', {
        status: 'pending',
      })
      .then((answer) => answer.proposals.filter((one) => one.primary_uri === uri)),
  )
  const [asking, setAsking] = useState(false)
  const [failure, setFailure] = useState<PlatformFailure | Error | null>(null)
  const can = (action: string): boolean =>
    help.status === 'ready' && help.data.actions.some((one) => one.name === action)
  const canRead = can('work.read')
  const canComment = can('work.comment')
  const canResolve = can('work.comment.resolve')
  const said = item.status === 'ready' ? item.data.frontmatter : null
  const project = said?.project ?? ''
  // The project's name, as the resource column says it; its address only until it has been read.
  const projectName =
    tree.status === 'ready'
      ? tree.data.projects.find((one) => one.uri === project)?.name
      : undefined
  const follow = useFollow()
  const held = links.status === 'ready' ? links.data : NO_LINKS
  const waiting = proposals.status === 'ready' ? proposals.data : NONE
  const mineToDecide = waiting.filter((one) => one.reviewer_ids.includes(me.account.account_id))
  const progress = useMemo(
    () => (item.status === 'ready' ? sectionOf(item.data.body_markdown, 'runs') : ''),
    [item],
  )
  // A state is moved to; anything else about the item is changed. Both are asked of the version the page read.
  const version = item.status === 'ready' ? item.data.version : undefined
  const canUpdate = can('work.update') && !space?.moving
  const change = useCallback(
    (input: Record<string, unknown>): void => {
      client
        .run(uri, 'status' in input ? 'work.transition' : 'work.update', {
          expected_version: version,
          ...input,
        })
        .catch((error: unknown) =>
          setFailure(error instanceof Error ? error : new Error(String(error))),
        )
    },
    [uri, client, version],
  )

  useDrawerPanels(
    useMemo(
      () => ({
        backrefs: {
          label: tr('platform.ui.work.properties'),
          body: (
            <div className={pwClass('pw-stack')}>
              {said && (
                <aside
                  className={pwClass('pw-item-props')}
                  data-cw-item-props
                  aria-label={tr('platform.ui.work.properties')}
                >
                  <h2 className={pwClass('pw-section-title')}>
                    {tr('platform.ui.work.properties')}
                  </h2>
                  <dl className={pwClass('pw-facts')}>
                    <dt>{tr('platform.ui.work.assignees')}</dt>
                    <dd>
                      <span className={pwClass('pw-faces pw-faces-names')}>
                        {(said.assignees ?? []).length === 0 && (
                          <span className={pwClass('pw-muted')}>
                            {tr('platform.ui.common.none')}
                          </span>
                        )}
                        {(said.assignees ?? []).map((who) => (
                          <span key={who} className={pwClass('pw-face')} data-pw-assignee={who}>
                            <Avatar name={nameOfAddress(who)} id={who} size={20} />{' '}
                            {nameOfAddress(who)}
                          </span>
                        ))}
                      </span>
                    </dd>
                    <dt>{tr('platform.ui.work.reporter')}</dt>
                    <dd>
                      {said.reporter ? nameOfAddress(said.reporter) : tr('platform.ui.common.none')}
                    </dd>
                    <dt>{tr('platform.ui.work.cycle')}</dt>
                    <dd>{said.cycle ?? tr('platform.ui.common.none')}</dd>
                    <dt>{tr('platform.ui.work.tags')}</dt>
                    <dd>
                      {(said.tags ?? []).length
                        ? said.tags.join(', ')
                        : tr('platform.ui.common.none')}
                    </dd>
                  </dl>
                  {canUpdate && (
                    <div className={pwClass('pw-stack')}>
                      <StatusPicker
                        spaceId={spaceId}
                        project={project}
                        status={said.status}
                        change={change}
                      />
                      <label className={pwClass('pw-field')}>
                        <span>{tr('platform.ui.work.priorityLabel')}</span>
                        <select
                          value={said.priority}
                          data-pw-change="priority"
                          onChange={(event) => change({ priority: event.target.value })}
                        >
                          {PRIORITIES.map((one) => (
                            <option key={one} value={one}>
                              {priorityName(tr, one)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className={pwClass('pw-field')}>
                        <span>{tr('platform.ui.work.typeLabel')}</span>
                        <select
                          value={said.type}
                          data-pw-change="type"
                          onChange={(event) => change({ type: event.target.value })}
                        >
                          {TYPES.map((one) => (
                            <option key={one} value={one}>
                              {typeName(tr, one)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  )}
                </aside>
              )}
              {held.external.length > 0 && (
                <ul className={pwClass('pw-externals')}>
                  {held.external.map((link) => {
                    const href = safeHref(link.url)
                    return (
                      <li key={link.ext_link_id} data-pw-external={link.ext_link_id}>
                        {href ? (
                          <a href={href} target="_blank" rel="noopener noreferrer nofollow">
                            {link.title || `${link.provider} · ${link.external_ref || link.url}`}
                          </a>
                        ) : (
                          <span>
                            {link.title || link.external_ref || tr('platform.ui.link.refused')}
                          </span>
                        )}
                        <Tag
                          tone={
                            link.status === 'merged' || link.status === 'closed'
                              ? 'success'
                              : 'neutral'
                          }
                        >
                          {link.status}
                        </Tag>
                      </li>
                    )
                  })}
                </ul>
              )}
              <h3>{tr('platform.ui.work.progress')}</h3>
              {progress ? (
                <Progress text={progress} />
              ) : (
                <p className={pwClass('pw-muted')}>{tr('platform.ui.work.noProgress')}</p>
              )}
            </div>
          ),
        },
        // Given again once the account's rights have been read: what it may read is not known before then.
        discussion: {
          label: tr('platform.ui.work.discussionTab'),
          body: canRead ? (
            <Discussion
              uri={uri}
              load={() => client.run<{ threads: ThreadView[] }>(uri, 'work.comments')}
              say={canComment ? (text) => client.run(uri, 'work.comment', { text }) : undefined}
              resolve={
                canResolve
                  ? (threadId) => client.run(uri, 'work.comment.resolve', { thread_id: threadId })
                  : undefined
              }
            />
          ) : null,
        },
      }),
      [
        uri,
        held,
        progress,
        client,
        canRead,
        canComment,
        canResolve,
        said,
        change,
        spaceId,
        project,
        canUpdate,
      ],
    ),
  )

  // The page says which page it is from the moment it is shown, and not only once it has read what it shows.
  if (item.status === 'failed')
    return (
      <div className={pwClass('pw-page')} data-pw-page="work" data-pw-uri={uri}>
        <Failure failure={item.failure} again={item.again} />
      </div>
    )
  if (item.status === 'loading' || !said)
    return (
      <div className={pwClass('pw-page')} data-pw-page="work" data-pw-uri={uri}>
        <Skeleton rows={6} />
      </div>
    )

  return (
    <div className={pwClass('pw-page')} data-pw-page="work" data-pw-uri={uri}>
      <PageHead
        crumbs={[
          { label: space?.name ?? '', go: () => go({ view: 'overview', space_id: spaceId }) },
          { label: projectName ?? project, go: () => follow(project) },
          { label: said.key },
        ]}
        right={
          <>
            <span className={pwClass('pw-head-host')}>
              <HostMark domain={space?.host_domain ?? ''} />
            </span>
            {can('proposal.create') && (
              <Button
                size="sm"
                variant="outline"
                className={pwClass('pw-head-optional')}
                data-pw-ask
                onClick={() => setAsking(true)}
              >
                <ProposalMark /> {tr('platform.ui.proposal.new')}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              data-pw-open-drawer
              onClick={() => showDrawer('backrefs')}
            >
              {tr('platform.ui.context.properties')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-pw-open-discussion
              onClick={() => showDrawer('discussion')}
            >
              {tr('platform.ui.work.discussionTab')}
            </Button>
          </>
        }
      />
      <div className={pwClass('pw-item-head')} data-cw-item-head>
        <h1 className={pwClass('pw-title')}>
          {said.key} {said.title}
        </h1>
        <div className={pwClass('pw-pills')}>
          <Tag
            tone={
              said.status_category === 'done'
                ? 'success'
                : said.status_category === 'in_review'
                  ? 'accent'
                  : 'neutral'
            }
          >
            {stateCalled(tr, [], said.status)}
          </Tag>
          <Tag tone={said.type === 'bug' ? 'warning' : 'neutral'}>{typeName(tr, said.type)}</Tag>
          <Tag
            tone={
              said.priority === 'p0' ? 'danger' : said.priority === 'p1' ? 'warning' : 'neutral'
            }
          >
            {priorityName(tr, said.priority)}
          </Tag>
          <span className={pwClass('pw-muted')}>v{item.data.version}</span>
        </div>
      </div>
      {mineToDecide.map((proposal) => (
        <div
          key={proposal.proposal_id}
          className={pwClass('pw-banner pw-banner-approval')}
          role="region"
          aria-label={tr('platform.ui.proposal.title')}
          data-pw-approval={proposal.proposal_id}
        >
          <span>{tr('platform.ui.proposal.waiting', { title: proposal.title })}</span>
          <Decisions
            client={client}
            spaceId={spaceId}
            uri={`proposal:${spaceId}:${proposal.proposal_id}`}
            proposal={proposal}
            readOnly={!!space?.moving}
          />
        </div>
      ))}
      <div className={pwClass('pw-item-body')}>
        <section className={pwClass('pw-item-main')}>
          {said.body_doc ? (
            renderCollabEditor?.({
              client,
              uri: said.body_doc,
              editable: canUpdate,
              name: me.account.display_name,
              accountId: me.account.account_id,
              variant: 'embedded',
              onOpenLink: (target) => follow(target),
              onUploadImage: async (file) => {
                const uploaded = await client.uploadDocImage(
                  said.body_doc,
                  { name: file.name, type: file.type },
                  file,
                )
                return {
                  uri: uploaded.node.uri ?? `obj:drive:${spaceId}:${uploaded.node.node_id}`,
                  alt: file.name.replace(/\.[^.]+$/, ''),
                }
              },
            })
          ) : (
            <p className={pwClass('pw-muted')}>{tr('platform.ui.work.noBody')}</p>
          )}
        </section>
        <ObjectCards uris={held.edges.map((edge) => edge.other_uri)} compact />
      </div>
      {failure && (
        <Failure
          failure={
            failure instanceof PlatformFailure
              ? failure
              : new PlatformFailure(0, 'not_done', failure.message)
          }
        />
      )}
      {asking && <NewProposal uri={uri} project={project} close={() => setAsking(false)} />}
    </div>
  )
}

/**
 * Where in its project's workflow the item stands, and where it may be moved
 * to: the states are the project's own, called as the project calls them.
 * Until the workflow has been read, the state the item is in is the only one
 * named.
 */
function StatusPicker({
  spaceId,
  project,
  status,
  change,
}: {
  spaceId: string
  /** The project's address. */
  project: string
  status: string
  change(input: Record<string, unknown>): void
}) {
  const tr = useTr()
  const { client } = useSurface()
  const info = useLoad(spaceId, `project:${project}`, () =>
    client.run<ProjectInfoView>(project, 'project.info'),
  )
  const states = useMemo(
    () => statesOf(tr, info.status === 'ready' ? info.data.project.workflow : undefined),
    [info],
  )
  // The state the item is in stays among them even when the workflow no longer has it.
  const options = states.some((one) => one.id === status)
    ? states
    : [{ id: status, label: stateCalled(tr, states, status) }, ...states]
  return (
    <label className={pwClass('pw-field')}>
      <span>{tr('platform.ui.work.statusLabel')}</span>
      <select
        value={status}
        data-pw-change="status"
        onChange={(event) => change({ status: event.target.value })}
      >
        {options.map((one) => (
          <option key={one.id} value={one.id} data-pw-status-option={one.id}>
            {one.label}
          </option>
        ))}
      </select>
    </label>
  )
}

/** A reporter or an assignee as the host writes them: an address, `@<handle>@<domain>`. */
const nameOfAddress = (said: string): string => said.split('@')[1] ?? said

/** Runs and steps in the host's work.read projection. Unknown formats stay readable as text. */
function Progress({ text }: { text: string }) {
  const tr = useTr()
  return (
    <div className={pwClass('pw-progress')} data-pw-progress>
      {text.split(/\n/).map((line, i) => {
        if (/^<!-- run:[^ ]+ -->$/.test(line)) return null
        if (line.startsWith('- title: ')) return <strong key={i}>{line.slice(9)}</strong>
        const run = /^- status=(\w+) phase=(.*?) actor=(.*?) started=(.+)$/.exec(line)
        const step = /^- \[\d+\] (\w+) (.+)$/.exec(line)
        const status = run?.[1] ?? step?.[1]
        const key = `platform.ui.run.${status}`
        const translated = tr(key)
        const label = status && translated !== key ? translated : status
        if (run)
          return (
            <div key={i} className={pwClass('pw-muted pw-small')}>
              {[label, run[2] === '-' ? null : run[2], run[3], run[4]].filter(Boolean).join(' · ')}
            </div>
          )
        return step ? (
          <div key={i} className={pwClass('pw-step')} data-pw-step={status}>
            <span>{label}</span> {step[2]}
          </div>
        ) : (
          <p key={i}>{line.replace(/^- summary: /, '')}</p>
        )
      })}
    </div>
  )
}
