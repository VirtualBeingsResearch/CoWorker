import * as React from 'react'
import type { HumanRoomMessage } from '../../imViews.js'
import { Button } from '../ui.js'
import { AnnouncementBar } from './AnnouncementBar.js'
import { ChatHeader } from './ChatHeader.js'
import { Composer } from './Composer.js'
import { FederationBanner } from './FederationBanner.js'
import { MediaPreviewPanel } from './MediaPreviewPanel.js'
import { MessageList } from './MessageList.js'
import { RightDrawer, type DrawerMode } from './RightDrawer.js'
import type { RoomPanelProps } from './roomPanels.js'
import { SearchPanel } from './SearchPanel.js'
import { SpaceOverview } from './SpaceOverview.js'
import { ThreadPanel } from './ThreadPanel.js'
import { TombstoneBanner } from './TombstoneBanner.js'
import { VoiceStage } from './VoiceStage.js'

export type RoomStageProps = RoomPanelProps & {
  onOpenRoom?: (roomId: string, hostNodeId: string) => void
  initialMode?: DrawerMode
  /** Open the DM pane scoped to a room member (allow_member_dm). */
  onOpenMemberDm?: (nodeId: string) => void
}
export function RoomStage(props: RoomStageProps): React.ReactElement {
  return (
    <ActiveRoom
      key={JSON.stringify([
        props.room.host_node_id,
        props.room.room_id,
        props.room.actor,
        props.initialMode,
      ])}
      {...props}
    />
  )
}
function ActiveRoom(props: RoomStageProps): React.ReactElement {
  const { room: sourceRoom, t } = props
  const [selfNode, setSelfNode] = React.useState(
    typeof sourceRoom.self_node_id === 'string' ? sourceRoom.self_node_id : '',
  )
  React.useEffect(() => {
    let active = true
    if (!selfNode)
      void props
        .call('im.getNode')
        .then((value) => {
          const node = String((value as Record<string, unknown>)?.['node_id'] ?? '')
          if (active && node) setSelfNode(node)
        })
        .catch(() => undefined)
    return () => {
      active = false
    }
  }, [props.call, selfNode])
  const room = React.useMemo(
    () => ({ ...sourceRoom, self_node_id: selfNode }),
    [sourceRoom, selfNode],
  )
  const stageProps = { ...props, room }
  const [drawer, setDrawer] = React.useState<DrawerMode | 'search' | 'thread' | 'preview' | null>(
    props.initialMode ?? 'members',
  )
  const [rootId, setRootId] = React.useState('')
  const [quoteId, setQuoteId] = React.useState('')
  const [focus, setFocus] = React.useState<{ id: string } | null>(null)
  const [attachment, setAttachment] = React.useState<unknown>(null)
  const root = room.messages.find((m) => m.message_id === rootId)
  const onPreview = (value: unknown) => {
    setAttachment(value)
    setDrawer('preview')
  }
  const onThread = (message: HumanRoomMessage) => {
    setRootId(message.thread_root_id || message.message_id)
    setDrawer('thread')
  }
  const onJump = (message: HumanRoomMessage) => {
    if (message.thread_root_id) onThread(message)
    else setDrawer(null)
    setFocus({ id: message.message_id })
  }
  const close = () => setDrawer(null)
  return (
    <section
      className="cw-room-stage"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
      }}
    >
      <ChatHeader {...stageProps} onOpen={setDrawer} />
      <AnnouncementBar {...stageProps} />
      <FederationBanner {...stageProps} />
      <TombstoneBanner {...stageProps} />
      <div style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
        <main
          style={{
            display: 'flex',
            flex: 1,
            flexDirection: 'column',
            minWidth: 0,
            minHeight: 0,
            overflow: 'auto',
          }}
        >
          {room.kind === 'space' ? (
            <SpaceOverview
              {...stageProps}
              onOpenRoom={(id) => {
                const child = room.visible_rooms.find((entry) => entry.room_id === id)
                if (child) props.onOpenRoom?.(id, child.host_node_id)
              }}
            />
          ) : room.kind === 'voice' ? (
            <VoiceStage {...stageProps} />
          ) : (
            <>
              <MessageList
                {...stageProps}
                focus={focus}
                messages={room.messages.filter((m) => !m.thread_root_id)}
                onQuote={(m) => setQuoteId(m.message_id)}
                onThread={onThread}
                onPreview={onPreview}
                onDownload={onPreview}
              />
              <Composer
                {...stageProps}
                quote={room.messages.find((m) => m.message_id === quoteId)}
                clearQuote={() => setQuoteId('')}
              />
            </>
          )}
        </main>
        {drawer === 'preview' || drawer === 'thread' || drawer === 'search' ? (
          <aside className="cw-right-drawer" style={{ overflow: 'auto' }}>
            <header className="cw-right-drawer-header">
              <strong>
                {t(
                  drawer === 'thread'
                    ? 'chat.thread'
                    : drawer === 'search'
                      ? 'room.search'
                      : 'chat.preview',
                )}
              </strong>
              <Button small onClick={close}>
                {t('common.close')}
              </Button>
            </header>
            {drawer === 'preview' ? (
              <MediaPreviewPanel
                {...stageProps}
                key={String((attachment as { attachment_id?: string })?.attachment_id)}
                attachment={attachment}
              />
            ) : drawer === 'search' ? (
              <SearchPanel {...stageProps} onJump={onJump} />
            ) : root ? (
              <ThreadPanel
                {...stageProps}
                key={rootId}
                root={root}
                focus={focus}
                onPreview={onPreview}
              />
            ) : (
              <p>{t('chat.threadEmpty')}</p>
            )}
          </aside>
        ) : (
          <RightDrawer {...stageProps} mode={drawer} onClose={close} />
        )}
      </div>
    </section>
  )
}
