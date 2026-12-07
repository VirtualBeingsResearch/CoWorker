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
    searchOpen?: boolean
    onSearchOpenChange?: (open: boolean) => void
    onSearchDismiss?: () => void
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
  const [threadSending, setThreadSending] = useState(false)
  const [quote, setQuote] = useState<RoomMessage>()
  const [limit, setLimit] = useState(WINDOW_SIZE)
  const [searchExpanded, setSearchExpanded] = useState(false)
  const group = room.kind === 'group'
  const showSearch = (group ? props.searchOpen : undefined) ?? searchExpanded
  const setSearch = (open: boolean) => {
    if (!group || props.searchOpen === undefined) setSearchExpanded(open)
    if (group) props.onSearchOpenChange?.(open)
  }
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
  const threadLog = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const followingThread = useRef(true)
  const lastMessage = room.messages.at(-1)?.message_id
  const lastReply = replies.at(-1)?.message_id
  const timelineLabel = useId()
  const threadLabel = useId()
  const shownRoots = roots.slice(-limit)
  const surface = useReadCursor(
    room,
    props.ownId,
    props.call,
    JSON.stringify([...shownRoots, ...replies].map((message) => message.message_id)),
    props.readVisible,
    props.onRead,
  )
  const mainVisible = props.readVisible && (!group || !thread)
  useEffect(() => {
    if (mainVisible && log.current && following.current)
      log.current.scrollTop = log.current.scrollHeight
  }, [lastMessage, mainVisible])
  const threadVisible = props.readVisible && group && Boolean(thread)
  useEffect(() => {
    if (threadVisible && threadLog.current && followingThread.current)
      threadLog.current.scrollTop = threadLog.current.scrollHeight
  }, [lastReply, threadId, threadVisible])

  function dismissSearch() {
    setSearch(false)
    if (props.onSearchDismiss) {
      props.onSearchDismiss()
    } else {
      const currentLog = thread ? threadLog.current : log.current
      currentLog?.focus({ preventScroll: true })
    }
  }

  function jumpToMessage(id: string) {
    requestAnimationFrame(() => {
      const nodes = surface.current?.querySelectorAll<HTMLElement>('[data-cwr-message]') ?? []
      const item = Array.from(nodes).find(
        (node) => node.dataset.cwrMessage === id && !node.closest('[hidden]'),
      )
      item?.scrollIntoView({ block: 'nearest' })
      if (group) item?.focus({ preventScroll: true })
    })
  }

  function cite(message: RoomMessage) {
    setQuote(message)
    if (group) {
      const pane = thread ? '.cwr-group-thread' : '.cwr-group-main'
      surface.current
        ?.querySelector<HTMLTextAreaElement>(`${pane} .cwr-group-compose textarea`)
        ?.focus({ preventScroll: true })
    }
  }

  const older = roots.length > limit && (
    <button
      type="button"
      className="cwim-button cwr-load-older"
      onClick={() => {
        following.current = false
        const currentHeight = log.current?.scrollHeight ?? 0
        const currentScroll = log.current?.scrollTop ?? 0
        const previousFirst = shownRoots[0]?.message_id
        setLimit((current) => current + WINDOW_SIZE)
        if (group)
          requestAnimationFrame(() => {
            if (!log.current) return
            log.current.scrollTop = currentScroll + log.current.scrollHeight - currentHeight
            if (previousFirst && roots.length <= limit + WINDOW_SIZE) {
              const focusable = Array.from(
                log.current.querySelectorAll<HTMLElement>('[data-cwr-message]'),
              ).find((node) => node.dataset.cwrMessage === previousFirst)
              focusable?.focus({ preventScroll: true })
            }
          })
      }}
    >
      {t('rooms.chat.loadOlder')}
    </button>
  )

  return (
    <div className={group ? 'cwr-group-chat' : 'cwr-stack'} ref={surface}>
      {(!group || props.searchOpen === undefined) && (
        <div className="cwr-row">
          <button
            className="cwim-button"
            type="button"
            aria-expanded={showSearch}
            onClick={() => setSearch(!showSearch)}
          >
            {t('rooms.search.title')}
          </button>
        </div>
      )}
      {showSearch && (
        <div
          className={group ? 'cwr-group-search' : undefined}
          onKeyDown={
            group
              ? (event) => {
                  if (
                    event.key !== 'Escape' ||
                    event.defaultPrevented ||
                    event.nativeEvent.isComposing
                  )
                    return
                  event.preventDefault()
                  dismissSearch()
                }
              : undefined
          }
        >
          <Search
            {...props}
            close={group ? dismissSearch : undefined}
            canSelect={
              group ? (message) => !threadSending && byId.has(message.message_id) : undefined
            }
            select={(message) => {
              if (group) {
                following.current = false
                followingThread.current = false
              }
              setLimit(roots.length)
              setThread(message.thread_root_id ?? '')
              if (group) setSearch(false)
              jumpToMessage(message.message_id)
            }}
          />
        </div>
      )}
      <div
        className={
          group
            ? 'cwr-group-stage'
            : room.kind === 'channel' && thread
              ? 'cwr-channel-split'
              : 'cwr-stack'
        }
      >
        <div className={group ? 'cwr-group-main' : 'cwr-stack'} hidden={group && Boolean(thread)}>
          {!group && (
            <h3 id={timelineLabel}>
              {t(room.kind === 'channel' ? 'rooms.chat.posts' : 'rooms.chat.timeline')}
            </h3>
          )}
          {!group && older}
          <div
            className={
              room.kind === 'channel'
                ? 'cwr-log cwr-channel-feed'
                : group
                  ? 'cwr-group-log'
                  : 'cwr-log'
            }
            role="log"
            aria-label={group ? t('rooms.chat.timeline') : undefined}
            aria-labelledby={group ? undefined : timelineLabel}
            aria-relevant={group ? 'additions text' : undefined}
            tabIndex={0}
            ref={log}
            onScroll={(event) => {
              const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
              following.current = scrollHeight - scrollTop - clientHeight < 42
            }}
          >
            {group && older}
            {!roots.length && (
              <p className={group ? 'cwim-muted cwr-group-empty' : 'cwim-muted'}>
                {t('rooms.chat.none')}
              </p>
            )}
            <ol className={group ? 'cwr-list cwr-group-messages' : 'cwr-list'}>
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
                          followingThread.current = true
                          setThread(message.message_id)
                          setQuote(undefined)
                          if (group)
                            requestAnimationFrame(() => {
                              surface.current
                                ?.querySelector<HTMLButtonElement>('.cwr-group-thread-close')
                                ?.focus()
                            })
                        }
                      : undefined
                  }
                  quote={writablePost(room) ? () => cite(message) : undefined}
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
          <section
            className={group ? 'cwr-group-thread' : 'cwr-section'}
            aria-labelledby={threadLabel}
          >
            <div className={group ? 'cwr-row cwr-group-thread-header' : undefined}>
              <h3 id={threadLabel}>
                {t(room.kind === 'channel' ? 'rooms.chat.commentThread' : 'rooms.chat.thread')}
              </h3>
              <button
                type="button"
                className={group ? 'cwim-button cwr-group-thread-close' : 'cwim-button'}
                disabled={group && threadSending}
                onClick={() => {
                  setThread('')
                  setQuote(undefined)
                  if (group) jumpToMessage(thread.message_id)
                }}
              >
                {t('rooms.close')}
              </button>
            </div>
            <div
              className={group ? 'cwr-group-log' : undefined}
              role={group ? 'log' : undefined}
              aria-labelledby={group ? threadLabel : undefined}
              tabIndex={group ? 0 : undefined}
              ref={group ? threadLog : undefined}
              onScroll={
                group
                  ? (event) => {
                      const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
                      followingThread.current = scrollHeight - scrollTop - clientHeight < 42
                    }
                  : undefined
              }
            >
              <ol className={group ? 'cwr-list cwr-group-messages' : 'cwr-list'}>
                {[thread, ...replies].map((message) => (
                  <Message
                    key={message.message_id}
                    {...props}
                    message={message}
                    reply={message.reply_to_id ? byId.get(message.reply_to_id) : undefined}
                    quote={room.allow_comments && !room.archived ? () => cite(message) : undefined}
                  />
                ))}
              </ol>
            </div>
            {room.allow_comments && !room.archived && !thread.recalled_at ? (
              <Composer
                key={thread.message_id}
                {...props}
                thread={thread}
                trackSend={(sending) => {
                  setThreadSending(sending)
                  props.trackSend(sending)
                }}
                quote={quote}
                clearQuote={() => setQuote(undefined)}
              />
            ) : !room.archived ? (
              <p className="cwim-muted">{t('rooms.chat.commentsOff')}</p>
            ) : null}
          </section>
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
  const group = room.kind === 'group'
  const fileInput = useRef<HTMLInputElement>(null)
  const oversize = files.some((file) => file.size > room.max_attachment_bytes)
  const textarea = (
    <textarea
      dir="auto"
      rows={group ? 2 : 3}
      aria-label={group ? t('rooms.chat.message') : undefined}
      placeholder={group ? t('rooms.chat.message') : undefined}
      maxLength={8000}
      value={content}
      readOnly={op.pending}
      onChange={(event) => setDraft(draftKey, event.currentTarget.value)}
    />
  )
  const mentionPicker = members.length > 0 && (
    <details>
      <summary className={group ? 'cwim-button' : undefined}>{t('rooms.chat.mentions')}</summary>
      <Label title={t('rooms.chat.mentions')}>
        <select
          multiple
          size={Math.min(5, members.length)}
          value={mentions}
          disabled={op.pending}
          onChange={(event) =>
            setMentions(Array.from(event.currentTarget.selectedOptions, (option) => option.value))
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
  )
  const mayAttach = Boolean(uploadAttachment && room.max_attachment_bytes > 0)
  const attachmentInput = (
    <input
      type="file"
      ref={fileInput}
      hidden={group}
      aria-label={t('rooms.chat.attach')}
      multiple
      disabled={op.pending}
      onChange={(event) => {
        const selected = Array.from(event.currentTarget.files ?? [])
        setFiles((current) => [...current, ...selected].slice(0, 8))
        event.currentTarget.value = ''
      }}
    />
  )
  const sendButton = (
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
  )
  return (
    <form
      className={group ? 'cwr-group-compose' : 'cwr-card cwr-stack'}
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
        <div className={group ? 'cwr-row cwr-group-citing' : 'cwr-row'}>
          <p>{t('rooms.chat.citing', { member: author(quote) })}</p>
          <button type="button" className="cwim-button" onClick={clearQuote}>
            {t('rooms.cancel')}
          </button>
        </div>
      )}
      {group ? (
        <div className="cwim-composer-surface cwr-group-entry">
          {textarea}
          <div className="cwim-composer-actions cwr-row cwr-group-tools">
            {mayAttach && (
              <>
                {attachmentInput}
                <button
                  type="button"
                  className="cwim-button"
                  disabled={op.pending}
                  onClick={() => fileInput.current?.click()}
                >
                  {t('rooms.chat.attach')}
                </button>
              </>
            )}
            {mentionPicker}
            {sendButton}
          </div>
        </div>
      ) : (
        <>
          <Label title={t('rooms.chat.message')}>{textarea}</Label>
          {mentionPicker}
          {mayAttach && <Label title={t('rooms.chat.attach')}>{attachmentInput}</Label>}
        </>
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
      {!group && sendButton}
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
  const group = room.kind === 'group'
  const controls = (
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
  )
  return (
    <li
      className={
        group
          ? `cwr-message cwr-group-message${own ? ' cwr-group-own' : ''}`
          : 'cwr-card cwr-message cwr-stack'
      }
      tabIndex={group ? -1 : undefined}
      data-cwr-message={message.message_id}
      data-cwr-seq={message.seq}
      data-cwi-received={own || recalled ? undefined : message.message_id}
    >
      <div className={group ? 'cwr-row cwr-group-byline' : 'cwr-row'}>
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
            <p
              className={group ? 'cwim-bubble' : 'cwr-text'}
              dir="auto"
              hidden={group && !message.content}
            >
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
          {group ? (
            <div className="cwr-row cwr-group-message-tools">
              {onThread && Boolean(replies) && (
                <button type="button" className="cwim-button" onClick={onThread}>
                  {t('rooms.chat.replies', { count: replies ?? 0 })}
                </button>
              )}
              {REACTIONS.map((emoji) => {
                const count = message.reactions.filter(
                  (reaction) => reaction.emoji === emoji,
                ).length
                if (!count) return null
                return (
                  <span key={emoji} className="cwr-group-reaction">
                    {emoji} {count}
                  </span>
                )
              })}
              <details className="cwr-group-message-menu">
                <summary
                  className="cwim-button"
                  aria-label={t('rooms.chat.messageActions')}
                  title={t('rooms.chat.messageActions')}
                >
                  <span aria-hidden="true">⋯</span>
                </summary>
                {controls}
              </details>
            </div>
          ) : (
            controls
          )}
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
  canSelect,
  close,
  ownId,
}: ChatProps & {
  select: (message: RoomMessage) => void
  canSelect?: (message: RoomMessage) => boolean
  close?: () => void
}) {
  const members = rosterMembers(room, ownId)
  const [results, setResults] = useState<RoomMessage[]>()
  const query = useRef<HTMLInputElement>(null)
  const group = room.kind === 'group'
  useEffect(() => {
    if (group) query.current?.focus({ preventScroll: true })
  }, [group])
  const op = useOperation(t)
  return (
    <RoomSection title={t('rooms.search.title')}>
      {close && (
        <button type="button" className="cwim-button cwr-group-search-close" onClick={close}>
          {t('rooms.close')}
        </button>
      )}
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
          <input ref={query} name="query" type="search" maxLength={500} />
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
                {!canSelect || canSelect(message) ? (
                  <button type="button" className="cwim-button" onClick={() => select(message)}>
                    <bdi>{author(message)}</bdi>
                  </button>
                ) : (
                  <strong>
                    <bdi>{author(message)}</bdi>
                  </strong>
                )}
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
