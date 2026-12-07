import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { roomKey, threadKey, type RoomDrafts } from '../conversations.js'
import { messageAuthor, rosterHidden, rosterMembers, type ProfileSource } from './memberProfile.js'
import { MemberProfileButton } from './memberProfileCard.js'
import { ReadReceipts } from './receipts.js'
import { useReadCursor } from './readCursor.js'
import { Check, Confirm, Feedback, Label, RoomSection, useOperation } from './ui.js'
import {
  keyOf,
  projectAttachments,
  succeeded,
  targetOf,
  type FormatDate,
  type RoomAction,
  type RoomCall,
  type RoomMessage,
  type RoomOutcome,
  type RoomTranslate,
  type RoomsPanelProps,
  type RoomView,
} from './types.js'

const WINDOW_SIZE = 50
const REACTIONS = ['👍', '❤️', '🎉']

type ChatProps = Pick<RoomsPanelProps, 'renderAttachments' | 'uploadAttachment'> &
  RoomDrafts & {
    room: RoomView
    rooms: RoomView[]
    ownId: string
    t: RoomTranslate
    call: RoomCall
    action: RoomAction
    format: FormatDate
    reload: () => void
    trackSend: (sending: boolean) => void
    readVisible: boolean
    onRead: (id: string) => void
    onProfile: (source: ProfileSource) => void
  }

type ComposerProps = ChatProps & {
  thread?: RoomMessage
  quote?: RoomMessage
  clearQuote: () => void
}
const writablePost = (room: RoomView) =>
  !room.archived && room.kind !== 'space' && (room.post_policy === 'all' || room.role !== 'member')
const author = messageAuthor
const authorId = (message: RoomMessage) => `${message.speaker_actor}@${message.speaker_node_id}`

export function Chat(props: ChatProps) {
  const { room, t } = props
  const [threadId, setThread] = useState('')
  const [quote, setQuote] = useState<RoomMessage>()
  const [limit, setLimit] = useState(WINDOW_SIZE)
  const [showSearch, setSearch] = useState(false)
  const byId = useMemo(
    () => new Map(room.messages.map((message) => [message.message_id, message])),
    [room.messages],
  )
  const roots = room.messages.filter(
    (entry) => !entry.thread_root_id || !byId.has(entry.thread_root_id),
  )
  const thread = byId.get(threadId)
  const replies = thread
    ? room.messages.filter((message) => message.thread_root_id === thread.message_id)
    : []
  const log = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const lastMessage = room.messages.at(-1)?.message_id
  const timelineLabel = useId()
  const shownRoots = roots.slice(-limit)
  const surface = useReadCursor(
    room,
    props.ownId,
    props.call,
    JSON.stringify([...shownRoots, ...replies].map((message) => message.message_id)),
    props.readVisible,
    props.onRead,
  )
  useEffect(() => {
    if (log.current && following.current) log.current.scrollTop = log.current.scrollHeight
  }, [lastMessage])
  return (
    <div className="cwr-stack" ref={surface}>
      <div className="cwr-row">
        <button
          className="cwim-button"
          type="button"
          aria-expanded={showSearch}
          onClick={() => setSearch((open) => !open)}
        >
          {t('rooms.search.title')}
        </button>
      </div>
      {showSearch && (
        <Search
          {...props}
          select={(message) => {
            setLimit(roots.length)
            setThread(message.thread_root_id ?? '')
            requestAnimationFrame(() =>
              Array.from(surface.current?.querySelectorAll<HTMLElement>('[data-cwr-message]') ?? [])
                .find((node) => node.dataset.cwrMessage === message.message_id)
                ?.scrollIntoView({ block: 'nearest' }),
            )
          }}
        />
      )}
      <div className={room.kind === 'channel' && thread ? 'cwr-channel-split' : 'cwr-stack'}>
        <div className="cwr-stack">
          <h3 id={timelineLabel}>
            {t(room.kind === 'channel' ? 'rooms.chat.posts' : 'rooms.chat.timeline')}
          </h3>
          {roots.length > limit && (
            <button
              type="button"
              className="cwim-button"
              onClick={() => {
                following.current = false
                setLimit((current) => current + WINDOW_SIZE)
              }}
            >
              {t('rooms.chat.loadOlder')}
            </button>
          )}
          <div
            className={room.kind === 'channel' ? 'cwr-log cwr-channel-feed' : 'cwr-log'}
            role="log"
            aria-labelledby={timelineLabel}
            tabIndex={0}
            ref={log}
            onScroll={(event) => {
              const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
              following.current = scrollHeight - scrollTop - clientHeight < 42
            }}
          >
            {!roots.length && <p className="cwim-muted">{t('rooms.chat.none')}</p>}
            <ol className="cwr-list">
              {shownRoots.map((message) => (
                <Message
                  key={message.message_id}
                  {...props}
                  message={message}
                  reply={message.reply_to_id ? byId.get(message.reply_to_id) : undefined}
                  onThread={
                    room.allow_comments ||
                    room.messages.some((entry) => entry.thread_root_id === message.message_id)
                      ? () => {
                          setThread(message.message_id)
                          setQuote(undefined)
                        }
                      : undefined
                  }
                  quote={writablePost(room) ? () => setQuote(message) : undefined}
                  replies={
                    room.messages.filter((entry) => entry.thread_root_id === message.message_id)
                      .length
                  }
                />
              ))}
            </ol>
          </div>
          {writablePost(room) ? (
            <Composer
              key={room.room_id}
              {...props}
              quote={thread ? undefined : quote}
              clearQuote={() => setQuote(undefined)}
            />
          ) : !room.archived ? (
            <p className="cwim-muted">
              {t(room.allow_comments ? 'rooms.chat.adminOnly' : 'rooms.chat.commentsOff')}
            </p>
          ) : null}
        </div>
        {thread && (
          <RoomSection
            title={t(room.kind === 'channel' ? 'rooms.chat.commentThread' : 'rooms.chat.thread')}
          >
            <button
              type="button"
              className="cwim-button"
              onClick={() => {
                setThread('')
                setQuote(undefined)
              }}
            >
              {t('rooms.close')}
            </button>
            <ol className="cwr-list">
              {[thread, ...replies].map((message) => (
                <Message
                  key={message.message_id}
                  {...props}
                  message={message}
                  reply={message.reply_to_id ? byId.get(message.reply_to_id) : undefined}
                  quote={
                    room.allow_comments && !room.archived ? () => setQuote(message) : undefined
                  }
                />
              ))}
            </ol>
            {room.allow_comments && !room.archived && !thread.recalled_at ? (
              <Composer
                key={thread.message_id}
                {...props}
                thread={thread}
                quote={quote}
                clearQuote={() => setQuote(undefined)}
              />
            ) : !room.archived ? (
              <p className="cwim-muted">{t('rooms.chat.commentsOff')}</p>
            ) : null}
          </RoomSection>
        )}
      </div>
    </div>
  )
}

function Composer({
  room,
  t,
  call,
  thread,
  quote,
  clearQuote,
  uploadAttachment,
  reload,
  drafts,
  setDraft,
  trackSend,
  ownId,
}: ComposerProps) {
  const members = rosterMembers(room, ownId)
  const draftKey = thread ? threadKey(keyOf(room), thread.message_id) : roomKey(keyOf(room))
  const content = drafts.get(draftKey) ?? ''
  const [files, setFiles] = useState<File[]>([])
  const [mentions, setMentions] = useState<string[]>([])
  const [everyone, setEveryone] = useState(false)
  const [attachmentError, setAttachmentError] = useState(false)
  const op = useOperation(t)
  const prepared = useRef(new Map<File, string>())
  const oversize = files.some((file) => file.size > room.max_attachment_bytes)
  return (
    <form
      className="cwr-card cwr-stack"
      onSubmit={(event) => {
        event.preventDefault()
        if ((!content.trim() && !files.length) || oversize) return
        void op.run(async (signal) => {
          trackSend(true)
          try {
            setAttachmentError(false)
            const attachmentIds: string[] = []
            for (const file of files) {
              let id = prepared.current.get(file)
              if (!id && uploadAttachment) {
                try {
                  id = (await uploadAttachment({ ...targetOf(room), file, signal })).attachmentId
                  prepared.current.set(file, id)
                } catch {
                  if (!signal.aborted) setAttachmentError(true)
                  return { status: 'rejected' }
                }
              }
              if (id) attachmentIds.push(id)
            }
            const result = await call<RoomOutcome>(
              'postRoom',
              {
                ...targetOf(room),
                content,
                options: {
                  thread_root_id: thread?.message_id,
                  reply_to_id: quote?.message_id,
                  mentions: mentions.filter((id) =>
                    members.some((member) => member.member_id === id),
                  ),
                  mention_all: room.role !== 'member' && everyone,
                  attachmentIds,
                },
              },
              signal,
            )
            if (!signal.aborted && succeeded(result)) {
              setDraft(draftKey, '')
              setFiles([])
              prepared.current.clear()
              setMentions([])
              setEveryone(false)
              clearQuote()
              reload()
            }
            return result
          } finally {
            trackSend(false)
          }
        })
      }}
    >
      {quote && (
        <div className="cwr-row">
          <p>{t('rooms.chat.citing', { member: author(quote) })}</p>
          <button type="button" className="cwim-button" onClick={clearQuote}>
            {t('rooms.cancel')}
          </button>
        </div>
      )}
      <Label title={t('rooms.chat.message')}>
        <textarea
          dir="auto"
          rows={3}
          maxLength={8000}
          value={content}
          readOnly={op.pending}
          onChange={(event) => setDraft(draftKey, event.currentTarget.value)}
        />
      </Label>
      {members.length > 0 && (
        <details>
          <summary>{t('rooms.chat.mentions')}</summary>
          <Label title={t('rooms.chat.mentions')}>
            <select
              multiple
              size={Math.min(5, members.length)}
              value={mentions}
              disabled={op.pending}
              onChange={(event) =>
                setMentions(
                  Array.from(event.currentTarget.selectedOptions, (option) => option.value),
                )
              }
            >
              {members.map((member) => (
                <option key={member.member_id} value={member.member_id}>
                  {member.member_id}
                </option>
              ))}
            </select>
          </Label>
          {room.role !== 'member' && (
            <Check
              label={t('rooms.chat.everyone')}
              checked={everyone}
              change={setEveryone}
              disabled={op.pending}
            />
          )}
        </details>
      )}
      {uploadAttachment && room.max_attachment_bytes > 0 && (
        <Label title={t('rooms.chat.attach')}>
          <input
            type="file"
            multiple
            disabled={op.pending}
            onChange={(event) => {
              const selected = Array.from(event.currentTarget.files ?? [])
              setFiles((current) => [...current, ...selected].slice(0, 8))
              event.currentTarget.value = ''
            }}
          />
        </Label>
      )}
      {!!files.length && (
        <ul className="cwr-list">
          {files.map((file, index) => (
            <li key={index} className="cwr-row">
              <bdi>{file.name}</bdi>
              <button
                type="button"
                className="cwim-button"
                disabled={op.pending}
                onClick={() => {
                  setFiles((current) => current.filter((_, i) => i !== index))
                  prepared.current.delete(file)
                }}
              >
                {t('rooms.chat.removeAttachment', { file: file.name })}
              </button>
            </li>
          ))}
        </ul>
      )}
      {oversize && (
        <p className="cwim-error" role="alert">
          {t('rooms.err.attachmentSize')}
        </p>
      )}
      {attachmentError && (
        <p className="cwim-error" role="alert">
          {t('rooms.err.attach')}
        </p>
      )}
      <button
        type="submit"
        className="cwim-button cwim-primary"
        disabled={op.pending || oversize || (!content.trim() && !files.length)}
      >
        {t(
          op.pending
            ? 'rooms.working'
            : room.kind === 'channel' && !thread
              ? 'rooms.chat.post'
              : 'rooms.chat.send',
        )}
      </button>
      {!attachmentError && <Feedback text={op.feedback} />}
    </form>
  )
}

function Message({
  message,
  reply,
  onThread,
  quote,
  replies,
  ...props
}: ChatProps & {
  message: RoomMessage
  reply?: RoomMessage
  onThread?: () => void
  quote?: () => void
  replies?: number
}) {
  const { room, rooms, ownId, t, call, action, format, renderAttachments, reload } = props
  const [editing, setEditing] = useState(false)
  const [edit, setEdit] = useState(message.content)
  const [forward, setForward] = useState(false)
  const [destination, setDestination] = useState('')
  const op = useOperation(t)
  const own = authorId(message) === ownId
  const recalled = Boolean(message.recalled_at)
  const attachments = recalled ? [] : projectAttachments(message.attachments)
  const targets = rooms.filter((entry) => writablePost(entry) && entry.room_id !== room.room_id)
  return (
    <li
      className="cwr-card cwr-message cwr-stack"
      data-cwr-message={message.message_id}
      data-cwr-seq={message.seq}
      data-cwi-received={own || recalled ? undefined : message.message_id}
    >
      <div className="cwr-row">
        <MemberProfileButton
          name={author(message)}
          onOpen={() => props.onProfile({ messageId: message.message_id })}
          t={t}
        />
        {author(message) !== authorId(message) && (
          <small className="cwim-muted">
            <bdi>
              @{message.speaker_actor} · {message.speaker_node_id.slice(-8)}
            </bdi>
          </small>
        )}
        <time dateTime={message.created_at}>{format(message.created_at)}</time>
        {!recalled && message.edit_version > 0 && (
          <span className="cwim-muted">{t('rooms.chat.edited')}</span>
        )}
      </div>
      {recalled ? (
        <p className="cwim-muted">{t('rooms.chat.recalled')}</p>
      ) : (
        <>
          {message.reply_to_id && (
            <blockquote className="cwr-quote">
              {reply && !reply.recalled_at ? (
                <>
                  <bdi>{author(reply)}</bdi>
                  <p className="cwr-text" dir="auto">
                    {reply.content.slice(0, 240)}
                  </p>
                </>
              ) : (
                t('rooms.chat.quoteUnavailable')
              )}
            </blockquote>
          )}
          {editing && !room.archived ? (
            <form
              className="cwr-stack"
              onSubmit={(event) => {
                event.preventDefault()
                if (!edit.trim()) return
                void action('edit_message', { message_id: message.message_id, content: edit }).then(
                  (result) => {
                    if (succeeded(result)) setEditing(false)
                  },
                )
              }}
            >
              <Label title={t('rooms.chat.message')}>
                <textarea
                  dir="auto"
                  rows={3}
                  value={edit}
                  maxLength={8000}
                  onChange={(event) => setEdit(event.currentTarget.value)}
                />
              </Label>
              <div className="cwr-row">
                <button type="submit" className="cwim-button">
                  {t('rooms.save')}
                </button>
                <button type="button" className="cwim-button" onClick={() => setEditing(false)}>
                  {t('rooms.cancel')}
                </button>
              </div>
            </form>
          ) : (
            <p className="cwr-text" dir="auto">
              {message.content}
            </p>
          )}
          {!!attachments.length &&
            (renderAttachments?.({ ...targetOf(room), seq: message.seq, attachments }) ?? (
              <ul className="cwr-list">
                {attachments.map((attachment) => (
                  <li key={attachment.attachmentId}>
                    <bdi>{attachment.filename}</bdi>
                  </li>
                ))}
              </ul>
            ))}
          <div className="cwr-row">
            {REACTIONS.map((emoji) => {
              const selected = message.reactions.some(
                (reaction) => reaction.emoji === emoji && reaction.member_id === ownId,
              )
              const count = message.reactions.filter((reaction) => reaction.emoji === emoji).length
              return (
                <button
                  key={emoji}
                  className="cwim-button"
                  type="button"
                  aria-label={t('rooms.chat.reaction', { emoji })}
                  aria-pressed={selected}
                  disabled={room.archived}
                  onClick={() =>
                    void action('react', {
                      message_id: message.message_id,
                      emoji,
                      reaction: selected ? 'remove' : 'add',
                    })
                  }
                >
                  {emoji}
                  {count > 0 && ` ${count}`}
                </button>
              )
            })}
            {onThread && (
              <button className="cwim-button" type="button" onClick={onThread}>
                {t(room.kind === 'channel' ? 'rooms.chat.comments' : 'rooms.chat.replies', {
                  count: replies ?? 0,
                })}
              </button>
            )}
            {quote && (
              <button className="cwim-button" type="button" onClick={quote}>
                {t('rooms.chat.quote')}
              </button>
            )}
            {own && !room.archived && !editing && (
              <button
                type="button"
                className="cwim-button"
                onClick={() => {
                  setEdit(message.content)
                  setEditing(true)
                }}
              >
                {t('rooms.chat.edit')}
              </button>
            )}
            {!room.archived && (own || room.role !== 'member') && (
              <Confirm
                label={t('rooms.chat.recall')}
                question={t('rooms.chat.recallConfirm')}
                action={() => void action('recall_message', { message_id: message.message_id })}
                t={t}
              />
            )}
            {targets.length > 0 && message.content && (
              <button
                type="button"
                className="cwim-button"
                aria-expanded={forward}
                onClick={() => setForward((value) => !value)}
              >
                {t('rooms.chat.forward')}
              </button>
            )}
          </div>
          {own && room.read_receipts_enabled && (
            <ReadReceipts room={room} message={message} t={t} call={call} />
          )}
          {forward && (
            <form
              className="cwr-stack"
              onSubmit={(event) => {
                event.preventDefault()
                const target = targets.find(
                  (entry) => `${entry.host_node_id}/${entry.room_id}` === destination,
                )
                if (!target) return
                void op.run(async (signal) => {
                  const source = await call<RoomOutcome>(
                    'roomAction',
                    {
                      ...targetOf(room),
                      action: 'forward_messages',
                      params: { message_ids: [message.message_id] },
                    },
                    signal,
                  )
                  if (!succeeded(source)) return source
                  const entries = (source.result ?? source).messages as RoomMessage[] | undefined
                  const original = entries?.[0]
                  if (!original?.content) return { status: 'rejected' }
                  const result = await call<RoomOutcome>(
                    'postRoom',
                    {
                      ...targetOf(target),
                      content: `${t('rooms.chat.forwarded', { source: room.name })}\n\n${original.content}`,
                      options: {},
                    },
                    signal,
                  )
                  if (!signal.aborted && succeeded(result)) {
                    setForward(false)
                    reload()
                  }
                  return result
                })
              }}
            >
              <Label title={t('rooms.chat.forwardTo')}>
                <select
                  required
                  value={destination}
                  onChange={(event) => setDestination(event.currentTarget.value)}
                >
                  <option value="" />
                  {targets.map((entry) => (
                    <option
                      key={`${entry.host_node_id}/${entry.room_id}`}
                      value={`${entry.host_node_id}/${entry.room_id}`}
                    >
                      {entry.name}
                    </option>
                  ))}
                </select>
              </Label>
              <button type="submit" className="cwim-button" disabled={!destination || op.pending}>
                {t('rooms.chat.forward')}
              </button>
            </form>
          )}
          <Feedback text={op.feedback} />
        </>
      )}
    </li>
  )
}

function Search({
  room,
  t,
  call,
  format,
  select,
  ownId,
}: ChatProps & { select: (message: RoomMessage) => void }) {
  const members = rosterMembers(room, ownId)
  const [results, setResults] = useState<RoomMessage[]>()
  const op = useOperation(t)
  return (
    <RoomSection title={t('rooms.search.title')}>
      <form
        className="cwr-stack"
        onSubmit={(event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          const member = members.find((entry) => entry.member_id === form.get('member'))
          const from = String(form.get('from') ?? '')
          const to = String(form.get('to') ?? '')
          setResults(undefined)
          void op.run(async (signal) => {
            const result = await call<RoomOutcome>(
              'roomAction',
              {
                ...targetOf(room),
                action: 'messages.search',
                params: {
                  query: form.get('query'),
                  speaker_actor: member?.actor,
                  speaker_node_id: member?.node_id,
                  tag_id: rosterHidden(room) ? undefined : form.get('tag') || undefined,
                  from: from ? new Date(`${from}T00:00:00`).toISOString() : undefined,
                  to: to ? new Date(`${to}T23:59:59.999`).toISOString() : undefined,
                  has_attachments: form.has('attachments'),
                  remote: form.has('host'),
                },
              },
              signal,
            )
            const rows = (result.result ?? result).messages
            if (!signal.aborted && Array.isArray(rows))
              setResults(rows.slice(-100).reverse() as RoomMessage[])
            return result
          })
        }}
      >
        <Label title={t('rooms.search.query')}>
          <input name="query" type="search" maxLength={500} />
        </Label>
        <div className="cwr-grid">
          <Label title={t('rooms.search.actor')}>
            <select name="member">
              <option value="">{t('rooms.search.all')}</option>
              {members.map((member) => (
                <option key={member.member_id} value={member.member_id}>
                  {member.member_id}
                </option>
              ))}
            </select>
          </Label>
          {!rosterHidden(room) && !!room.tags.length && (
            <Label title={t('rooms.search.tag')}>
              <select name="tag">
                <option value="">{t('rooms.search.all')}</option>
                {room.tags.map((tag) => (
                  <option key={tag.tag_id} value={tag.tag_id}>
                    {tag.name}
                  </option>
                ))}
              </select>
            </Label>
          )}
          <Label title={t('rooms.search.from')}>
            <input type="date" name="from" />
          </Label>
          <Label title={t('rooms.search.to')}>
            <input type="date" name="to" />
          </Label>
        </div>
        <div className="cwr-row">
          <label className="cwr-check">
            <input type="checkbox" name="attachments" />
            {t('rooms.search.attachments')}
          </label>
          <label className="cwr-check">
            <input type="checkbox" name="host" />
            {t('rooms.search.host')}
          </label>
        </div>
        <button type="submit" className="cwim-button" disabled={op.pending}>
          {t(op.pending ? 'rooms.working' : 'rooms.search.title')}
        </button>
      </form>
      {results && !results.length && <p className="cwim-muted">{t('rooms.search.none')}</p>}
      {!!results?.length && (
        <ol className="cwr-list">
          {results.map((message) => (
            <li className="cwr-card" key={message.message_id}>
              <div className="cwr-row">
                <button type="button" className="cwim-button" onClick={() => select(message)}>
                  <bdi>{author(message)}</bdi>
                </button>
                <time dateTime={message.created_at}>{format(message.created_at)}</time>
              </div>
              <p className="cwr-text" dir="auto">
                {message.content.slice(0, 400)}
              </p>
            </li>
          ))}
        </ol>
      )}
      {!results && <Feedback text={op.feedback} />}
    </RoomSection>
  )
}
