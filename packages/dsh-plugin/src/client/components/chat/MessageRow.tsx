import * as React from 'react'
import type { HumanRoomMessage } from '../../imViews.js'
import { Button, IconButton, TextInput, colors } from '../ui.js'
import { Markdown, markdownLabels } from '../markdown.js'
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
  },
): React.ReactElement {
  const { room, call, t, refresh, message } = props
  const [error, setError] = React.useState<string | null>(null)
  const [edit, setEdit] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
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
  const emojis = [...new Set([...message.reactions.map((reaction) => reaction.emoji), '👍'])]
  return (
    <article
      className="cw-message-row"
      data-human-message-id={message.message_id}
      data-message-id={message.message_id}
      data-seq={message.seq || undefined}
    >
      <header style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <strong>{message.speaker_name || message.speaker_actor}</strong>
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
        <button
          className="cw-message-reply"
          disabled={!reply}
          onClick={() => reply && props.onScrollTo?.(reply.message_id)}
        >
          {reply ? quotePreview(reply, t) : t('chat.quoteUnavailable')}
        </button>
      ) : null}
      {recalled ? (
        <span>{t('chat.recalled')}</span>
      ) : edit !== null ? (
        <>
          <TextInput value={edit} onChange={(event) => setEdit(event.target.value)} />
          <Button
            small
            disabled={busy || !edit.trim()}
            onClick={() => void action('im.editMessage', { content: edit.trim() })}
          >
            {t('chat.saveEdit')}
          </Button>
          <Button small onClick={() => setEdit(null)}>
            {t('common.cancel')}
          </Button>
        </>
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
            <div key={index}>
              <Button
                small
                disabled={!props.onPreview}
                onClick={() => props.onPreview?.(attachment)}
              >
                {String(item['filename'] ?? item['name'] ?? t('chat.attachment'))}
              </Button>
              {props.onDownload ? (
                <Button small onClick={() => props.onDownload?.(attachment)}>
                  {t('chat.download')}
                </Button>
              ) : null}
            </div>
          )
        })}
      {persisted ? (
        <div className="cw-message-actions">
          {props.onQuote ? (
            <IconButton title={t('chat.quote')} onClick={() => props.onQuote?.(message)}>
              ↩
            </IconButton>
          ) : null}
          {props.onOpenThread && room.allow_comments && !message.thread_root_id ? (
            <Button small onClick={() => props.onOpenThread?.(message)}>
              {t('chat.thread')}
            </Button>
          ) : null}
          {mine && writable ? (
            <Button small onClick={() => setEdit(message.content)}>
              {t('chat.edit')}
            </Button>
          ) : null}
          {(mine || room.role !== 'member') && writable ? (
            <Button small danger disabled={busy} onClick={() => void action('im.recallMessage')}>
              {t('chat.recallAction')}
            </Button>
          ) : null}
          {emojis.map((emoji) => {
            const users = message.reactions.filter((r) => r.emoji === emoji)
            const pressed = users.some((r) => r.member_id === self)
            return (
              <Button
                small
                key={emoji}
                title={t('chat.reactWith', { emoji })}
                aria-pressed={pressed}
                disabled={busy || !writable}
                onClick={() =>
                  void action('im.react', { emoji, reaction: pressed ? 'remove' : 'add' })
                }
              >
                {emoji} {users.length || ''}
              </Button>
            )
          })}
        </div>
      ) : null}
      {error ? <div role="alert">{error}</div> : null}
    </article>
  )
}
