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
import { pwClass } from '../classes.js'
import { useMemo, useRef, useState } from 'react'
import { blocksOf } from '../markdownBlocks.js'
import { agoOf } from '../models.js'
import { useTr, type Translate } from '../../i18n.js'

import type { EdgeView, ProjectionView, SuggestionView, ThreadView } from '../types.js'
import { Button, Tag, EmptyState, Skeleton } from '../../primitives/index.js'
import { Failure } from '../ui/controls.js'
import { ObjectCards } from '../ui/cards.js'
import { ShareDialog } from '../ui/dialogs.js'
import { Discussion } from '../ui/discussion.js'
import { Markdown, type Deciding } from '../ui/Markdown.js'
import { ChevronDown, List, Pencil } from '../../icons/index.js'
import { HostMark, PageHead, useFollow } from '../ui/shell.js'
import { DocOutline } from '../ui/outline.js'
import { NONE, useDrawerPanels, useLoad, useSurface } from '../surface.js'
import type { RenderCollabEditor, RenderDocumentTitle } from '../collabEditorSlot.js'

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

export function Doc({
  uri,
  renderCollabEditor,
  renderDocumentTitle,
}: {
  uri: string
  renderCollabEditor?: RenderCollabEditor
  renderDocumentTitle?: RenderDocumentTitle
}) {
  const tr = useTr()
  const { client, space, me, go, showDrawer } = useSurface()
  const follow = useFollow()
  const spaceId = space?.space_id ?? ''
  const doc = useLoad(spaceId, `doc:${uri}`, () => client.run<ProjectionView>(uri, 'doc.read'))
  const help = useLoad(spaceId, `help:${uri}`, () => client.help(uri))
  const links = useLoad(spaceId, `links:${uri}`, () =>
    client.run<{ edges: EdgeView[]; external: unknown[] }>(uri, 'doc.links'),
  )
  const comments = useLoad(spaceId, `comments:${uri}`, () =>
    client.run<{ threads: ThreadView[] }>(uri, 'doc.comments'),
  )
  const threadList = comments.status === 'ready' ? comments.data.threads : undefined
  const refreshComments = comments.again
  const open = useLoad(spaceId, `suggestions:${uri}`, () =>
    client.run<{ suggestions: SuggestionView[] }>(uri, 'doc.suggestion.list', { status: 'open' }),
  )
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [manualSuggest, setManualSuggest] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [sharing, setSharing] = useState(false)
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null)
  const body = useRef<null | {
    focusStart(): void
    focusAnchor?(blockId: string, from: number | null, to: number | null): void
  }>(null)
  const pendingAnchor = useRef<{
    block_id: string
    from?: number
    to?: number
    quote_text?: string
  } | null>(null)
  const can = (action: string): boolean =>
    help.status === 'ready' && help.data.actions.some((one) => one.name === action)
  const editable = can('doc.patch_blocks')
  const levels = help.status === 'ready' ? (help.data.permissions ?? []) : []
  // Who may only suggest may not change the text outright: they write what they would add, as a suggestion.
  const suggestOnly = editable && !levels.includes('edit')
  const canEdit = levels.includes('edit')
  const suggestMode = suggestOnly || manualSuggest
  const canDecide = can('doc.suggestion.decide') && levels.includes('approve')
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
  // Read again when the account's rights have been read: what it may say is not known before then.
  const canComment = can('doc.comment')
  const canResolve = can('doc.comment.resolve')
  const incoming = useMemo(() => edges.filter((edge) => edge.direction === 'in'), [edges])
  const outgoing = edges.filter((edge) => edge.direction === 'out')
  const discussion = useMemo(
    () => (
      <Discussion
        uri={uri}
        load={() => client.run<{ threads: ThreadView[] }>(uri, 'doc.comments')}
        threads={threadList}
        say={
          canComment
            ? async (text) => {
                const anchor = pendingAnchor.current
                pendingAnchor.current = null
                const sent = await client.run(uri, 'doc.comment', {
                  text,
                  ...(anchor ? { anchor } : {}),
                })
                refreshComments()
                return sent
              }
            : undefined
        }
        onAnchor={(thread) => {
          const passage = thread.passage
          if (passage && passage.status !== 'orphaned')
            body.current?.focusAnchor?.(passage.block_id, passage.from, passage.to)
        }}
        resolve={
          canResolve
            ? (threadId) => client.run(uri, 'doc.comment.resolve', { thread_id: threadId })
            : undefined
        }
      />
    ),
    [uri, client, canComment, canResolve, threadList, refreshComments],
  )

  useDrawerPanels(
    useMemo(
      () => ({
        outline: {
          label: tr('platform.ui.doc.outline'),
          body: <DocOutline />,
        },
        backrefs: {
          label: tr('platform.ui.drawer.backrefs', { n: incoming.length }),
          body: (
            <div className={pwClass('pw-stack')}>
              <ObjectCards uris={incoming.map((edge) => edge.other_uri)} compact />
              {incoming.length === 0 && <EmptyState message={tr('platform.ui.doc.noBackrefs')} />}
            </div>
          ),
        },
        discussion: {
          label: tr('platform.ui.doc.discussionTab'),
          body: discussion,
        },
      }),
      [incoming, discussion],
    ),
  )

  if (doc.status === 'failed') return <Failure failure={doc.failure} again={doc.again} />
  return (
    <div className={pwClass('pw-page')} data-pw-page="doc" data-pw-uri={uri}>
      <PageHead
        crumbs={[
          { label: space?.name ?? '', go: () => go({ view: 'overview', space_id: spaceId }) },
          { label: tr('platform.ui.group.doc') },
          { label: said?.frontmatter.title ?? tr('platform.ui.common.loading') },
        ]}
        right={
          <>
            {said && (
              <span className={pwClass('pw-head-optional')}>
                <Tag tone="neutral">v{said.version}</Tag>
              </span>
            )}
            <span className={pwClass('pw-head-host')}>
              <HostMark domain={space?.host_domain ?? ''} />
            </span>
            {said && said.frontmatter.open_suggestions ? (
              <span className={pwClass('pw-head-optional')}>
                <Tag tone="warning">
                  {tr('platform.ui.doc.openSuggestions', {
                    n: String(said.frontmatter.open_suggestions),
                  })}
                </Tag>
              </span>
            ) : null}
            <Button size="sm" variant="primary" data-pw-share onClick={() => setSharing(true)}>
              {tr('platform.ui.share.short')}
            </Button>
          </>
        }
      />
      <div className={pwClass('pw-doc-toolbar')} data-cw-doc-toolbar ref={setToolbarHost} />
      <div className={pwClass('pw-doc-body')}>
        {doc.status === 'loading' && <Skeleton rows={8} />}
        {said && (
          <>
            <div className={pwClass('pw-doc-head')}>
              {renderDocumentTitle?.({
                title: said.frontmatter.title ?? '',
                canRename: can('doc.rename'),
                save: (next) =>
                  client.run(uri, 'doc.rename', { title: next }).then(() => doc.again()),
                enterBody: () => body.current?.focusStart(),
              })}
              <p className={pwClass('pw-doc-meta')} data-pw-doc-meta>
                {said.frontmatter.updated_at && (
                  <span>
                    {tr('platform.ui.doc.updatedAt', {
                      time: agoOf(said.frontmatter.updated_at, Date.now(), agoWords(tr)),
                    })}
                  </span>
                )}
                {said.frontmatter.updated_by && (
                  <>
                    <span className={pwClass('pw-doc-meta-sep')} aria-hidden="true">
                      ·
                    </span>
                    <span>
                      {said.frontmatter.updated_by.replace(/^@/, '').split('@')[0] ||
                        said.frontmatter.updated_by}
                    </span>
                  </>
                )}
                {(said.frontmatter.access_tags ?? []).length > 0 && (
                  <span className={pwClass('pw-doc-tags')}>
                    {(said.frontmatter.access_tags ?? []).map((tag) => (
                      <span key={tag} className={pwClass('pw-pill')} data-pw-tag={tag}>
                        #{tag}
                      </span>
                    ))}
                  </span>
                )}
              </p>
            </div>
            {space?.moving?.state === 'leaving' && (
              <div
                className={pwClass('pw-banner pw-banner-warn')}
                role="status"
                data-pw-state="moving"
              >
                {tr('platform.ui.state.movingDocument')}
              </div>
            )}
            {suggestMode && (
              <div
                className={pwClass('pw-banner pw-banner-warn pw-suggest-banner')}
                role="status"
                data-pw-suggest-banner
              >
                <span>
                  {tr(
                    suggestOnly
                      ? 'platform.ui.doc.suggestBannerForced'
                      : 'platform.ui.doc.suggestBanner',
                  )}
                </span>
                {canEdit && (
                  <Button size="sm" onClick={() => setManualSuggest(false)}>
                    {tr('platform.ui.doc.suggestExit')}
                  </Button>
                )}
              </div>
            )}
            {renderCollabEditor?.({
              client,
              uri,
              editable,
              name: me.account.display_name,
              accountId: me.account.account_id,
              variant: 'document',
              toolbarHost,
              toolbarEnd: (
                <>
                  {canEdit && (
                    <Button
                      variant="plain"
                      type="button"
                      className={pwClass('pw-editor-mode')}
                      data-pw-suggest-toggle
                      aria-pressed={manualSuggest}
                      onClick={() => setManualSuggest((before) => !before)}
                    >
                      <Pencil size={12} />
                      {tr(
                        manualSuggest ? 'platform.ui.doc.suggestMode' : 'platform.ui.doc.editMode',
                      )}
                      <ChevronDown size={12} />
                    </Button>
                  )}
                  <Button
                    variant="plain"
                    type="button"
                    className={pwClass('pw-editor-outline')}
                    data-pw-outline
                    onClick={() => showDrawer('outline')}
                  >
                    <List size={13} />
                    {tr('platform.ui.doc.outline')}
                  </Button>
                </>
              ),
              onReady: (handle) => {
                body.current = handle
              },
              onOpenLink: (target) => follow(target),
              onUploadImage: async (file) => {
                const uploaded = await client.uploadDocImage(
                  uri,
                  { name: file.name, type: file.type },
                  file,
                )
                return {
                  uri: uploaded.node.uri ?? `obj:drive:${spaceId}:${uploaded.node.node_id}`,
                  alt: file.name.replace(/\.[^.]+$/, ''),
                }
              },
              onComment: canComment
                ? (anchor) => {
                    pendingAnchor.current = anchor
                    showDrawer('discussion')
                  }
                : undefined,
              comments: threadList,
              suggestMode,
              suggestions: waiting,
              canDecideSuggestions: canDecide,
              suggestionBusy: busy,
              onDecideSuggestion: (id, decision) => deciding.decide(id, decision),
              onOpenDiscussion: () => showDrawer('discussion'),
            })}
            {waiting.length > 0 && (
              <section
                className={pwClass('pw-section')}
                aria-label={tr('platform.ui.suggestion.title')}
              >
                <h2 className={pwClass('pw-section-title')}>
                  {tr('platform.ui.suggestion.open', { n: String(waiting.length) })}
                </h2>
                <Markdown text={cardsText(cards)} deciding={deciding} />
              </section>
            )}
            {outgoing.length > 0 && (
              <section className={pwClass('pw-section')} aria-label={tr('platform.ui.doc.linked')}>
                <h2 className={pwClass('pw-section-title')}>{tr('platform.ui.doc.linked')}</h2>
                <ObjectCards uris={outgoing.map((edge) => edge.other_uri)} />
              </section>
            )}
          </>
        )}
        {failure && (
          <p className={pwClass('pw-error')} role="alert">
            {failure}
          </p>
        )}
      </div>
      {sharing && <ShareDialog uri={uri} close={() => setSharing(false)} />}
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
