/*
 * A document: the text itself, written together, and around it what a
 * document collects — the revision suggestions waiting in it, what links to
 * it and what it links to, and the discussion under it.
 *
 * A suggestion is shown twice, and is the same suggestion both times: in the
 * text, as words marked to be added and words marked to go, and under the
 * text, as a card with one red side and one green side and two buttons.
 * Taking it or turning it down is asked of the host, which changes the
 * document itself; every editor open on it, this one included, is given the
 * change.
 */
import { useMemo, useState } from 'react'
import { blocksOf } from '../markdownBlocks.js'
import { tr } from '../strings.js'
import type { EdgeView, ProjectionView, SuggestionView, ThreadView } from '../types.js'
import { Button, Chip, Empty, Failure, Skeleton } from '../ui/atoms.js'
import { ObjectCards } from '../ui/cards.js'
import { ShareDialog } from '../ui/dialogs.js'
import { Discussion } from '../ui/discussion.js'
import { Markdown, type Deciding } from '../ui/Markdown.js'
import { HostMark, PageHead } from '../ui/shell.js'
import { NONE, useDrawerPanels, useLoad, useSurface } from '../ui/surface.js'
import { CollabEditor } from '../editor/CollabEditor.js'

/** The suggestions as the host wrote them in the document, as blocks again — to be read once more where they are shown apart from it. */
const cardsText = (blocks: ReturnType<typeof blocksOf>): string =>
  blocks
    .map((block) =>
      block.t === 'suggestion'
        ? `~~~suggestion id=${block.id} author=${block.author}\n<<<\n${block.before}\n===\n${block.after}\n>>>\n~~~`
        : '',
    )
    .filter(Boolean)
    .join('\n\n')

export function Doc({ uri }: { uri: string }) {
  const { client, space, me, showDrawer, go } = useSurface()
  const spaceId = space?.space_id ?? ''
  const doc = useLoad(spaceId, `doc:${uri}`, () => client.run<ProjectionView>(uri, 'doc.read'))
  const help = useLoad(spaceId, `help:${uri}`, () => client.help(uri))
  const links = useLoad(spaceId, `links:${uri}`, () =>
    client.run<{ edges: EdgeView[]; external: unknown[] }>(uri, 'doc.links'),
  )
  const open = useLoad(spaceId, `suggestions:${uri}`, () =>
    client.run<{ suggestions: SuggestionView[] }>(uri, 'doc.suggestion.list', { status: 'open' }),
  )
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [draft, setDraft] = useState('')
  const [where, setWhere] = useState<'end' | 'start'>('end')
  const [failure, setFailure] = useState<string | null>(null)
  const [sharing, setSharing] = useState(false)
  const can = (action: string): boolean =>
    help.status === 'ready' && help.data.actions.some((one) => one.name === action)
  const editable = can('doc.patch_blocks')
  const levels = help.status === 'ready' ? (help.data.permissions ?? []) : []
  // Who may only suggest may not change the text outright: they write what they would add, as a suggestion.
  const suggestOnly = editable && !levels.includes('edit')
  const canDecide = can('doc.suggestion.decide')
  const said = doc.status === 'ready' ? doc.data : null
  const edges: readonly EdgeView[] = links.status === 'ready' ? links.data.edges : NONE
  const waiting: readonly SuggestionView[] = open.status === 'ready' ? open.data.suggestions : NONE
  const cards = useMemo(
    () =>
      said
        ? blocksOf(said.body_markdown)
            .filter((block) => block.t === 'suggestion')
            .filter((block) => waiting.some((one) => one.suggestion_id === block.id))
        : [],
    [said, waiting],
  )
  const deciding = useMemo<Deciding>(
    () => ({
      canDecide: waiting.some((one) => one.status === 'open') && canDecide,
      busy,
      decide: (id, decision) => {
        setBusy((before) => new Set(before).add(id))
        // Asked of the suggestion by name, and not of a version: while others
        // write, the version the page read is already behind, and a decision
        // on a suggestion is the same decision whatever was typed since.
        client
          .run(uri, 'doc.suggestion.decide', {
            suggestion_id: id,
            decision,
          })
          .catch((error: unknown) =>
            setFailure(error instanceof Error ? error.message : tr('platform.ui.common.notDone')),
          )
          .finally(() =>
            setBusy((before) => {
              const next = new Set(before)
              next.delete(id)
              return next
            }),
          )
      },
    }),
    [busy, canDecide, said, uri, waiting],
  )
  const suggest = (): void => {
    if (!draft.trim()) return
    client
      .run(uri, 'doc.patch_blocks', {
        mode: 'suggestion',
        ops: [{ op: 'insert', where, markdown: draft.trim() }],
      })
      .then(() => setDraft(''))
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : tr('platform.ui.common.notDone')),
      )
  }
  // Read again when the account's rights have been read: what it may say is not known before then.
  const canComment = can('doc.comment')
  const canResolve = can('doc.comment.resolve')
  const discussion = useMemo(
    () => (
      <Discussion
        uri={uri}
        load={() => client.run<{ threads: ThreadView[] }>(uri, 'doc.comments')}
        say={canComment ? (text) => client.run(uri, 'doc.comment', { text }) : undefined}
        resolve={
          canResolve
            ? (threadId) => client.run(uri, 'doc.comment.resolve', { thread_id: threadId })
            : undefined
        }
      />
    ),
    [uri, client, canComment, canResolve],
  )

  useDrawerPanels(
    useMemo(
      () => ({
        backrefs: {
          label: tr('platform.ui.drawer.backrefs', { n: edges.length }),
          body: (
            <div className="pw-stack">
              <ObjectCards uris={edges.map((edge) => edge.other_uri)} compact />
              {edges.length === 0 && <Empty title={tr('platform.ui.doc.noBackrefs')} />}
            </div>
          ),
        },
        discussion: {
          label: tr('platform.ui.drawer.discussion', { n: waiting.length }),
          body: (
            <div className="pw-stack">
              {waiting.length > 0 && <Markdown text={cardsText(cards)} deciding={deciding} />}
              {discussion}
            </div>
          ),
        },
      }),
      [edges, waiting.length, cards, deciding, discussion],
    ),
  )

  if (doc.status === 'failed') return <Failure failure={doc.failure} again={doc.again} />
  return (
    <div className="pw-page" data-pw-page="doc" data-pw-uri={uri}>
      <PageHead
        crumbs={[
          { label: space?.name ?? '', go: () => go({ view: 'overview', space_id: spaceId }) },
          { label: said?.frontmatter.title ?? tr('platform.ui.common.loading') },
        ]}
        right={
          <>
            {said && <Chip tone="neutral">v{said.version}</Chip>}
            <span className="pw-head-host">
              <HostMark domain={space?.host_domain ?? ''} />
            </span>
            {said && said.frontmatter.open_suggestions ? (
              <Chip tone="warn">
                {tr('platform.ui.doc.openSuggestions', {
                  n: String(said.frontmatter.open_suggestions),
                })}
              </Chip>
            ) : null}
            <Button small variant="primary" data-pw-share onClick={() => setSharing(true)}>
              {tr('platform.ui.share.title')}
            </Button>
          </>
        }
      />
      {doc.status === 'loading' && <Skeleton rows={8} />}
      {said && (
        <>
          <h1 className="pw-title">
            {said.frontmatter.title || tr('platform.ui.common.untitled')}
          </h1>
          {space?.moving?.state === 'leaving' && (
            <div className="pw-banner pw-banner-warn" role="status" data-pw-state="moving">
              {tr('platform.ui.state.movingDocument')}
            </div>
          )}
          {/* Who may only suggest writes in the box below and not in the page: a change of theirs
              that is not a suggestion is one the host refuses the connection for. */}
          <CollabEditor
            client={client}
            uri={uri}
            editable={editable && !suggestOnly}
            name={me.account.display_name}
          />
          {suggestOnly && (
            <form
              className="pw-suggest-box"
              data-pw-suggest-box
              onSubmit={(event) => {
                event.preventDefault()
                suggest()
              }}
            >
              <textarea
                rows={4}
                value={draft}
                maxLength={20_000}
                placeholder={tr('platform.ui.doc.suggestPlaceholder')}
                aria-label={tr('platform.ui.doc.suggestPlaceholder')}
                onChange={(event) => setDraft(event.target.value)}
              />
              <div className="pw-form-row">
                <select
                  value={where}
                  aria-label={tr('platform.ui.doc.suggestWhere')}
                  onChange={(event) => setWhere(event.target.value as typeof where)}
                >
                  <option value="end">{tr('platform.ui.doc.suggestAt.end')}</option>
                  <option value="start">{tr('platform.ui.doc.suggestAt.start')}</option>
                </select>
                <Button variant="primary" small type="submit" disabled={!draft.trim()}>
                  {tr('platform.ui.doc.suggest')}
                </Button>
              </div>
            </form>
          )}
          <section className="pw-section" aria-label={tr('platform.ui.suggestion.title')}>
            <h2 className="pw-section-title">
              {tr('platform.ui.suggestion.open', { n: String(waiting.length) })}
            </h2>
            {waiting.length === 0 ? (
              <p className="pw-muted">{tr('platform.ui.suggestion.none')}</p>
            ) : (
              <Markdown text={cardsText(cards)} deciding={deciding} />
            )}
          </section>
          {edges.length > 0 && (
            <section className="pw-section" aria-label={tr('platform.ui.doc.linked')}>
              <h2 className="pw-section-title">{tr('platform.ui.doc.linked')}</h2>
              <ObjectCards uris={edges.map((edge) => edge.other_uri)} />
            </section>
          )}
          <section
            className="pw-section"
            aria-label={tr('platform.ui.drawer.discussion', { n: '' }).trim()}
          >
            <h2 className="pw-section-title">
              {tr('platform.ui.drawer.discussion', { n: '' }).trimEnd()}
              <button
                type="button"
                className="pw-link-button"
                data-pw-open-drawer
                onClick={() => showDrawer('discussion')}
              >
                {tr('platform.ui.common.openDrawer')}
              </button>
            </h2>
            {discussion}
          </section>
        </>
      )}
      {failure && (
        <p className="pw-error" role="alert">
          {failure}
        </p>
      )}
      {sharing && <ShareDialog uri={uri} close={() => setSharing(false)} />}
    </div>
  )
}
