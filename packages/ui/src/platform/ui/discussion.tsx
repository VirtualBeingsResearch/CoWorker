/*
 * A discussion on one thing: what was said, in threads, and a box to say
 * something with. The same piece is under a document and under a piece of
 * work, and everybody in it is shown the same way.
 */
import { pwClass } from '../classes.js'
import { useMemo, useState, type ReactNode } from 'react'
import { agoOf } from '../models.js'
import { useTr, type Translate } from '../../i18n.js'

import type { CommentView, ThreadView } from '../types.js'
import { Avatar, Button, EmptyState, Skeleton, Textarea } from '../../primitives/index.js'
import { Failure } from './controls.js'
import { Markdown } from './Markdown.js'
import { useLoad, useNames, useSurface } from '../surface.js'

const agoWords = (tr: Translate) => ({
  justNow: tr('platform.ui.time.justNow'),
  minutesAgo: tr('platform.ui.time.minutesAgo'),
  hoursAgo: tr('platform.ui.time.hoursAgo'),
  daysAgo: tr('platform.ui.time.daysAgo'),
  on: tr('platform.ui.time.on'),
})

/** One thread: what was said in it, in the order it was said, and — under it — what can still be done with it. */
export function Thread({
  thread,
  nameOf,
  onAnchor,
  children,
}: {
  thread: ThreadView
  nameOf: (id: string) => string
  onAnchor?: (thread: ThreadView) => void
  children?: ReactNode
}) {
  const tr = useTr()
  const said = thread.comments.filter((comment) => !comment.deleted_at)
  const anchor = thread.anchor ?? thread.thread.anchor
  if (said.length === 0) return null
  return (
    <li
      className={pwClass('pw-thread')}
      data-pw-thread={thread.thread.thread_id}
      data-pw-thread-status={thread.thread.status}
    >
      {anchor && (
        <div className={pwClass('pw-thread-anchor-row')}>
          {thread.passage?.status === 'orphaned' ? (
            <span className={pwClass('pw-thread-orphan')} data-pw-thread-orphaned>
              {tr('platform.ui.discussion.orphaned')}
            </span>
          ) : (
            <Button
              variant="plain"
              type="button"
              className={pwClass('pw-thread-anchor')}
              data-pw-thread-anchor
              onClick={() => onAnchor?.(thread)}
            >
              {anchor.quote_text ?? tr('platform.ui.discussion.blockAnchor')}
            </Button>
          )}
          {thread.passage?.status === 'block_only' && anchor.quote_text && (
            <span className={pwClass('pw-muted')}>{tr('platform.ui.discussion.blockAnchor')}</span>
          )}
        </div>
      )}
      {said.map((comment: CommentView) => (
        <article
          key={comment.comment_id}
          className={pwClass('pw-comment')}
          data-pw-comment={comment.comment_id}
        >
          <Avatar name={nameOf(comment.author_id)} id={comment.author_id} />
          <div className={pwClass('pw-comment-body')}>
            <header className={pwClass('pw-comment-head')}>
              <span className={pwClass('pw-comment-who')} data-cw-comment-who>
                {nameOf(comment.author_id)}
              </span>
              <time
                className={pwClass('pw-muted')}
                dateTime={comment.created_at}
                title={comment.created_at}
              >
                {agoOf(comment.created_at, Date.now(), agoWords(tr))}
              </time>
            </header>
            <Markdown text={comment.body_md} bare />
          </div>
        </article>
      ))}
      {children}
    </li>
  )
}

/** The discussion of `uri`: its threads, and — when `say` is given — a box that says something in it. */
export function Discussion({
  uri,
  load,
  threads: given,
  say,
  resolve,
  onAnchor,
}: {
  uri: string
  load: () => Promise<{ threads: ThreadView[] }>
  /** The threads when the page already read them; the load is a fallback. */
  threads?: ThreadView[]
  /** Says something in a new thread. Absent when the account may only read. */
  say?: (text: string) => Promise<unknown>
  resolve?: (threadId: string) => Promise<unknown>
  /** A thread was chosen in the list. */
  onAnchor?: (thread: ThreadView) => void
}) {
  const tr = useTr()
  const { space } = useSurface()
  const threads = useLoad(space?.space_id ?? '', `comments:${uri}`, load)
  const said = useMemo(
    () => given ?? (threads.status === 'ready' ? threads.data.threads : []),
    [given, threads],
  )
  const name = useNames(
    space?.space_id,
    said.flatMap((thread) => thread.comments.map((comment) => comment.author_id)),
  )
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const send = (): void => {
    if (!say || !text.trim()) return
    setBusy(true)
    say(text.trim())
      .then(() => setText(''))
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => setBusy(false))
  }
  return (
    <div className={pwClass('pw-discussion')} data-cw-discussion data-pw-discussion={uri}>
      {threads.status === 'loading' && <Skeleton rows={2} />}
      {threads.status === 'failed' && <Failure failure={threads.failure} again={threads.again} />}
      {threads.status === 'ready' && said.length === 0 && (
        <EmptyState message={tr('platform.ui.discussion.empty')} />
      )}
      <ul className={pwClass('pw-threads')}>
        {said.map((thread) => (
          <Thread key={thread.thread.thread_id} thread={thread} nameOf={name} onAnchor={onAnchor}>
            {resolve && thread.thread.status === 'open' && (
              <Button
                variant="plain"
                type="button"
                className={pwClass('pw-link-button')}
                onClick={() => void resolve(thread.thread.thread_id).catch(() => undefined)}
              >
                {tr('platform.ui.discussion.resolve')}
              </Button>
            )}
          </Thread>
        ))}
      </ul>
      {say && (
        <form
          className={pwClass('pw-say')}
          onSubmit={(event) => {
            event.preventDefault()
            send()
          }}
        >
          <Textarea
            value={text}
            rows={2}
            maxLength={8000}
            placeholder={tr('platform.ui.discussion.placeholder')}
            onChange={(event) => setText(event.target.value)}
            aria-label={tr('platform.ui.discussion.placeholder')}
          />
          <Button
            variant="primary"
            size="sm"
            type="submit"
            disabled={busy || !text.trim()}
            data-pw-comment-send
          >
            {tr('platform.ui.discussion.send')}
          </Button>
        </form>
      )}
      {failure && (
        <p className={pwClass('pw-error')} role="alert">
          {failure.message}
        </p>
      )}
    </div>
  )
}
