import * as React from 'react'
import { IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HumanRoomMessage } from '../../imViews.js'
import {
  Button,
  DownloadIcon,
  EditIcon,
  EyeIcon,
  IconButton,
  Pill,
  ReplyIcon,
  TextInput,
  ThreadIcon,
  colors,
} from '../ui.js'
import { Markdown, markdownLabels } from '../markdown.js'
import { MemberProfileCard } from './MemberProfileCard.js'
import { quotePreview, type RoomPanelProps } from './roomPanels.js'

export function MessageRow(
  props: RoomPanelProps & {
    message: HumanRoomMessage & { delivery?: 'pending' | 'sent' | 'failed'; error?: string }
    messages?: readonly HumanRoomMessage[]
    onQuote?: (message: HumanRoomMessage) => void
    onOpenThread?: (message: HumanRoomMessage) => void
    onScrollTo?: (messageId: string) => void
    onPreview?: (attachment: unknown) => void
    onDownload?: (attachment: unknown) => void
    onOpenMemberDm?: (nodeId: string) => void
  },
): React.ReactElement {
  const { room, call, t, refresh, message } = props
  const [error, setError] = React.useState<string | null>(null)
  const [edit, setEdit] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [profileOpen, setProfileOpen] = React.useState(false)
  const labels = React.useMemo(() => markdownLabels(t), [t])
  const recalled = Boolean(message.recalled_at)
  const reply = (props.messages ?? room.messages).find(
    (item) => item.message_id === message.reply_to_id,
  )
  const mine =
    message.speaker_node_id === room['self_node_id'] && message.speaker_actor === room.actor
  const persisted = message.seq > 0 && !recalled
  const writable = persisted && !room['migrated_to']
  const action = async (endpoint: string, fields: Record<string, unknown> = {}) => {
    if (!writable || busy) return
    setBusy(true)
    setError(null)
    try {
      await call(endpoint, {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        message_id: message.message_id,
        ...fields,
      })
      await refresh()
      setEdit(null)
    } catch (failure) {
      setError(String(failure))
    } finally {
      setBusy(false)
    }
  }
  const self = `${room.actor}@${room['self_node_id']}`
  const reactions = [...new Set(message.reactions.map((reaction) => reaction.emoji))].map(
    (emoji) => ({ emoji, users: message.reactions.filter((r) => r.emoji === emoji) }),
  )
  const speaker = message.speaker_name || `${message.speaker_actor}@${message.speaker_node_id}`
  return (
    <article
      className="cw-message-row"
      data-human-message-id={message.message_id}
      data-message-id={message.message_id}
      data-seq={message.seq || undefined}
    >
      <header style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Button
          small
          variant="ghost"
          className="cw-message-speaker"
          onClick={() => setProfileOpen(true)}
        >
          {speaker}
        </Button>
        <time dateTime={message.created_at} style={{ color: colors.labelTertiary, fontSize: 11 }}>
          {new Date(message.created_at).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </time>
        {message.edit_version > 0 && !recalled ? <small>{t('chat.edited')}</small> : null}
        {message.delivery ? (
          <small title={message.error}>{t(`chat.delivery.${message.delivery}`)}</small>
        ) : null}
      </header>
      {!recalled && message.reply_to_id ? (
        <Button
          small
          variant="ghost"
          className="cw-message-reply"
          disabled={!reply}
          onClick={() => reply && props.onScrollTo?.(reply.message_id)}
        >
          <span>
            {reply
              ? `${reply.speaker_name || reply.speaker_actor}: ${quotePreview(reply, t)}`
              : t('chat.quoteUnavailable')}
          </span>
        </Button>
      ) : null}
      {recalled ? (
        <span>{t('chat.recalled')}</span>
      ) : edit !== null ? (
        <div className="cw-message-edit">
          <TextInput
            autoFocus
            value={edit}
            onChange={(event) => setEdit(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setEdit(null)
              if (event.key === 'Enter' && !event.shiftKey && edit.trim()) {
                event.preventDefault()
                void action('im.editMessage', { content: edit.trim() })
              }
            }}
          />
          <Button
            small
            primary
            disabled={busy || !edit.trim()}
            onClick={() => void action('im.editMessage', { content: edit.trim() })}
          >
            {t('chat.saveEdit')}
          </Button>
          <Button small onClick={() => setEdit(null)}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : (
        <Markdown text={message.content} labels={labels} />
      )}
      {!recalled &&
        message.attachments.map((attachment, index) => {
          const item = (attachment && typeof attachment === 'object' ? attachment : {}) as Record<
            string,
            unknown
          >
          return (
            <div className="cw-message-files" key={index}>
              <Button
                small
                variant="ghost"
                className="cw-file-card"
                disabled={!props.onPreview}
                onClick={() => props.onPreview?.(attachment)}
              >
                <span className="cw-file-card-name">
                  {String(item['filename'] ?? item['name'] ?? t('chat.attachment'))}
                </span>
                <EyeIcon size={13} className="cw-file-card-open" />
              </Button>
              {props.onDownload ? (
                <IconButton
                  title={t('chat.download')}
                  onClick={() => props.onDownload?.(attachment)}
                >
                  <DownloadIcon size={13} />
                </IconButton>
              ) : null}
            </div>
          )
        })}
      {persisted ? (
        <div className="cw-message-actions">
          {props.onQuote ? (
            <IconButton title={t('chat.quote')} onClick={() => props.onQuote?.(message)}>
              <ReplyIcon size={13} />
            </IconButton>
          ) : null}
          {props.onOpenThread && room.allow_comments && !message.thread_root_id ? (
            <IconButton title={t('chat.thread')} onClick={() => props.onOpenThread?.(message)}>
              <ThreadIcon size={13} />
            </IconButton>
          ) : null}
          {mine && writable ? (
            <IconButton title={t('chat.edit')} onClick={() => setEdit(message.content)}>
              <EditIcon size={13} />
            </IconButton>
          ) : null}
          {(mine || room.role !== 'member') && writable ? (
            <IconButton
              title={t('chat.recallAction')}
              danger
              disabled={busy}
              onClick={() => void action('im.recallMessage')}
            >
              <IconTrashOutlineRegular size={13} />
            </IconButton>
          ) : null}
          {writable ? (
            <Pill
              className="cw-quick-emoji"
              title={t('chat.reactWith', { emoji: '👍' })}
              disabled={busy}
              onClick={() => void action('im.react', { emoji: '👍', reaction: 'add' })}
            >
              👍
            </Pill>
          ) : null}
        </div>
      ) : null}
      {!recalled && reactions.length > 0 ? (
        <div className="cw-reactions">
          {reactions.map(({ emoji, users }) => {
            const pressed = users.some((r) => r.member_id === self)
            return (
              <Pill
                key={emoji}
                active={pressed}
                className="cw-reaction-pill"
                title={t('chat.reactWith', { emoji })}
                aria-pressed={pressed}
                aria-label={`${emoji} ${users.length}`}
                disabled={busy || !writable}
                onClick={() =>
                  void action('im.react', { emoji, reaction: pressed ? 'remove' : 'add' })
                }
              >
                <span>{emoji}</span>
                <span>{users.length}</span>
              </Pill>
            )
          })}
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="cw-message-error">
          {error}
        </div>
      ) : null}
      <MemberProfileCard
        room={room}
        speaker={
          profileOpen ? { actor: message.speaker_actor, node_id: message.speaker_node_id } : null
        }
        t={t}
        onClose={() => setProfileOpen(false)}
        {...(props.onOpenMemberDm ? { onDm: props.onOpenMemberDm } : {})}
      />
    </article>
  )
}
