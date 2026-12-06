import * as React from 'react'
import type { HumanRoomMessage } from '../../imViews.js'
import { Composer } from './Composer.js'
import { MessageList } from './MessageList.js'
import type { RoomPanelProps } from './roomPanels.js'

export function ThreadPanel(
  props: RoomPanelProps & {
    root: HumanRoomMessage
    focus: { id: string } | null
    onPreview: (v: unknown) => void
  },
): React.ReactElement {
  const { room, root } = props
  const [quoteId, setQuoteId] = React.useState('')
  const replies = room.messages
    .filter((m) => m.thread_root_id === root.message_id)
    .sort((a, b) => a.seq - b.seq)
  return (
    <section style={{ display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' }}>
      <MessageList
        {...props}
        messages={[root, ...replies]}
        onQuote={(m) => setQuoteId(m.message_id)}
      />
      <Composer
        {...props}
        root={root}
        quote={room.messages.find((m) => m.message_id === quoteId)}
        clearQuote={() => setQuoteId('')}
      />
    </section>
  )
}
