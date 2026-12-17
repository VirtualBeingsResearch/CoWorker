/*
 * What is asked for in front of everything else: who else may see or change a
 * thing, a new piece of work, and a change asked of somebody else to approve.
 */
import { pwClass } from '../classes.js'
import { useMemo, useState } from 'react'
import { PlatformFailure } from '../failure.js'
import { spaceUri } from '../uri.js'
import { useTr, type Translate } from '../../i18n.js'

import type {
  GrantView,
  MemberView,
  ProjectInfoView,
  ProposalView,
  SpaceInfoView,
} from '../types.js'
import { Avatar, Button, Tag, Field, Spinner } from '../../primitives/index.js'
import { PlatformDialog, Failure } from './controls.js'
import { Copy } from '../../icons/index.js'
import { statesOf } from './labels.js'
import { useLoad, useNames, useSurface } from '../surface.js'

const LEVELS = ['view', 'comment', 'suggest', 'edit', 'approve', 'admin'] as const
type Level = (typeof LEVELS)[number]

const levelName = (tr: Translate, level: string): string => {
  const known = LEVELS.find((one) => one === level)
  return known ? tr(`platform.ui.share.level.${known}`) : level
}

/** Says why something was not done, in the host's words when it has some. */
export const NotDone = ({ failure }: { failure: PlatformFailure | Error | null }) =>
  failure instanceof PlatformFailure && failure.code === 'response_lost' ? (
    <Failure failure={failure} />
  ) : failure ? (
    <p className={pwClass('pw-error')} role="alert">
      {failure instanceof Error ? failure.message : String(failure)}
    </p>
  ) : null

/**
 * Who may do what with one thing. A Space's members have, between them, what
 * the Space and their Tags give them; a grant says more or less for one of
 * them, on one thing.
 */
export function ShareDialog({ uri, close }: { uri: string; close: () => void }) {
  const tr = useTr()
  const { client, space, nameOf } = useSurface()
  const spaceId = space?.space_id ?? ''
  const target = spaceUri(spaceId)
  const grants = useLoad(spaceId, `grants:${uri}`, async () => ({
    all: (await client.run<{ grants: GrantView[] }>(target, 'space.grant.list')).grants,
    info: await client.run<SpaceInfoView>(target, 'space.info'),
    members: await client
      .run<{ members: (MemberView & { display_name?: string; handle?: string })[] }>(
        target,
        'space.members.list',
      )
      .then(
        (answer) => answer.members,
        () => [],
      ),
  }))
  const mine =
    grants.status === 'ready' ? grants.data.all.filter((grant) => grant.object_uri === uri) : []
  const name = useNames(
    spaceId,
    mine.map((grant) => (grant.principal_type === 'account' ? grant.principal_id : null)),
  )
  const [who, setWho] = useState('')
  const [level, setLevel] = useState<Level>('view')
  const [failure, setFailure] = useState<PlatformFailure | Error | null>(null)
  const [copied, setCopied] = useState(false)
  const options = useMemo(() => {
    if (grants.status !== 'ready') return []
    const { info, members } = grants.data
    return [
      ...info.tags.map((tag) => ({
        id: `tag:${tag.tag_id}`,
        type: 'tag' as const,
        label: `#${tag.name}`,
      })),
      ...members.map((member) => ({
        id: `account:${member.account_id}`,
        type: 'account' as const,
        label: nameOf(member.account_id),
      })),
    ]
  }, [grants, nameOf])

  const give = (): void => {
    const chosen = options.find((one) => one.id === who)
    if (!chosen) return
    client
      .run(target, 'space.grant.set', {
        object_uri: uri,
        principal_type: chosen.type,
        principal_id: chosen.id.slice(chosen.id.indexOf(':') + 1),
        permission: level,
        override_mode: 'grant',
      })
      .then(() => setWho(''))
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(tr('platform.ui.common.notDone'))),
      )
  }

  return (
    <PlatformDialog
      title={tr('platform.ui.share.title')}
      close={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {tr('platform.ui.common.close')}
          </Button>
        </>
      }
    >
      <section className={pwClass('pw-share-link')}>
        <p className={pwClass('pw-muted')}>{tr('platform.ui.share.link')}</p>
        <div className={pwClass('pw-share-row')}>
          <code className={pwClass('pw-share-address')}>
            {typeof location !== 'undefined' ? location.href : uri}
          </code>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void navigator.clipboard?.writeText(location.href).catch(() => undefined)
              setCopied(true)
            }}
          >
            <Copy /> {copied ? tr('platform.ui.common.copied') : tr('platform.ui.share.copy')}
          </Button>
        </div>
      </section>
      <section className={pwClass('pw-share-list')}>
        <h3>{tr('platform.ui.share.who')}</h3>
        {grants.status === 'loading' && <Spinner label={tr('platform.ui.common.loading')} />}
        {grants.status === 'failed' && <Failure failure={grants.failure} again={grants.again} />}
        {grants.status === 'ready' && mine.length === 0 && (
          <p className={pwClass('pw-muted')}>{tr('platform.ui.share.inherits')}</p>
        )}
        {mine.map((grant) => (
          <div key={grant.grant_id} className={pwClass('pw-share-grant')}>
            <span className={pwClass('pw-share-principal')}>
              {grant.principal_type === 'account' ? (
                <>
                  <Avatar name={name(grant.principal_id)} id={grant.principal_id} size={20} />
                  {name(grant.principal_id)}
                </>
              ) : grant.principal_type === 'tag' ? (
                <>#{grant.principal_id}</>
              ) : (
                tr('platform.ui.share.anyoneWithLink')
              )}
            </span>
            <Tag tone={grant.permission === 'admin' ? 'accent' : 'neutral'}>
              {grant.override_mode === 'restrict'
                ? tr('platform.ui.share.restricted')
                : levelName(tr, grant.permission)}
            </Tag>
          </div>
        ))}
        <h3>{tr('platform.ui.share.add')}</h3>
        <div className={pwClass('pw-share-row')}>
          <select
            value={who}
            onChange={(event) => setWho(event.target.value)}
            aria-label={tr('platform.ui.share.who')}
          >
            <option value="">{tr('platform.ui.share.pick')}</option>
            {options.map((one) => (
              <option key={one.id} value={one.id}>
                {one.label}
              </option>
            ))}
          </select>
          <select
            value={level}
            onChange={(event) => setLevel(event.target.value as Level)}
            aria-label={tr('platform.ui.share.permission')}
          >
            {LEVELS.map((one) => (
              <option key={one} value={one}>
                {levelName(tr, one)}
              </option>
            ))}
          </select>
          <Button variant="primary" size="sm" disabled={!who} onClick={give}>
            {tr('platform.ui.common.addSimple')}
          </Button>
        </div>
        <p className={pwClass('pw-muted pw-small')}>{tr('platform.ui.share.legend')}</p>
      </section>
      <NotDone failure={failure} />
    </PlatformDialog>
  )
}

const WORK_TYPES = ['task', 'bug', 'story', 'test_case'] as const
const PRIORITIES = ['p0', 'p1', 'p2', 'p3'] as const

export const typeName = (tr: Translate, type: string): string =>
  (WORK_TYPES as readonly string[]).includes(type) ? tr(`platform.ui.work.type.${type}`) : type
export const priorityName = (tr: Translate, priority: string): string =>
  (PRIORITIES as readonly string[]).includes(priority)
    ? tr(`platform.ui.work.priority.${priority}`)
    : priority

/** A piece of work in a project. */
export function NewWorkItem({
  project,
  close,
  source,
}: {
  project: string
  close: () => void
  source?: { uri: string; text: string }
}) {
  const tr = useTr()
  const { client, go } = useSurface()
  const [title, setTitle] = useState(source?.text.split('\n')[0]?.slice(0, 300) ?? '')
  const [type, setType] = useState<(typeof WORK_TYPES)[number]>('task')
  const [priority, setPriority] = useState<(typeof PRIORITIES)[number]>('p2')
  const [body, setBody] = useState(source?.text ?? '')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const make = (): void => {
    setBusy(true)
    client
      .run<{ uri: string }>(project, 'work.create', {
        title: title.trim(),
        type,
        priority,
        ...(source ? { source_uri: source.uri } : {}),
        ...(body.trim() ? { markdown: body } : {}),
      })
      .then((answer) => {
        go({ view: 'work', space_id: project.split(':')[1], uri: answer.uri })
        close()
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => setBusy(false))
  }
  return (
    <PlatformDialog
      title={tr('platform.ui.work.new')}
      close={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {tr('platform.ui.common.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={
              busy ||
              (failure instanceof PlatformFailure && failure.code === 'response_lost') ||
              !title.trim()
            }
            onClick={make}
          >
            {tr('platform.ui.common.create')}
          </Button>
        </>
      }
    >
      <Field label={tr('platform.ui.common.title')}>
        {(props) => (
          <input
            {...props}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={300}
            autoFocus
          />
        )}
      </Field>
      <div className={pwClass('pw-form-row')}>
        <Field label={tr('platform.ui.work.typeLabel')}>
          {(props) => (
            <select
              {...props}
              value={type}
              onChange={(event) => setType(event.target.value as typeof type)}
            >
              {WORK_TYPES.map((one) => (
                <option key={one} value={one}>
                  {typeName(tr, one)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label={tr('platform.ui.work.priorityLabel')}>
          {(props) => (
            <select
              {...props}
              value={priority}
              onChange={(event) => setPriority(event.target.value as typeof priority)}
            >
              {PRIORITIES.map((one) => (
                <option key={one} value={one}>
                  {priorityName(tr, one)}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <Field label={tr('platform.ui.work.body')} hint={tr('platform.ui.markdown')}>
        {(props) => (
          <textarea
            {...props}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={6}
            placeholder={tr('platform.ui.work.bodyPlaceholder')}
          />
        )}
      </Field>
      <NotDone failure={failure} />
    </PlatformDialog>
  )
}

/**
 * A change for somebody else to approve: the item at `uri` moved to a state
 * of its project's workflow. The item is named by its address, as the host
 * reads an action of a proposal, and the states are the project's own — a
 * state its workflow does not have is one the host refuses.
 */
export function NewProposal({
  uri,
  project,
  close,
}: {
  uri: string
  /** The address of the project the item is in. */
  project: string
  close: () => void
}) {
  const tr = useTr()
  const { client, space, me } = useSurface()
  const spaceId = space?.space_id ?? ''
  const target = spaceUri(spaceId)
  const [title, setTitle] = useState('')
  const [summary, setSummary] = useState('')
  const [picked, setPicked] = useState('')
  const [reviewers, setReviewers] = useState<string[]>([])
  const info = useLoad(spaceId, `project:${project}`, () =>
    client.run<ProjectInfoView>(project, 'project.info'),
  )
  const states = useMemo(
    () => statesOf(tr, info.status === 'ready' ? info.data.project.workflow : undefined),
    [info],
  )
  // Where the item is moved to unless another state is chosen: the one that
  // ends it, when the workflow has one, and otherwise the last of them.
  const status = states.some((one) => one.id === picked)
    ? picked
    : (states.find((one) => one.category === 'done')?.id ?? states.at(-1)?.id ?? '')
  const members = useLoad(spaceId, 'members', () =>
    client.run<{ members: MemberView[] }>(target, 'space.members.list').then(
      (answer) => answer.members,
      () => [] as MemberView[],
    ),
  )
  const name = useNames(
    spaceId,
    (members.status === 'ready' ? members.data : []).map((member) => member.account_id),
  )
  const allowed = (members.status === 'ready' ? members.data : []).filter(
    (member) => member.account_id !== me.account.account_id,
  )
  const [failure, setFailure] = useState<Error | null>(null)
  const ask = (): void => {
    client
      .run<ProposalView>(uri, 'proposal.create', {
        title: title.trim(),
        ...(summary.trim() ? { summary: summary.trim() } : {}),
        actions: [{ type: 'work.transition', item_uri: uri, status }],
        reviewer_ids: reviewers,
      })
      .then(() => close())
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
  }
  return (
    <PlatformDialog
      title={tr('platform.ui.proposal.new')}
      close={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {tr('platform.ui.common.cancel')}
          </Button>
          <Button
            variant="primary"
            data-pw-proposal-ask
            disabled={!title.trim() || reviewers.length === 0 || !status}
            onClick={ask}
          >
            {tr('platform.ui.proposal.ask')}
          </Button>
        </>
      }
    >
      <Field label={tr('platform.ui.common.title')}>
        {(props) => (
          <input
            {...props}
            value={title}
            data-pw-proposal-title
            onChange={(event) => setTitle(event.target.value)}
            maxLength={200}
            autoFocus
          />
        )}
      </Field>
      <Field label={tr('platform.ui.proposal.summary')}>
        {(props) => (
          <textarea
            {...props}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
            rows={3}
          />
        )}
      </Field>
      <Field label={tr('platform.ui.proposal.moveTo')}>
        {(props) => (
          <select
            {...props}
            value={status}
            data-pw-proposal-status
            onChange={(event) => setPicked(event.target.value)}
          >
            {states.map((one) => (
              <option key={one.id} value={one.id} data-pw-status-option={one.id}>
                {one.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      <fieldset className={pwClass('pw-field')}>
        <legend>{tr('platform.ui.proposal.reviewers')}</legend>
        {members.status === 'loading' && <Spinner label={tr('platform.ui.common.loading')} />}
        {allowed.length === 0 && members.status === 'ready' && (
          <p className={pwClass('pw-muted')}>{tr('platform.ui.proposal.noReviewers')}</p>
        )}
        {allowed.map((member) => (
          <label key={member.account_id} className={pwClass('pw-check')} data-cw-check>
            <input
              type="checkbox"
              checked={reviewers.includes(member.account_id)}
              onChange={(event) =>
                setReviewers((before) =>
                  event.target.checked
                    ? [...before, member.account_id]
                    : before.filter((id) => id !== member.account_id),
                )
              }
            />
            <Avatar name={name(member.account_id)} id={member.account_id} size={18} />{' '}
            {name(member.account_id)}
          </label>
        ))}
      </fieldset>
      <NotDone failure={failure} />
    </PlatformDialog>
  )
}
