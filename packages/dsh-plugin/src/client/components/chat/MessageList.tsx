import * as React from 'react'
import type { HumanRoomMessage } from '../../imViews.js'
import { EmptyState } from '../ui.js'
import { MessageRow } from './MessageRow.js'
import { failureText, object, observeReceipts, scope } from './receipts.js'
import type { RoomPanelProps } from './roomPanels.js'

type Props = RoomPanelProps & {
  messages: HumanRoomMessage[]
  focus: { id: string } | null
  onThread?: (m: HumanRoomMessage) => void
  onQuote?: (m: HumanRoomMessage) => void
  onPreview: (attachment: unknown) => void
  onDownload?: (attachment: unknown) => void
}
function Receipt(props: RoomPanelProps & { message: HumanRoomMessage }): React.ReactElement {
  const { room, call, t, message } = props
  const [result, setResult] = React.useState<Record<string, unknown> | null>(null),
    [error, setError] = React.useState('')
  const load = async () => {
    if (result) {
      setResult(null)
      return
    }
    try {
      setError('')
      setResult(
        object(
          await call('im.getReadReceipts', {
            ...scope(room),
            message_id: message.message_id,
            seq: message.seq,
          }),
        ),
      )
    } catch (e) {
      setError(failureText(e))
    }
  }
  const showNames = room.members_visible || room.role !== 'member'
  const summary = (key: 'read' | 'unread') => {
    const list = result?.[key]
    return showNames && Array.isArray(list)
      ? list.join(', ') || '—'
      : String(result?.[key + '_count'] ?? (Array.isArray(list) ? list.length : 0))
  }
  return (
    <div>
      <button type="button" className="cw-read-receipts" onClick={() => void load()}>
        {t('chat.readReceiptsHint')}
      </button>
      {result && (
        <small className="cw-receipt-summary">
          {t('chat.readBy')}: {summary('read')} · {t('chat.unreadBy')}: {summary('unread')}
        </small>
      )}
      {error && <small role="alert">{error}</small>}
    </div>
  )
}
export function MessageList(props: Props): React.ReactElement {
  const { room, call, messages, focus, t } = props
  const root = React.useRef<HTMLDivElement>(null),
    seen = React.useRef(0)
  const seqKey = messages.map((m) => m.seq).join(',')
  const { room_id, host_node_id, actor } = room
  React.useEffect(() => {
    if (!root.current || !room.read_receipts_enabled) return
    return observeReceipts(root.current, seen, async (seq) => {
      await call('im.markRead', { room_id, host_node_id, actor, seq })
    })
  }, [seqKey, room.read_receipts_enabled, call, room_id, host_node_id, actor])
  const scroll = (id: string) => {
    const node = Array.from(
      root.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [],
    ).find((el) => el.dataset['messageId'] === id)
    node?.scrollIntoView({ block: 'center' })
    node?.focus({ preventScroll: true })
  }
  React.useEffect(() => {
    if (focus) scroll(focus.id)
  }, [focus])
  return (
    <div
      ref={root}
      className="cw-scroll"
      style={{ overflow: 'auto', flex: 1, minHeight: 0, padding: '6px 12px' }}
    >
      {!messages.length && <EmptyState>{t('chat.empty')}</EmptyState>}
      {messages.map((m) => (
        <div key={m.message_id}>
          <MessageRow
            {...props}
            message={m}
            messages={room.messages}
            onScrollTo={scroll}
            {...(props.onQuote ? { onQuote: props.onQuote } : {})}
            {...(props.onThread && room.allow_comments ? { onOpenThread: props.onThread } : {})}
            onPreview={props.onPreview}
            onDownload={props.onDownload}
          />
          {room.read_receipts_enabled && m.seq > 0 && <Receipt {...props} message={m} />}
        </div>
      ))}
    </div>
  )
}
