import { useState } from 'react'
import type { Platform } from '../client/accounts.js'
import { failureOf, type PlatformFailure } from '../client/protocol.js'
import { tr } from '../strings.js'
import { objectUri } from '../client/uri.js'
import { blocksOf } from '../markdownBlocks.js'
import { SuggestionBlock } from './Markdown.js'
import type { ProposalView, ProjectionView } from '../types.js'
import { Button, Failure } from './atoms.js'
import { stateCalled } from './labels.js'
import { useLoad, useSurface } from './surface.js'

const decisions = [
  ['approve', 'primary', 'platform.ui.inbox.approveClose'],
  ['request_changes', 'default', 'platform.ui.inbox.returnForChanges'],
  ['reject', 'ghost', 'platform.ui.inbox.reject'],
] as const

/** The reviewer and the proposal must be read through the same session that decides. */
export function Decisions({
  client,
  spaceId,
  uri,
  proposal,
  done,
  readOnly,
}: {
  client: Platform
  spaceId: string
  uri: string
  proposal: ProposalView
  done?: () => void
  readOnly: boolean
}) {
  const { versions, offline } = useSurface()
  const rights = useLoad(spaceId, `rights:${uri}`, () => client.help(uri))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<PlatformFailure | null>(null)
  const check = failure?.code === 'response_lost' || failure?.kind === 'conflict'
  const [retryError, setRetryError] = useState<PlatformFailure | null>(null)
  const blocked = busy || offline || readOnly || check
  async function decide(verb: string) {
    if (blocked) return
    setBusy(true)
    setFailure(null)
    setRetryError(null)
    try {
      await client.run(uri, `proposal.${verb}`, {})
      versions.bump(spaceId)
      versions.bump('inbox')
      done?.()
    } catch (error) {
      setFailure(failureOf(error))
      setBusy(false)
    }
  }
  async function refresh() {
    setBusy(true)
    try {
      const current = await client.run<ProposalView>(uri, 'proposal.read')
      if (current.status === 'pending') {
        setFailure(null)
      }
      versions.bump(spaceId)
      versions.bump('inbox')
    } catch (error) {
      setRetryError(failureOf(error))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {proposal.actions.map((action, index) =>
        action['type'] === 'doc.accept_suggestion' &&
        typeof action['doc_id'] === 'string' &&
        typeof action['suggestion_id'] === 'string' ? (
          <Revision
            key={index}
            client={client}
            spaceId={spaceId}
            docId={action['doc_id']}
            suggestionId={action['suggestion_id']}
          />
        ) : (
          <span key={index} className="pw-muted" data-pw-change-preview>
            {action['type'] === 'work.transition' && typeof action['status'] === 'string'
              ? `${tr('platform.ui.proposal.moveTo')} → ${stateCalled([], action['status'])}`
              : [action['type'], action['suggestion_id']]
                  .filter((value) => typeof value === 'string')
                  .join(' · ')}
          </span>
        ),
      )}
      {rights.status === 'failed' && <Failure failure={rights.failure} again={rights.again} />}
      {rights.status === 'ready' &&
        decisions.map(
          ([verb, variant, label]) =>
            rights.data.actions.some((action) => action.name === `proposal.${verb}`) && (
              <Button
                key={verb}
                variant={variant}
                small
                disabled={blocked}
                data-pw-decision={verb}
                onClick={() => void decide(verb)}
              >
                {tr(label)}
              </Button>
            ),
        )}
      {failure && <Failure failure={failure} />}
      {retryError && <Failure failure={retryError} />}
      {check && (
        <Button small disabled={busy || offline} onClick={() => void refresh()}>
          {tr('platform.ui.context.refresh')}
        </Button>
      )}
    </>
  )
}

/** Show only the proposed change, never unrelated text in the projection. */
function Revision({
  client,
  spaceId,
  docId,
  suggestionId,
}: {
  client: Platform
  spaceId: string
  docId: string
  suggestionId: string
}) {
  const uri = objectUri('doc', spaceId, docId)
  const doc = useLoad(spaceId, `review:${uri}`, () => client.run<ProjectionView>(uri, 'doc.read'))
  if (doc.status === 'loading') return <span>{tr('platform.ui.common.loading')}</span>
  if (doc.status === 'failed') return <Failure failure={doc.failure} again={doc.again} />
  const block = blocksOf(doc.data.body_markdown).find(
    (one) => one.t === 'suggestion' && one.id === suggestionId,
  )
  return block?.t === 'suggestion' ? (
    <SuggestionBlock block={block} />
  ) : (
    <span>{tr('platform.ui.context.diffMissing')}</span>
  )
}
