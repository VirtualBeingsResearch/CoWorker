/*
 * The wizard that moves a Space from one host to another, or brings one in.
 *
 * A move is its owner's, and is made in steps on two hosts; each step can be
 * the last. Going out, this host writes the Space into a signed bundle — and
 * from the first byte the Space is read-only here — and later takes back the
 * receipt the other host signs. Coming in, this host reads a bundle, the
 * owner says which of its accounts are which here, and it is written, made
 * this host's, and a receipt is given to carry back.
 *
 * The page says what it is doing at each step and what it is not: a bundle
 * carries the Space's data and nothing that lets anybody sign in.
 */
import { pwClass } from '../classes.js'
import { useState } from 'react'
import type { ImportStatusView } from '../types.js'
import { safeHref } from '../models.js'
import { PlatformFailure } from '../failure.js'
import { useTr } from '../../i18n.js'

import {
  Avatar,
  Button,
  FileInput,
  Select,
  Skeleton,
  Tag,
  Textarea,
} from '../../primitives/index.js'
import { StepFlow, StepItem } from '../../patterns/StepFlow.js'
import { Failure } from '../ui/controls.js'
import { Copy, Move as MoveMark, Upload } from '../../icons/index.js'
import { Markdown } from '../ui/Markdown.js'
import { PageHead } from '../ui/shell.js'
import { useLoad, useSurface } from '../surface.js'

const COUNTS: Record<string, string> = {
  documents: 'platform.ui.migration.count.documents',
  work_items: 'platform.ui.migration.count.workItems',
  blobs: 'platform.ui.migration.count.blobs',
  projects: 'platform.ui.migration.count.projects',
  comments: 'platform.ui.migration.count.comments',
}

export function Migration({ spaceId }: { spaceId: string }) {
  const tr = useTr()
  const { client, go, space } = useSurface()
  const state = useLoad(spaceId, 'migration', () => client.migration(spaceId))
  const [way, setWay] = useState<'out' | 'in'>(space?.role === 'owner' ? 'out' : 'in')
  const owner = space?.role === 'owner'

  return (
    <div className={pwClass('pw-page')} data-pw-page="migration" data-pw-space={spaceId}>
      <PageHead
        crumbs={[
          { label: space?.name ?? '', go: () => go({ view: 'overview', space_id: spaceId }) },
          { label: tr('platform.ui.migration.title') },
        ]}
      />
      <StepFlow className={pwClass('pw-steps')} label={tr('platform.ui.migration.steps')}>
        {[1, 2, 3].map((at) => (
          <StepItem
            key={at}
            className={pwClass(
              `pw-step${state.status === 'ready' && state.data.state !== 'here' && at < 3 ? ' is-done' : at === 1 ? ' is-now' : ''}`,
            )}
            data-pw-step={at}
          >
            <span className={pwClass('pw-step-mark')} aria-hidden="true">
              {state.status === 'ready' && state.data.state !== 'here' && at < 3
                ? '✓'
                : at === 1
                  ? '●'
                  : at}
            </span>
            {tr(`platform.ui.migration.step.${at}`)}
          </StepItem>
        ))}
      </StepFlow>
      {!owner && (
        <div
          className={pwClass('pw-banner pw-banner-warn')}
          role="status"
          data-pw-banner="not-owner"
        >
          {tr('platform.ui.migration.notOwner')}
        </div>
      )}
      <div
        className={pwClass('pw-segmented')}
        role="tablist"
        aria-label={tr('platform.ui.migration.way')}
      >
        <Button
          variant="plain"
          type="button"
          role="tab"
          aria-selected={way === 'out'}
          data-pm-way="out"
          className={pwClass(`pw-segment${way === 'out' ? ' is-on' : ''}`)}
          disabled={!owner}
          onClick={() => setWay('out')}
        >
          <MoveMark /> {tr('platform.ui.migration.wayOut')}
        </Button>
        <Button
          variant="plain"
          type="button"
          role="tab"
          aria-selected={way === 'in'}
          data-pw-way="in"
          className={pwClass(`pw-segment${way === 'in' ? ' is-on' : ''}`)}
          onClick={() => setWay('in')}
        >
          {tr('platform.ui.migration.wayIn')}
        </Button>
      </div>
      {state.status === 'loading' && way === 'out' && <Skeleton rows={4} />}
      {state.status === 'failed' && way === 'out' && (
        <Failure failure={state.failure} again={state.again} />
      )}
      {way === 'out' && state.status === 'ready' && owner && (
        <MoveOut spaceId={spaceId} state={state.data} again={state.again} />
      )}
      {way === 'in' && <MoveIn />}
      <p className={pwClass('pw-muted pw-small')} data-pw-migration-note>
        {tr('platform.ui.migration.notCarried')}
      </p>
    </div>
  )
}

function MoveOut({
  spaceId,
  state,
  again,
}: {
  spaceId: string
  state: {
    state: 'here' | 'leaving' | 'gone'
    moved?: { to?: string; from?: string; moved_at?: string }
  }
  again: () => void
}) {
  const tr = useTr()
  const { client, capabilities, space } = useSurface()
  const [busy, setBusy] = useState(false)
  const [sha, setSha] = useState<string | null>(null)
  const [receipt, setReceipt] = useState('')
  const [failure, setFailure] = useState<string | null>(null)

  const take = (): void => {
    setBusy(true)
    client
      .exportBundle(spaceId)
      .then((bundle) => {
        setSha(bundle.sha256)
        const link = document.createElement('a')
        link.href = URL.createObjectURL(bundle.bytes)
        link.download = `${spaceId}.cwspace.tar.zst`
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
      })
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => {
        setBusy(false)
        again()
      })
  }
  const complete = (): void => {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(receipt) as Record<string, unknown>
    } catch {
      setFailure(tr('platform.ui.migration.notAReceipt'))
      return
    }
    setBusy(true)
    client
      .migrationComplete(spaceId, parsed)
      .then(() => again())
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }
  const to = state.moved?.to
  const away = typeof to === 'string' ? safeHref(to) || to : null

  return (
    <div className={pwClass('pw-stack')} data-pw-move-state={state.state}>
      <dl className={pwClass('pw-facts pw-facts-side')}>
        <dt>{tr('platform.ui.migration.source')}</dt>
        <dd>
          {tr('platform.ui.host.this', {
            kind: capabilities ? tr(`platform.ui.host.${capabilities.kind}`) : '',
            storage: capabilities?.storage.dialect ?? '',
          })}
        </dd>
        <dt>{tr('platform.ui.migration.target')}</dt>
        <dd>{state.state === 'gone' && away ? away : tr('platform.ui.migration.anotherHost')}</dd>
      </dl>
      {state.state === 'here' && (
        <>
          <Markdown
            text={tr('platform.ui.migration.outExplain', { name: space?.name ?? '' })}
            bare
          />
          <Button variant="primary" disabled={busy} data-pw-export onClick={take}>
            {tr('platform.ui.migration.export')}
          </Button>
        </>
      )}
      {state.state === 'leaving' && (
        <>
          <div className={pwClass('pw-banner pw-banner-warn')} role="status" data-pw-state="moving">
            {tr('platform.ui.migration.frozen')}
          </div>
          {sha && (
            <p className={pwClass('pw-muted')} data-pw-sha>
              sha256 {sha}
            </p>
          )}
          <label className={pwClass('pw-field')}>
            <span>{tr('platform.ui.migration.receipt')}</span>
            <Textarea
              rows={6}
              value={receipt}
              data-pw-receipt
              spellCheck={false}
              placeholder={tr('platform.ui.migration.receiptPlaceholder')}
              onChange={(event) => setReceipt(event.target.value)}
            />
          </label>
          <div className={pwClass('pw-form-row')}>
            <Button
              variant="primary"
              disabled={busy || !receipt.trim()}
              data-pw-complete
              onClick={complete}
            >
              {tr('platform.ui.migration.complete')}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              data-pw-cancel
              onClick={() =>
                client
                  .migrationCancel(spaceId)
                  .then(again)
                  .catch((error: unknown) => setFailure(String(error)))
              }
            >
              {tr('platform.ui.migration.cancel')}
            </Button>
          </div>
        </>
      )}
      {state.state === 'gone' && (
        <>
          <div className={pwClass('pw-banner')} role="status" data-pw-state="gone">
            {tr('platform.ui.migration.hasMoved', {
              host: away ?? '',
              when: state.moved?.moved_at ?? '',
            })}
          </div>
          <Markdown text={tr('platform.ui.migration.keptHere')} bare />
        </>
      )}
      {failure && (
        <p className={pwClass('pw-error')} role="alert">
          {failure}
        </p>
      )}
    </div>
  )
}

function MoveIn() {
  const tr = useTr()
  const { client: platform, go, me, space, accounts } = useSurface()
  // The destination that staged the bundle owns all following import steps, even before membership exists.
  const [client] = useState(() => accounts?.inSpace(space?.space_id)?.client ?? platform)
  const [stage, setStage] = useState<'pick' | 'map' | 'done'>('pick')
  const [status, setStatus] = useState<ImportStatusView | null>(null)
  const [mapping, setMapping] = useState<Record<string, string>>({})
  const [receipt, setReceipt] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const read = (file: File | undefined): void => {
    if (!file) return
    setBusy(true)
    file
      .arrayBuffer()
      .then((bytes) => client.importBundle(bytes))
      .then((answer) => {
        setStatus(answer)
        setStage('map')
        const first: Record<string, string> = {}
        for (const account of answer.accounts)
          if (account.becomes) first[account.account_id] = account.becomes.account_id
        setMapping(first)
      })
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }
  const commit = (): void => {
    if (!status) return
    setBusy(true)
    client
      .importCommit(status.space_id, mapping)
      .then(() => client.importActivate(status.space_id))
      .then((signed) => {
        setReceipt(JSON.stringify(signed, null, 2))
        setStage('done')
      })
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }
  const discard = (): void => {
    if (!status) return
    setBusy(true)
    client
      .importDiscard(status.space_id)
      .then(() => {
        setStatus(null)
        setStage('pick')
      })
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }

  return (
    <div className={pwClass('pw-stack')} data-pw-import-stage={stage}>
      {stage === 'pick' && (
        <>
          <Markdown text={tr('platform.ui.migration.inExplain')} bare />
          <FileInput
            buttonVariant="primary"
            browseLabel={
              <>
                <Upload /> {tr('platform.ui.migration.pick')}
              </>
            }
            accept=".zst,.tar,application/x-tar+zstd,application/octet-stream"
            aria-label={tr('platform.ui.migration.pick')}
            data-pw-import-file
            disabled={busy}
            onChange={(event) => {
              read(event.target.files?.[0])
              event.target.value = ''
            }}
          />
        </>
      )}
      {status && stage !== 'pick' && (
        <>
          <h3 className={pwClass('pw-title pw-title-sm')}>{status.name}</h3>
          <p className={pwClass('pw-muted')}>
            {tr('platform.ui.migration.cameFrom', {
              host: status.from.domain ?? status.from.public_url ?? status.from.node_id ?? '',
            })}
            {' · '}
            {tr('platform.ui.migration.exportedAt', { when: status.exported_at })}
          </p>
          <div className={pwClass('pw-banner')} role="status" data-pw-verified>
            {tr('platform.ui.migration.verified', {
              docs: String(status.counts['documents'] ?? 0),
              items: String(status.counts['work_items'] ?? 0),
              blobs: String(status.counts['blobs'] ?? 0),
            })}
          </div>
          <ul className={pwClass('pw-counts')}>
            {Object.entries(status.counts)
              .filter(([, count]) => count > 0)
              .map(([table, count]) => (
                <li key={table}>
                  {tr(COUNTS[table] ?? 'platform.ui.migration.count.other', {
                    n: String(count),
                    table,
                  })}
                </li>
              ))}
          </ul>
          {status.stage === 'staged' && (
            <>
              <h3>{tr('platform.ui.migration.mapping')}</h3>
              <p className={pwClass('pw-muted')}>{tr('platform.ui.migration.mappingWhy')}</p>
              <ul className={pwClass('pw-people pw-people-tall')}>
                {status.accounts.map((account) => {
                  const mineHere = account.account_id === me.account.account_id
                  return (
                    <li
                      key={account.account_id}
                      className={pwClass('pw-person')}
                      data-pw-map={account.account_id}
                    >
                      <Avatar name={account.display_name} id={account.account_id} size={24} />
                      <span className={pwClass('pw-person-name')}>
                        @{account.handle}@{account.home_domain}
                        {account.role ? ` · ${tr(`platform.ui.role.${account.role}`)}` : ''}
                      </span>
                      {account.becomes && !mineHere ? (
                        <Tag tone="success" data-pw-matched>
                          {tr('platform.ui.migration.matched', {
                            who: `@${account.becomes.handle}@${account.becomes.home_domain}`,
                          })}
                        </Tag>
                      ) : null}
                      {mineHere ? (
                        <Tag tone="accent">{tr('platform.ui.migration.you')}</Tag>
                      ) : (
                        <Select
                          aria-label={tr('platform.ui.migration.mapTo', { who: account.handle })}
                          value={mapping[account.account_id] ?? account.account_id}
                          onChange={(next) =>
                            setMapping((before) => ({
                              ...before,
                              [account.account_id]: next,
                            }))
                          }
                          options={[
                            {
                              value: account.account_id,
                              label: tr('platform.ui.migration.keepNew'),
                            },
                            ...[...(account.becomes ? [account.becomes] : []), ...account.matches]
                              .filter((one) => one.account_id !== account.account_id)
                              .filter(
                                (one, at, all) =>
                                  all.findIndex((other) => other.account_id === one.account_id) ===
                                  at,
                              )
                              .map((one) => ({
                                value: one.account_id,
                                label: `@${one.handle}@${one.home_domain}`,
                              })),
                          ]}
                        />
                      )}
                    </li>
                  )
                })}
              </ul>
              <div className={pwClass('pw-form-row')}>
                <Button variant="primary" disabled={busy} data-pw-commit onClick={commit}>
                  {tr('platform.ui.migration.commit')}
                </Button>
                <Button variant="ghost" disabled={busy} data-pw-discard onClick={discard}>
                  {tr('platform.ui.migration.discard')}
                </Button>
              </div>
            </>
          )}
          {stage === 'done' && (
            <>
              <div className={pwClass('pw-banner')} role="status" data-pw-activated>
                {tr('platform.ui.migration.activated')}
              </div>
              <pre className={pwClass('pw-receipt')} data-pw-receipt-out>
                {receipt}
              </pre>
              <div className={pwClass('pw-form-row')}>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => navigator.clipboard?.writeText(receipt).catch(() => undefined)}
                >
                  <Copy /> {tr('platform.ui.share.copy')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  data-pw-open-moved
                  onClick={() => go({ view: 'overview', space_id: status.space_id })}
                >
                  {tr('platform.ui.migration.openSpace')}
                </Button>
              </div>
              <Markdown text={tr('platform.ui.migration.bringBack')} bare />
            </>
          )}
        </>
      )}
      {failure && (
        <div role="alert" data-pw-import-refused>
          <Failure failure={new PlatformFailure(400, 'space_migration_bundle_invalid', failure)} />
        </div>
      )}
    </div>
  )
}
