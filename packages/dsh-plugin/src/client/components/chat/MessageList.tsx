import * as React from 'react'
import type { HumanRoomMessage } from '../../imViews.js'
import { EmptyState, Modal } from '../ui.js'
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
  onOpenMemberDm?: (nodeId: string) => void
}
function Receipt(props: RoomPanelProps & { message: HumanRoomMessage }): React.ReactElement {
  const { room, call, t, message } = props
  const [open, setOpen] = React.useState(false)
  const [result, setResult] = React.useState<Record<string, unknown> | null>(null),
    [error, setError] = React.useState('')
  const load = async (): Promise<void> => {
    if (result) {
      setOpen(true)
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
      setOpen(true)
    } catch (e) {
      setError(failureText(e))
    }
  }
  const showNames = room.members_visible || room.role !== 'member'
  const column = (key: 'read' | 'unread'): React.ReactNode => {
    const list = result?.[key]
    const names = showNames && Array.isArray(list) ? (list as unknown[]).map(String) : []
    return (
      <section className="cw-receipt-column">
        <div className="cw-sidebar-heading">
          {t(key === 'read' ? 'chat.readBy' : 'chat.unreadBy')}
        </div>
        {names.length > 0 ? (
          names.map((name) => (
            <div className="cw-receipt-name" key={name}>
              {name}
            </div>
          ))
        ) : (
          <div className="cw-receipt-name">
            {showNames && Array.isArray(list)
              ? '—'
              : String(result?.[`${key}_count`] ?? (Array.isArray(list) ? list.length : 0))}
          </div>
        )}
      </section>
    )
  }
  return (
    <div>
      <button type="button" className="cw-read-receipts" onClick={() => void load()}>
        {t('chat.readReceiptsHint')}
      </button>
      {error && <small role="alert">{error}</small>}
      {open && result ? (
        <Modal
          title={t('chat.readReceiptsHint')}
          closeLabel={t('common.close')}
          onClose={() => setOpen(false)}
          width={360}
        >
          <div className="cw-receipt-columns">
            {column('read')}
            {column('unread')}
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
export function MessageList(props: Props): React.ReactElement {
  const { room, call, messages, focus, t } = props
  const root = React.useRef<HTMLDivElement>(null),
    seen = React.useRef(0)
  const seqKey = messages.map((m) => m.seq).join(',')
  const { room_id, host_node_id, actor } = room
  const channel = room.kind === 'channel'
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
  const commentCount = (id: string): number =>
    room.messages.filter((m) => m.thread_root_id === id && !m.recalled_at).length
  return (
    <div
      ref={root}
      className="cw-scroll"
      style={{ overflow: 'auto', flex: 1, minHeight: 0, padding: '6px 12px' }}
    >
      {!messages.length && <EmptyState>{t('chat.empty')}</EmptyState>}
      {messages.map((m) => (
        <div key={m.message_id}>
          {channel ? (
            <section className="cw-channel-card">
              <MessageRow
                {...props}
                message={m}
                messages={room.messages}
                onScrollTo={scroll}
                {...(props.onQuote ? { onQuote: props.onQuote } : {})}
                {...(props.onThread && room.allow_comments ? { onOpenThread: props.onThread } : {})}
                onPreview={props.onPreview}
                onDownload={props.onDownload}
                {...(props.onOpenMemberDm ? { onOpenMemberDm: props.onOpenMemberDm } : {})}
              />
              {room.allow_comments && props.onThread ? (
                <div className="cw-channel-comments">
                  <button
                    type="button"
                    className="cw-thread-bar"
                    onClick={() => props.onThread?.(m)}
                  >
                    💬 {t('chat.thread')} · {commentCount(m.message_id)}
                  </button>
                </div>
              ) : null}
            </section>
          ) : (
            <>
              <MessageRow
                {...props}
                message={m}
                messages={room.messages}
                onScrollTo={scroll}
                {...(props.onQuote ? { onQuote: props.onQuote } : {})}
                {...(props.onThread && room.allow_comments ? { onOpenThread: props.onThread } : {})}
                onPreview={props.onPreview}
                onDownload={props.onDownload}
                {...(props.onOpenMemberDm ? { onOpenMemberDm: props.onOpenMemberDm } : {})}
              />
              {room.read_receipts_enabled && m.seq > 0 && <Receipt {...props} message={m} />}
            </>
          )}
        </div>
      ))}
    </div>
  )
}
