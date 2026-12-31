import { roomClass } from './classes.js'
import { useCompositionGuard } from '../../hooks/keyboard-composition.js'
import {
  AttachmentChip,
  AttachmentPicker,
  AttachmentStrip,
  ChatComposer,
  ConfirmDialog,
  JumpToBottomButton,
  MessageBubble,
  PendingAttachments,
  composerDocumentTokens,
  composerDocumentToText,
  createPendingAttachments,
  emptyComposerDocument,
  hasOversizeAttachments,
  type ComposerTrigger,
  type InlineRichEditorHandle,
  type MessageMention,
  type PendingAttachment,
} from '../../patterns/index.js'
import {
  Avatar,
  Button,
  Checkbox,
  EmptyState,
  IconButton,
  Input,
  Menu,
  MenuGroup,
  MenuRow,
  Select,
  Textarea,
} from '../../primitives/index.js'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  ArrowUp,
  Bubble,
  Comment,
  Emoji,
  Members,
  More,
  Move,
  Pencil,
  Plus,
  Read,
  Trash,
} from '../../icons/index.js'
import { roomKey, threadKey, type RoomDrafts } from '../model.js'
import { useStickyMessageScroll } from '../../hooks/stickyMessageScroll.js'
import { usePortalContainer } from '../../hooks/portal.js'
import {
  messageAuthor,
  rosterHidden,
  rosterMembers,
  rosterNames,
  type ProfileSource,
} from './memberProfile.js'
import { MemberProfileButton } from './memberProfileCard.js'
import { ReadReceipts } from './receipts.js'
import { useReadCursor } from './readCursor.js'
import { Confirm, Feedback, Label, RoomSection, useOperation } from './ui.js'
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
  editorRef?: RefObject<InlineRichEditorHandle | null>
  filesByDraft: ReadonlyMap<string, PendingAttachment[]>
  setFilesForDraft: (
    key: string,
    updater: (current: PendingAttachment[]) => PendingAttachment[],
  ) => void
}
const writablePost = (room: RoomView) =>
  !room.archived && room.kind !== 'space' && (room.post_policy === 'all' || room.role !== 'member')
const author = messageAuthor
const authorId = (message: RoomMessage) => `${message.speaker_actor}@${message.speaker_node_id}`

export function Chat(props: ChatProps) {
  const { room, t } = props
  const { guards: guardComposition } = useCompositionGuard()
  const [threadId, setThread] = useState('')
  const [threadSending, setThreadSending] = useState(false)
  const [mainQuote, setMainQuote] = useState<RoomMessage>()
  const [threadQuote, setThreadQuote] = useState<RoomMessage>()
  const [limit, setLimit] = useState(WINDOW_SIZE)
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [filesByDraft, setFilesByDraft] = useState(() => new Map<string, PendingAttachment[]>())
  const setFilesForDraft = (
    draftKey: string,
    updater: (current: PendingAttachment[]) => PendingAttachment[],
  ) => {
    setFilesByDraft((current) => {
      const nextList = updater(current.get(draftKey) ?? [])
      const next = new Map(current)
      if (nextList.length > 0) next.set(draftKey, nextList)
      else next.delete(draftKey)
      return next
    })
  }
  const group = room.kind === 'group'
  const channel = room.kind === 'channel'
  const compactChat = group || channel
  const showSearch = props.searchOpen ?? searchExpanded
  const setSearch = props.onSearchOpenChange ?? setSearchExpanded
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
  const closeThread = useRef<HTMLButtonElement>(null)
  const mainEditor = useRef<InlineRichEditorHandle | null>(null)
  const threadEditor = useRef<InlineRichEditorHandle | null>(null)
  const mainScroll = useStickyMessageScroll(roots.at(-1)?.message_id, {
    enabled: props.readVisible && (!group || !thread),
    threshold: 42,
    windowSize: compactChat ? limit : undefined,
  })
  const threadScroll = useStickyMessageScroll(replies.at(-1)?.message_id, {
    enabled: props.readVisible && compactChat && Boolean(thread),
    threshold: 42,
    viewKey: threadId,
  })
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

  function dismissSearch() {
    setSearch(false)
    if (props.onSearchDismiss) {
      props.onSearchDismiss()
    } else {
      const currentLog = thread ? threadScroll.viewport.current : mainScroll.viewport.current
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
      const target = item ?? mainScroll.viewport.current
      target?.focus({ preventScroll: true })
    })
  }

  function cite(message: RoomMessage, inThread: boolean) {
    if (inThread) {
      setThreadQuote(message)
      if (compactChat) threadEditor.current?.focus()
    } else {
      setMainQuote(message)
      if (compactChat) mainEditor.current?.focus()
    }
  }

  const older = roots.length > limit && (
    <Button
      type="button"
      className={roomClass('cwr-load-older')}
      onClick={() => {
        const previousFirst = shownRoots[0]?.message_id
        if (compactChat) {
          mainScroll.rememberPrepend((node) => {
            if (previousFirst && roots.length <= limit + WINDOW_SIZE) {
              const focusable = Array.from(
                node.querySelectorAll<HTMLElement>('[data-cwr-message]'),
              ).find((message) => message.dataset.cwrMessage === previousFirst)
              focusable?.focus({ preventScroll: true })
            }
          })
        } else {
          mainScroll.setFollowing(false)
        }
        setLimit((current) => current + WINDOW_SIZE)
      }}
    >
      {t('rooms.chat.loadOlder')}
    </Button>
  )

  return (
    <div className={roomClass(compactChat ? 'cwr-chat' : 'cwr-stack')} ref={surface}>
      {props.searchOpen === undefined && (
        <div className={roomClass('cwr-row')}>
          <Button type="button" aria-expanded={showSearch} onClick={() => setSearch(!showSearch)}>
            {t('rooms.search.title')}
          </Button>
        </div>
      )}
      {showSearch && (
        <div
          className={roomClass(compactChat ? 'cwr-chat-search' : undefined)}
          onKeyDown={
            compactChat
              ? (event) => {
                  if (
                    event.key !== 'Escape' ||
                    event.defaultPrevented ||
                    guardComposition(event.nativeEvent)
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
            close={compactChat ? dismissSearch : undefined}
            canSelect={
              compactChat ? (message) => !threadSending && byId.has(message.message_id) : undefined
            }
            select={(message) => {
              const nextThread = message.thread_root_id ?? ''
              if (compactChat) {
                mainScroll.setFollowing(false)
                threadScroll.setFollowing(false)
                if (nextThread !== threadId) setThreadQuote(undefined)
                setSearch(false)
              }
              setLimit(roots.length)
              setThread(nextThread)
              jumpToMessage(message.message_id)
            }}
          />
        </div>
      )}
      <div
        className={roomClass(
          channel && thread
            ? 'cwr-chat-stage cwr-channel-split'
            : compactChat
              ? 'cwr-chat-stage'
              : 'cwr-stack',
        )}
      >
        <div
          className={roomClass(compactChat ? 'cwr-chat-main' : 'cwr-stack')}
          hidden={group && Boolean(thread)}
        >
          {!compactChat && <h3 id={timelineLabel}>{t('rooms.chat.timeline')}</h3>}
          {!compactChat && older}
          <div
            className={roomClass(
              channel ? 'cwr-chat-log cwr-channel-feed' : group ? 'cwr-chat-log' : 'cwr-log',
            )}
            role="log"
            aria-label={
              compactChat ? t(channel ? 'rooms.chat.posts' : 'rooms.chat.timeline') : undefined
            }
            aria-labelledby={compactChat ? undefined : timelineLabel}
            aria-relevant={compactChat ? 'additions text' : undefined}
            tabIndex={0}
            ref={mainScroll.viewport}
            onScroll={mainScroll.onScroll}
          >
            {compactChat && older}
            {!roots.length && (
              <EmptyState
                message={t('rooms.chat.none')}
                align={compactChat ? 'center' : 'start'}
                className={roomClass(compactChat ? 'cwr-chat-empty' : undefined)}
              />
            )}
            <ol className={roomClass(compactChat ? 'cwr-list cwr-chat-messages' : 'cwr-list')}>
              {shownRoots.map((message) => (
                <Message
                  key={message.message_id}
                  {...props}
                  message={message}
                  reply={message.reply_to_id ? byId.get(message.reply_to_id) : undefined}
                  threadDisabled={channel && threadSending}
                  onThread={
                    room.allow_comments ||
                    room.messages.some((entry) => entry.thread_root_id === message.message_id)
                      ? () => {
                          if (channel && threadSending) return
                          threadScroll.setFollowing(true)
                          setThread(message.message_id)
                          if (!channel) setMainQuote(undefined)
                          setThreadQuote(undefined)
                          requestAnimationFrame(() => closeThread.current?.focus())
                        }
                      : undefined
                  }
                  quote={writablePost(room) ? () => cite(message, false) : undefined}
                  replies={
                    room.messages.filter((entry) => entry.thread_root_id === message.message_id)
                      .length
                  }
                />
              ))}
            </ol>
          </div>
          {compactChat && !mainScroll.atBottom && (
            <JumpToBottomButton
              label={t('rooms.chat.jumpToLatest')}
              onClick={mainScroll.scrollToBottom}
            />
          )}
          {writablePost(room) ? (
            <Composer
              key={room.room_id}
              {...props}
              quote={mainQuote}
              clearQuote={() => setMainQuote(undefined)}
              editorRef={mainEditor}
              filesByDraft={filesByDraft}
              setFilesForDraft={setFilesForDraft}
            />
          ) : !room.archived ? (
            <p className={roomClass('cwim-muted cwr-chat-notice')}>
              {t(room.allow_comments ? 'rooms.chat.adminOnly' : 'rooms.chat.commentsOff')}
            </p>
          ) : null}
        </div>
        {thread && (
          <section
            className={roomClass(compactChat ? 'cwr-chat-thread' : 'cwr-section')}
            aria-labelledby={threadLabel}
          >
            <div className={roomClass('cwr-row cwr-chat-thread-header')}>
              <h3 id={threadLabel}>
                {t(channel ? 'rooms.chat.commentThread' : 'rooms.chat.thread')}
              </h3>
              <Button
                type="button"
                ref={closeThread}
                disabled={threadSending}
                onClick={() => {
                  setThread('')
                  setThreadQuote(undefined)
                  jumpToMessage(thread.message_id)
                }}
              >
                {t('rooms.close')}
              </Button>
            </div>
            <div
              className={roomClass(compactChat ? 'cwr-chat-log' : undefined)}
              role={compactChat ? 'log' : undefined}
              aria-labelledby={compactChat ? threadLabel : undefined}
              tabIndex={compactChat ? 0 : undefined}
              ref={compactChat ? threadScroll.viewport : undefined}
              onScroll={compactChat ? threadScroll.onScroll : undefined}
            >
              <ol className={roomClass(compactChat ? 'cwr-list cwr-chat-messages' : 'cwr-list')}>
                {[thread, ...replies].map((message) => (
                  <Message
                    key={message.message_id}
                    {...props}
                    message={message}
                    reply={message.reply_to_id ? byId.get(message.reply_to_id) : undefined}
                    quote={
                      room.allow_comments && !room.archived && !thread.recalled_at
                        ? () => cite(message, true)
                        : undefined
                    }
                  />
                ))}
              </ol>
            </div>
            {compactChat && !threadScroll.atBottom && (
              <JumpToBottomButton
                label={t('rooms.chat.jumpToLatest')}
                onClick={threadScroll.scrollToBottom}
              />
            )}
            {room.allow_comments && !room.archived && !thread.recalled_at ? (
              <Composer
                key={thread.message_id}
                {...props}
                thread={thread}
                trackSend={(sending) => {
                  setThreadSending(sending)
                  props.trackSend(sending)
                }}
                quote={threadQuote}
                clearQuote={() => setThreadQuote(undefined)}
                editorRef={threadEditor}
                filesByDraft={filesByDraft}
                setFilesForDraft={setFilesForDraft}
              />
            ) : !room.archived ? (
              <p className={roomClass('cwim-muted cwr-chat-notice')}>
                {t('rooms.chat.commentsOff')}
              </p>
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
  editorRef,
  filesByDraft,
  setFilesForDraft,
}: ComposerProps) {
  const members = rosterMembers(room, ownId)
  const draftKey = thread ? threadKey(keyOf(room), thread.message_id) : roomKey(keyOf(room))
  const doc = drafts.get(draftKey) ?? emptyComposerDocument()
  const content = composerDocumentToText(doc)
  const files = filesByDraft.get(draftKey) ?? []
  const [attachmentError, setAttachmentError] = useState(false)
  const op = useOperation(t, { successFeedback: false })
  const prepared = useRef(new Map<File, string>())
  const localEditorRef = useRef<InlineRichEditorHandle | null>(null)
  const activeEditorRef = editorRef ?? localEditorRef
  const channel = room.kind === 'channel'
  const compactChat = channel || room.kind === 'group'
  const messageLabel = t(
    channel ? (thread ? 'rooms.chat.comment' : 'rooms.chat.postContent') : 'rooms.chat.message',
  )
  const oversize = hasOversizeAttachments(files, room.max_attachment_bytes)
  const mayAttach = Boolean(uploadAttachment && room.max_attachment_bytes > 0)
  const addFiles = (added: readonly PendingAttachment[]) =>
    setFilesForDraft(draftKey, (current) => [...current, ...added])
  const addRawFiles = (raw: readonly File[]) => {
    if (!mayAttach || raw.length === 0) return
    setFilesForDraft(draftKey, (current) => [...current, ...createPendingAttachments(raw)])
  }
  const names = useMemo(() => rosterNames(room), [room])
  const triggers = useMemo<ComposerTrigger[]>(() => {
    const options = members.map((member) => {
      const displayName = names.get(member.member_id) || member.actor || member.member_id
      return {
        id: member.member_id,
        kind: 'mention' as const,
        label: `@${displayName}`,
        text: `@${displayName}`,
        description: displayName !== member.member_id ? member.member_id : undefined,
        keywords: [displayName, member.member_id, member.actor ?? ''],
      }
    })
    if (room.role !== 'member') {
      const everyoneChip = t('rooms.chat.everyoneChip')
      options.push({
        id: 'everyone',
        kind: 'mention',
        label: everyoneChip,
        text: everyoneChip,
        description: t('rooms.chat.everyone'),
        keywords: ['all', 'everyone', '所有人'],
      })
    }
    if (options.length === 0) return []
    return [
      {
        char: '@',
        label: t('rooms.chat.mentions'),
        emptyMessage: t('rooms.chat.mentionEmpty'),
        options,
      },
    ]
  }, [members, names, room.role, t])

  const sendLabel = t(
    op.pending
      ? 'rooms.working'
      : room.kind === 'channel' && !thread
        ? 'rooms.chat.post'
        : 'rooms.chat.send',
  )
  const mentionButton = triggers.length > 0 && (
    <Button
      type="button"
      className={roomClass(compactChat ? 'cwr-summary-action cwr-chat-mention' : undefined)}
      disabled={op.pending}
      aria-label={t('rooms.chat.mentions')}
      onClick={() => activeEditorRef.current?.insertTrigger('@')}
    >
      {compactChat ? (
        <>
          <Members />
          <span className={roomClass('cwim-visually-hidden')}>{t('rooms.chat.mentions')}</span>
        </>
      ) : (
        t('rooms.chat.mentions')
      )}
    </Button>
  )

  return (
    <ChatComposer
      className={roomClass(compactChat ? 'cwr-chat-compose' : 'cwr-card cwr-stack')}
      surfaceClassName={
        compactChat ? roomClass('cwim-composer-surface cwr-chat-entry') : 'cwim-composer-surface'
      }
      actionsClassName={
        compactChat
          ? roomClass('cwim-composer-actions cwr-row cwr-chat-tools')
          : roomClass('cwim-composer-actions cwr-row')
      }
      onSubmit={(event) => {
        event.preventDefault()
        if ((!content.trim() && !files.length) || oversize) return
        const mentionTokens = composerDocumentTokens(doc, 'mention')
        const mentions = mentionTokens
          .map((token) => token.id)
          .filter((id) => members.some((member) => member.member_id === id))
        const mentionAll =
          room.role !== 'member' && mentionTokens.some((token) => token.id === 'everyone')
        void op.run(async (signal) => {
          trackSend(true)
          try {
            setAttachmentError(false)
            const attachmentIds: string[] = []
            for (const { file } of files) {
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
                  mentions,
                  mention_all: mentionAll,
                  attachmentIds,
                },
              },
              signal,
            )
            if (!signal.aborted && succeeded(result)) {
              setDraft(draftKey, emptyComposerDocument())
              setFilesForDraft(draftKey, () => [])
              prepared.current.clear()
              clearQuote()
              reload()
            }
            return result
          } finally {
            trackSend(false)
          }
        })
      }}
      header={
        quote || files.length > 0 ? (
          <>
            {quote && (
              <div className={roomClass(compactChat ? 'cwr-row cwr-chat-citing' : 'cwr-row')}>
                <p>{t('rooms.chat.citing', { member: author(quote) })}</p>
                <Button type="button" onClick={clearQuote}>
                  {t('rooms.cancel')}
                </Button>
              </div>
            )}
            <PendingAttachments
              entries={files}
              onRemove={(entry) => {
                setFilesForDraft(draftKey, (current) =>
                  current.filter((candidate) => candidate.key !== entry.key),
                )
                prepared.current.delete(entry.file)
              }}
              removeLabel={(file) => t('rooms.chat.removeAttachment', { file: file.name })}
              disabled={op.pending}
              maxBytes={room.max_attachment_bytes}
              sizeError={t('rooms.err.attachmentSize')}
            />
          </>
        ) : undefined
      }
      drop={
        mayAttach
          ? {
              disabled: op.pending,
              label: t('rooms.chat.dropToAttach'),
              onDropFiles: addRawFiles,
            }
          : undefined
      }
      editor={{
        editorRef: activeEditorRef,
        value: doc,
        onChange: (next) => setDraft(draftKey, next),
        onPasteFiles: mayAttach ? addRawFiles : undefined,
        submitShortcut: channel && !thread ? 'mod-enter' : 'enter',
        triggers,
        readOnly: op.pending,
        maxLength: 8000,
        'aria-label': messageLabel,
        placeholder: compactChat
          ? t('rooms.chat.composerPlaceholder', { room: room.name })
          : messageLabel,
      }}
      tools={
        <>
          {mayAttach && (
            <AttachmentPicker
              label={
                compactChat ? (
                  <>
                    <Plus />
                    <span className={roomClass('cwim-visually-hidden')}>
                      {t('rooms.chat.attach')}
                    </span>
                  </>
                ) : (
                  t('rooms.chat.attach')
                )
              }
              count={files.length}
              disabled={op.pending}
              onAdd={addFiles}
            />
          )}
          {mentionButton}
        </>
      }
      send={{
        className: compactChat ? roomClass('cwr-chat-send') : undefined,
        disabled: op.pending || oversize || (!content.trim() && !files.length),
        children:
          compactChat && !op.pending ? (
            <>
              <ArrowUp />
              <span className={roomClass('cwim-visually-hidden')}>{sendLabel}</span>
            </>
          ) : (
            sendLabel
          ),
      }}
    >
      {attachmentError && (
        <p className={roomClass('cwim-error')} role="alert">
          {t('rooms.err.attach')}
        </p>
      )}
      {!attachmentError && <Feedback text={op.feedback} />}
    </ChatComposer>
  )
}

function Message({
  message,
  reply,
  onThread,
  threadDisabled,
  quote,
  replies,
  ...props
}: ChatProps & {
  message: RoomMessage
  reply?: RoomMessage
  onThread?: () => void
  threadDisabled?: boolean
  quote?: () => void
  replies?: number
}) {
  const { room, rooms, ownId, t, call, action, format, renderAttachments, reload } = props
  const [editing, setEditing] = useState(false)
  const [edit, setEdit] = useState(message.content)
  const [forward, setForward] = useState(false)
  const [destination, setDestination] = useState('')
  const op = useOperation(t, { successFeedback: false })
  const own = authorId(message) === ownId
  const recalled = Boolean(message.recalled_at)
  const attachments = recalled ? [] : projectAttachments(message.attachments)
  const targets = rooms.filter((entry) => writablePost(entry) && entry.room_id !== room.room_id)
  const group = room.kind === 'group'
  const [actionsOpen, setActionsOpen] = useState(false)
  const [reactionsOpen, setReactionsOpen] = useState(false)
  const [recallOpen, setRecallOpen] = useState(false)
  const [recallBusy, setRecallBusy] = useState(false)
  const reactionTrigger = useRef<HTMLButtonElement>(null)
  const actionsTrigger = useRef<HTMLButtonElement>(null)
  const editBox = useRef<HTMLTextAreaElement>(null)
  const forwardSelect = useRef<HTMLInputElement>(null)
  const reactionMenuId = useId()
  const actionMenuId = useId()
  const portal = usePortalContainer(actionsTrigger.current ?? reactionTrigger.current)
  const reactions = new Map<string, { count: number; selected: boolean }>()
  for (const reaction of message.reactions) {
    const state = reactions.get(reaction.emoji)
    if (state) {
      state.count += 1
      state.selected ||= reaction.member_id === ownId
    } else {
      reactions.set(reaction.emoji, {
        count: 1,
        selected: reaction.member_id === ownId,
      })
    }
  }
  const canReact = !room.archived
  const canEdit = own && !room.archived && !editing
  const canRecall = !room.archived && (own || room.role !== 'member')
  const canForward = targets.length > 0 && Boolean(message.content)
  const hasActions = Boolean(onThread || quote || canEdit || canRecall || canForward)
  useEffect(() => {
    if (editing) editBox.current?.focus()
  }, [editing])
  useEffect(() => {
    if (forward) forwardSelect.current?.focus()
  }, [forward])
  const controls = (
    <div className={roomClass('cwr-row')}>
      {REACTIONS.map((emoji) => {
        const selected = message.reactions.some(
          (reaction) => reaction.emoji === emoji && reaction.member_id === ownId,
        )
        const count = message.reactions.filter((reaction) => reaction.emoji === emoji).length
        return (
          <Button
            key={emoji}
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
          </Button>
        )
      })}
      {onThread && (
        <Button type="button" disabled={threadDisabled} onClick={onThread}>
          {t(room.kind === 'channel' ? 'rooms.chat.comments' : 'rooms.chat.replies', {
            count: replies ?? 0,
          })}
        </Button>
      )}
      {quote && (
        <Button type="button" onClick={quote}>
          {t('rooms.chat.quote')}
        </Button>
      )}
      {own && !room.archived && !editing && (
        <Button
          type="button"
          onClick={() => {
            setEdit(message.content)
            setEditing(true)
          }}
        >
          {t('rooms.chat.edit')}
        </Button>
      )}
      {!room.archived && (own || room.role !== 'member') && (
        <Confirm
          label={t('rooms.chat.recall')}
          question={t('rooms.chat.recallConfirm')}
          action={() => action('recall_message', { message_id: message.message_id })}
          t={t}
        />
      )}
      {targets.length > 0 && message.content && (
        <Button type="button" aria-expanded={forward} onClick={() => setForward((value) => !value)}>
          {t('rooms.chat.forward')}
        </Button>
      )}
    </div>
  )

  function closeReactionMenu(reason: 'escape' | 'tab' | 'outside') {
    setReactionsOpen(false)
    if (reason === 'escape') requestAnimationFrame(() => reactionTrigger.current?.focus())
  }

  function closeActionMenu(reason: 'escape' | 'tab' | 'outside') {
    setActionsOpen(false)
    if (reason === 'escape') requestAnimationFrame(() => actionsTrigger.current?.focus())
  }

  const groupFooter =
    canReact || hasActions ? (
      <div className={roomClass('cwr-row cwr-group-message-foot')}>
        {Array.from(reactions, ([emoji, state]) => (
          <button
            key={emoji}
            type="button"
            className={roomClass('cwr-msg-reaction')}
            aria-label={t('rooms.chat.reaction', { emoji })}
            aria-pressed={state.selected}
            disabled={room.archived}
            onClick={() =>
              void action('react', {
                message_id: message.message_id,
                emoji,
                reaction: state.selected ? 'remove' : 'add',
              })
            }
          >
            <span aria-hidden="true">{emoji}</span>
            {state.count > 0 && <span>{state.count}</span>}
          </button>
        ))}
        {canReact && (
          <IconButton
            ref={reactionTrigger}
            type="button"
            variant="ghost"
            size="sm"
            className={roomClass('cwr-msg-action-trigger')}
            aria-label={t('rooms.chat.addReaction')}
            title={t('rooms.chat.addReaction')}
            aria-haspopup="menu"
            aria-expanded={reactionsOpen}
            aria-controls={reactionsOpen ? reactionMenuId : undefined}
            onClick={() => {
              setActionsOpen(false)
              setReactionsOpen((open) => !open)
            }}
          >
            <Emoji />
          </IconButton>
        )}
        {hasActions && (
          <IconButton
            ref={actionsTrigger}
            type="button"
            variant="ghost"
            size="sm"
            className={roomClass('cwr-msg-action-trigger')}
            aria-label={t('rooms.chat.messageActions')}
            title={t('rooms.chat.messageActions')}
            aria-haspopup="menu"
            aria-expanded={actionsOpen}
            aria-controls={actionsOpen ? actionMenuId : undefined}
            onClick={() => {
              setReactionsOpen(false)
              setActionsOpen((open) => !open)
            }}
          >
            <More />
          </IconButton>
        )}
        {reactionsOpen && (
          <Menu
            id={reactionMenuId}
            className={roomClass('cwr-msg-menu')}
            container={portal ?? undefined}
            anchor={portal ? reactionTrigger.current : undefined}
            maxHeight={280}
            aria-label={t('rooms.chat.reactions')}
            onDismiss={closeReactionMenu}
          >
            <MenuGroup
              className={roomClass('cwr-msg-reaction-options')}
              aria-label={t('rooms.chat.reactions')}
            >
              {REACTIONS.map((emoji) => {
                const state = reactions.get(emoji)
                const selected = state?.selected ?? false
                return (
                  <MenuRow
                    key={emoji}
                    className={roomClass('cwr-msg-reaction-option')}
                    aria-label={t(selected ? 'rooms.chat.removeReaction' : 'rooms.chat.reaction', {
                      emoji,
                    })}
                    data-selected={selected || undefined}
                    onClick={() => {
                      setReactionsOpen(false)
                      requestAnimationFrame(() => reactionTrigger.current?.focus())
                      void action('react', {
                        message_id: message.message_id,
                        emoji,
                        reaction: selected ? 'remove' : 'add',
                      })
                    }}
                  >
                    <span aria-hidden="true">{emoji}</span>
                    {state && state.count > 0 && <span aria-hidden="true">{state.count}</span>}
                  </MenuRow>
                )
              })}
            </MenuGroup>
          </Menu>
        )}
        {actionsOpen && (
          <Menu
            id={actionMenuId}
            className={roomClass('cwr-msg-menu')}
            container={portal ?? undefined}
            anchor={portal ? actionsTrigger.current : undefined}
            maxHeight={280}
            aria-label={t('rooms.chat.messageActions')}
            onDismiss={closeActionMenu}
          >
            {onThread && (
              <MenuRow
                className={roomClass('cwi-menu-action')}
                disabled={threadDisabled}
                onClick={() => {
                  setActionsOpen(false)
                  onThread()
                }}
              >
                <MessageActionLabel icon={<Bubble />}>
                  {replies ? t('rooms.chat.replies', { count: replies }) : t('rooms.chat.reply')}
                </MessageActionLabel>
              </MenuRow>
            )}
            {quote && (
              <MenuRow
                className={roomClass('cwi-menu-action')}
                onClick={() => {
                  setActionsOpen(false)
                  quote()
                }}
              >
                <MessageActionLabel icon={<Comment />}>{t('rooms.chat.quote')}</MessageActionLabel>
              </MenuRow>
            )}
            {canEdit && (
              <MenuRow
                className={roomClass('cwi-menu-action')}
                onClick={() => {
                  setActionsOpen(false)
                  setEdit(message.content)
                  setEditing(true)
                }}
              >
                <MessageActionLabel icon={<Pencil />}>{t('rooms.chat.edit')}</MessageActionLabel>
              </MenuRow>
            )}
            {canForward && (
              <MenuRow
                className={roomClass('cwi-menu-action')}
                onClick={() => {
                  setActionsOpen(false)
                  setForward(true)
                }}
              >
                <MessageActionLabel icon={<Move />}>{t('rooms.chat.forward')}</MessageActionLabel>
              </MenuRow>
            )}
            {canRecall && (
              <MenuRow
                className={roomClass('cwi-menu-action cwr-menu-danger')}
                onClick={() => {
                  setActionsOpen(false)
                  setRecallOpen(true)
                }}
              >
                <MessageActionLabel icon={<Trash />}>{t('rooms.chat.recall')}</MessageActionLabel>
              </MenuRow>
            )}
          </Menu>
        )}
      </div>
    ) : null
  const body = (
    <>
      <div className={roomClass(group ? 'cwr-row cwr-group-byline' : 'cwr-row')}>
        <MemberProfileButton
          name={author(message)}
          onOpen={() => props.onProfile({ messageId: message.message_id })}
          t={t}
          showInitial={!group}
          variant="plain"
        />
        {author(message) !== authorId(message) && (
          <small className={roomClass('cwim-muted')}>
            <bdi>
              @{message.speaker_actor} · {message.speaker_node_id.slice(-8)}
            </bdi>
          </small>
        )}
        <time dateTime={message.created_at}>{format(message.created_at)}</time>
        {!recalled && message.edit_version > 0 && (
          <span className={roomClass('cwim-muted')}>{t('rooms.chat.edited')}</span>
        )}
      </div>
      {recalled ? (
        <p className={roomClass('cwim-muted')}>{t('rooms.chat.recalled')}</p>
      ) : (
        <>
          {message.reply_to_id && (
            <blockquote className={roomClass('cwr-quote')}>
              {reply && !reply.recalled_at ? (
                <>
                  <Avatar name={author(reply)} id={authorId(reply)} size={20} />
                  <bdi>{author(reply)}</bdi>
                  <p className={roomClass('cwr-text')} dir="auto">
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
              className={roomClass('cwr-stack')}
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
                <Textarea
                  ref={editBox}
                  dir="auto"
                  rows={3}
                  value={edit}
                  maxLength={8000}
                  onChange={(event) => setEdit(event.currentTarget.value)}
                />
              </Label>
              <div className={roomClass('cwr-row')}>
                <Button type="submit">{t('rooms.save')}</Button>
                <Button type="button" onClick={() => setEditing(false)}>
                  {t('rooms.cancel')}
                </Button>
              </div>
            </form>
          ) : (
            <MessageBubble
              className={roomClass(group ? 'cwr-msg-text' : 'cwr-text')}
              text={message.content}
              mentions={room.members.map((member): MessageMention => {
                const displayName =
                  rosterNames(room).get(member.member_id) || member.actor || member.member_id
                return {
                  id: member.member_id,
                  label: displayName,
                  aliases: [member.member_id, ...(member.actor ? [member.actor] : [])],
                  self: member.member_id === ownId,
                }
              })}
              mentionAll={message.mention_all}
              hideEmpty={group}
              copyLabel={t('rooms.chat.copyMessage')}
              copiedLabel={t('rooms.chat.copied')}
              copyCodeLabel={t('rooms.chat.copyCode')}
              copiedCodeLabel={t('rooms.chat.copied')}
              footer={group ? groupFooter : undefined}
            />
          )}
          {!!attachments.length &&
            (renderAttachments?.({ ...targetOf(room), seq: message.seq, attachments }) ?? (
              <AttachmentStrip className={roomClass('cwr-list cwr-msg-files')}>
                {attachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.attachmentId}
                    name={attachment.filename}
                    size={attachment.size}
                  />
                ))}
              </AttachmentStrip>
            ))}
          {group && ((onThread && Boolean(replies)) || (own && room.read_receipts_enabled)) && (
            <div className={roomClass('cwr-row cwr-group-message-meta')}>
              {onThread && Boolean(replies) && (
                <Button
                  type="button"
                  className={roomClass('cwr-msg-thread-link')}
                  onClick={onThread}
                >
                  <Bubble />
                  {t('rooms.chat.replies', { count: replies ?? 0 })}
                </Button>
              )}
              {own && room.read_receipts_enabled && (
                <ReadReceipts room={room} message={message} t={t} call={call} icon={<Read />} />
              )}
            </div>
          )}
          {!group && controls}
          {forward && (
            <form
              className={roomClass('cwr-stack')}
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
                <Select
                  required
                  triggerRef={forwardSelect}
                  value={destination}
                  onChange={(nextValue) => setDestination(nextValue)}
                  options={[
                    { value: '', label: '' },
                    ...targets.map((entry) => ({
                      value: `${entry.host_node_id}/${entry.room_id}`,
                      label: entry.name,
                    })),
                  ]}
                />
              </Label>
              <Button type="submit" disabled={!destination || op.pending}>
                {t('rooms.chat.forward')}
              </Button>
            </form>
          )}
          <Feedback text={op.feedback} />
        </>
      )}
    </>
  )
  return (
    <li
      className={roomClass(
        group ? 'cwr-message cwr-group-message' : 'cwr-card cwr-message cwr-stack',
      )}
      tabIndex={-1}
      data-cwr-message={message.message_id}
      data-cwr-seq={message.seq}
      data-cwi-received={own || recalled ? undefined : message.message_id}
    >
      {group && <Avatar name={author(message)} id={authorId(message)} size={40} />}
      {group ? <div className={roomClass('cwr-msg-body')}>{body}</div> : body}
      {recallOpen && (
        <ConfirmDialog
          title={t('rooms.chat.recallConfirm')}
          confirmLabel={t('rooms.chat.recall')}
          cancelLabel={t('rooms.cancel')}
          busy={recallBusy}
          onDismiss={() => {
            setRecallOpen(false)
            requestAnimationFrame(() => actionsTrigger.current?.focus())
          }}
          onConfirm={() => {
            if (recallBusy) return
            setRecallBusy(true)
            void action('recall_message', { message_id: message.message_id }).finally(() => {
              setRecallBusy(false)
              setRecallOpen(false)
              requestAnimationFrame(() => actionsTrigger.current?.focus())
            })
          }}
        />
      )}
    </li>
  )
}

function MessageActionLabel({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <>
      <span className={roomClass('cwi-menu-icon')} aria-hidden="true">
        {icon}
      </span>
      <span>{children}</span>
    </>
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
  const autofocus = room.kind === 'group' || room.kind === 'channel'
  useEffect(() => {
    if (autofocus) query.current?.focus({ preventScroll: true })
  }, [autofocus])
  const op = useOperation(t)
  return (
    <RoomSection title={t('rooms.search.title')}>
      {close && (
        <Button type="button" className={roomClass('cwr-chat-search-close')} onClick={close}>
          {t('rooms.close')}
        </Button>
      )}
      <form
        className={roomClass('cwr-stack')}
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
          <Input ref={query} name="query" type="search" maxLength={500} />
        </Label>
        <div className={roomClass('cwr-grid')}>
          <Label title={t('rooms.search.actor')}>
            <Select
              name="member"
              defaultValue=""
              options={[
                { value: '', label: t('rooms.search.all') },
                ...members.map((member) => ({ value: member.member_id, label: member.member_id })),
              ]}
            />
          </Label>
          {!rosterHidden(room) && !!room.tags.length && (
            <Label title={t('rooms.search.tag')}>
              <Select
                name="tag"
                defaultValue=""
                options={[
                  { value: '', label: t('rooms.search.all') },
                  ...room.tags.map((tag) => ({ value: tag.tag_id, label: tag.name })),
                ]}
              />
            </Label>
          )}
          <Label title={t('rooms.search.from')}>
            <Input type="date" name="from" />
          </Label>
          <Label title={t('rooms.search.to')}>
            <Input type="date" name="to" />
          </Label>
        </div>
        <div className={roomClass('cwr-row')}>
          <label className={roomClass('cwr-check')}>
            <Checkbox name="attachments" />
            {t('rooms.search.attachments')}
          </label>
          <label className={roomClass('cwr-check')}>
            <Checkbox name="host" />
            {t('rooms.search.host')}
          </label>
        </div>
        <Button type="submit" disabled={op.pending}>
          {t(op.pending ? 'rooms.working' : 'rooms.search.title')}
        </Button>
      </form>
      {results && !results.length && (
        <p className={roomClass('cwim-muted')}>{t('rooms.search.none')}</p>
      )}
      {!!results?.length && (
        <ol className={roomClass('cwr-list')}>
          {results.map((message) => (
            <li className={roomClass('cwr-card')} key={message.message_id}>
              <div className={roomClass('cwr-row')}>
                {!canSelect || canSelect(message) ? (
                  <Button type="button" onClick={() => select(message)}>
                    <bdi>{author(message)}</bdi>
                  </Button>
                ) : (
                  <strong>
                    <bdi>{author(message)}</bdi>
                  </strong>
                )}
                <time dateTime={message.created_at}>{format(message.created_at)}</time>
              </div>
              <p className={roomClass('cwr-text')} dir="auto">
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
