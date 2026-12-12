/*
 * One piece of work: what it is, where it stands, who has it, what it says
 * (its body is a document, written together like any other), what it is
 * linked to, and the discussion under it.
 *
 * A change that is somebody else's to approve is asked as a proposal. While
 * it waits, the page says so at the top, and whoever was asked may decide it
 * there.
 */
import { useMemo, useState } from 'react'
import { PlatformFailure } from '../client/protocol.js'
import { tr } from '../strings.js'
import type {
  EdgeView,
  ExternalLinkView,
  ProjectInfoView,
  ProposalView,
  ThreadView,
  WorkItemDetailView,
} from '../types.js'
import { Avatar, Button, Chip, Failure, Skeleton } from '../ui/atoms.js'
import { ObjectCards } from '../ui/cards.js'
import { NewProposal, priorityName, typeName } from '../ui/dialogs.js'
import { Discussion } from '../ui/discussion.js'
import { Proposal as ProposalMark } from '../ui/icons.js'
import { stateCalled, statesOf } from '../ui/labels.js'
import { safeHref } from '../models.js'
import { CollabEditor } from '../editor/CollabEditor.js'
import { HostMark, PageHead, useFollow } from '../ui/shell.js'
import { NONE, useDrawerPanels, useLoad, useSurface } from '../ui/surface.js'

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

export function WorkItem({ uri }: { uri: string }) {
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
  const decide = (proposal: ProposalView, decision: 'approve' | 'request_changes'): void => {
    client
      .run(`proposal:${spaceId}:${proposal.proposal_id}`, `proposal.${decision}`, {})
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
  }
  // A state is moved to; anything else about the item is changed. Both are asked of the version the page read.
  const change = (input: Record<string, unknown>): void => {
    client
      .run(uri, 'status' in input ? 'work.transition' : 'work.update', {
        expected_version: item.status === 'ready' ? item.data.version : undefined,
        ...input,
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
  }

  useDrawerPanels(
    useMemo(
      () => ({
        backrefs: {
          label: tr('platform.ui.work.linksTab', { n: held.edges.length + held.external.length }),
          body: (
            <div className="pw-stack">
              <ObjectCards uris={held.edges.map((edge) => edge.other_uri)} compact />
              {held.external.length > 0 && (
                <ul className="pw-externals">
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
                        <Chip
                          tone={
                            link.status === 'merged' || link.status === 'closed'
                              ? 'success'
                              : 'neutral'
                          }
                        >
                          {link.status}
                        </Chip>
                      </li>
                    )
                  })}
                </ul>
              )}
              <h3>{tr('platform.ui.work.progress')}</h3>
              {progress ? (
                <pre className="pw-progress" data-pw-progress>
                  {progress}
                </pre>
              ) : (
                <p className="pw-muted">{tr('platform.ui.work.noProgress')}</p>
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
      [uri, held, progress, client, canRead, canComment, canResolve],
    ),
  )

  // The page says which page it is from the moment it is shown, and not only once it has read what it shows.
  if (item.status === 'failed')
    return (
      <div className="pw-page" data-pw-page="work" data-pw-uri={uri}>
        <Failure failure={item.failure} again={item.again} />
      </div>
    )
  if (item.status === 'loading' || !said)
    return (
      <div className="pw-page" data-pw-page="work" data-pw-uri={uri}>
        <Skeleton rows={6} />
      </div>
    )

  return (
    <div className="pw-page" data-pw-page="work" data-pw-uri={uri}>
      <PageHead
        crumbs={[
          { label: space?.name ?? '', go: () => go({ view: 'overview', space_id: spaceId }) },
          { label: projectName ?? project, go: () => follow(project) },
          { label: said.key },
        ]}
        right={
          <>
            <span className="pw-head-host">
              <HostMark domain={space?.host_domain ?? ''} />
            </span>
            {can('proposal.create') && (
              <Button small variant="default" data-pw-ask onClick={() => setAsking(true)}>
                <ProposalMark /> {tr('platform.ui.proposal.new')}
              </Button>
            )}
            <Button
              small
              variant="ghost"
              data-pw-open-drawer
              onClick={() => showDrawer('backrefs')}
            >
              {tr('platform.ui.work.linksTab', { n: held.edges.length + held.external.length })}
            </Button>
            <Button
              small
              variant="ghost"
              data-pw-open-discussion
              onClick={() => showDrawer('discussion')}
            >
              {tr('platform.ui.work.discussionTab')}
            </Button>
          </>
        }
      />
      {mineToDecide.map((proposal) => (
        <div
          key={proposal.proposal_id}
          className="pw-banner pw-banner-approval"
          role="region"
          aria-label={tr('platform.ui.proposal.title')}
          data-pw-approval={proposal.proposal_id}
        >
          <span>{tr('platform.ui.proposal.waiting', { title: proposal.title })}</span>
          <Button
            variant="primary"
            small
            data-pw-decision="approve"
            onClick={() => decide(proposal, 'approve')}
          >
            {tr('platform.ui.inbox.approveClose')}
          </Button>
          <Button
            small
            data-pw-decision="request_changes"
            onClick={() => decide(proposal, 'request_changes')}
          >
            {tr('platform.ui.inbox.returnForChanges')}
          </Button>
        </div>
      ))}
      <div className="pw-item-head">
        <h1 className="pw-title">{said.title}</h1>
        <div className="pw-pills">
          <Chip
            tone={
              said.status_category === 'done'
                ? 'success'
                : said.status_category === 'in_review'
                  ? 'accent'
                  : 'neutral'
            }
          >
            {tr(`platform.ui.work.status.${said.status}`)}
          </Chip>
          <Chip tone={said.type === 'bug' ? 'warn' : 'neutral'}>{typeName(said.type)}</Chip>
          <Chip
            tone={said.priority === 'p0' ? 'danger' : said.priority === 'p1' ? 'warn' : 'neutral'}
          >
            {priorityName(said.priority)}
          </Chip>
          <span className="pw-muted">v{item.data.version}</span>
        </div>
      </div>
      <div className="pw-item-body">
        <section className="pw-item-main">
          {said.body_doc ? (
            <CollabEditor
              client={client}
              uri={said.body_doc}
              editable={can('work.update')}
              name={me.account.display_name}
            />
          ) : (
            <p className="pw-muted">{tr('platform.ui.work.noBody')}</p>
          )}
        </section>
        <aside className="pw-item-props" aria-label={tr('platform.ui.work.properties')}>
          <h2 className="pw-section-title">{tr('platform.ui.work.properties')}</h2>
          <dl className="pw-facts">
            <dt>{tr('platform.ui.work.assignees')}</dt>
            <dd>
              <span className="pw-faces pw-faces-names">
                {(said.assignees ?? []).length === 0 && (
                  <span className="pw-muted">{tr('platform.ui.common.none')}</span>
                )}
                {(said.assignees ?? []).map((who) => (
                  <span key={who} className="pw-face" data-pw-assignee={who}>
                    <Avatar name={nameOfAddress(who)} id={who} size={20} /> {nameOfAddress(who)}
                  </span>
                ))}
              </span>
            </dd>
            <dt>{tr('platform.ui.work.reporter')}</dt>
            <dd>{said.reporter ? nameOfAddress(said.reporter) : tr('platform.ui.common.none')}</dd>
            <dt>{tr('platform.ui.work.cycle')}</dt>
            <dd>{said.cycle ?? tr('platform.ui.common.none')}</dd>
            <dt>{tr('platform.ui.work.tags')}</dt>
            <dd>
              {(said.tags ?? []).length ? said.tags.join(', ') : tr('platform.ui.common.none')}
            </dd>
          </dl>
          {can('work.update') && (
            <div className="pw-stack">
              <StatusPicker
                spaceId={spaceId}
                project={project}
                status={said.status}
                change={change}
              />
              <label className="pw-field">
                <span>{tr('platform.ui.work.priorityLabel')}</span>
                <select
                  value={said.priority}
                  data-pw-change="priority"
                  onChange={(event) => change({ priority: event.target.value })}
                >
                  {PRIORITIES.map((one) => (
                    <option key={one} value={one}>
                      {priorityName(one)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="pw-field">
                <span>{tr('platform.ui.work.typeLabel')}</span>
                <select
                  value={said.type}
                  data-pw-change="type"
                  onChange={(event) => change({ type: event.target.value })}
                >
                  {TYPES.map((one) => (
                    <option key={one} value={one}>
                      {typeName(one)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          <ObjectCards uris={held.edges.map((edge) => edge.other_uri)} compact />
        </aside>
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
  const { client } = useSurface()
  const info = useLoad(spaceId, `project:${project}`, () =>
    client.run<ProjectInfoView>(project, 'project.info'),
  )
  const states = useMemo(
    () => statesOf(info.status === 'ready' ? info.data.project.workflow : undefined),
    [info],
  )
  // The state the item is in stays among them even when the workflow no longer has it.
  const options = states.some((one) => one.id === status)
    ? states
    : [{ id: status, label: stateCalled(states, status) }, ...states]
  return (
    <label className="pw-field">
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
