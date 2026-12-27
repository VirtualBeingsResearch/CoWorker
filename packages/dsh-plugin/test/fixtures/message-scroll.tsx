import { roomClass } from '@coworker/ui/im'
import { ConfirmProvider, type ComposerDocument } from '@coworker/ui/patterns'
import { ToastProvider } from '@coworker/ui/primitives'
import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Chat,
  RoomInfoPanel,
  RoomSettings,
  conversationLayoutScope,
  roomsScope,
} from '@coworker/ui/im'
import { RoomDetail } from '@coworker/ui/im'
import { roomEn, roomZh } from '../../src/client/rooms/locales.js'
import type {
  RoomCall,
  RoomMessage,
  RoomTranslate,
  RoomView,
} from '../../src/client/rooms/types.js'

const timestamp = '2026-01-01T12:00:00.000Z'
function message(id: string, thread?: string): RoomMessage {
  return {
    message_id: id,
    client_msg_id: id,
    seq: +id.split('-')[1]!,
    speaker_actor: 'alice',
    speaker_node_id: 'peer',
    speaker_name: 'Alice',
    content: id,
    created_at: timestamp,
    mentions: [],
    mention_all: false,
    attachments: [],
    thread_root_id: thread,
    edit_version: 0,
    reactions: [],
  }
}

const t = (key: string) => key
const action = async () => ({ status: 'accepted' })
const call: RoomCall = async <T,>() => ({ status: 'accepted' }) as T
const roomTemplate = {
  room_id: 'room',
  host_node_id: 'host',
  owner_member_id: 'alice@peer',
  kind: 'group',
  name: 'Group',
  archived: true,
  role: 'member',
  members_visible: true,
  members: [],
  tags: [],
  allow_comments: true,
} satisfies Partial<RoomView>

function Fixture() {
  const [messages, setMessages] = useState(() => [
    ...Array.from({ length: 70 }, (_, i) => message(`root-${i + 1}`)),
    ...Array.from({ length: 15 }, (_, i) => message(`reply-${i + 1}`, 'root-70')),
  ])
  const [alias, setAlias] = useState('Initial alias')
  const room = { ...roomTemplate, messages } as RoomView
  return (
    <>
      <button onClick={() => setMessages((rows) => [...rows, message(`root-${rows.length + 1}`)])}>
        Append root
      </button>
      <button
        onClick={() =>
          setMessages((rows) => [...rows, message(`reply-${rows.length + 1}`, 'root-70')])
        }
      >
        Append reply
      </button>
      <button
        onClick={() => setAlias(alias === 'Initial alias' ? 'External alias' : 'Initial alias')}
      >
        Change stored alias
      </button>
      <output aria-label="Stored alias">{alias}</output>
      <Chat
        room={room}
        rooms={[room]}
        ownId="user@host"
        t={t}
        call={call}
        action={action}
        format={String}
        reload={() => {}}
        trackSend={() => {}}
        readVisible
        onRead={() => {}}
        onProfile={() => {}}
        drafts={new Map()}
        setDraft={() => {}}
      />
      <RoomSettings
        room={room}
        action={action}
        t={t}
        alias={alias}
        setAlias={setAlias}
        rooms={[room]}
        peers={[]}
        localActor={{ actorId: 'user', nodeId: 'host' }}
      />
    </>
  )
}

function ChannelFixture({ locale }: { locale: string }) {
  const catalog = locale === 'zh-CN' ? roomZh : roomEn
  const translate: RoomTranslate = (key, args) =>
    catalog[key].replace(/\{(\w+)\}/g, (placeholder, name) => String(args?.[name] ?? placeholder))
  const room = {
    ...roomTemplate,
    kind: 'channel',
    name: 'Fixture channel',
    archived: false,
    reachable: true,
    member_count: 2,
    post_policy: 'admins_only',
    invite_policy: 'admins_only',
    messages: [message('root-1'), message('reply-2', 'root-1'), message('root-3')],
  } as RoomView
  const [drafts, setDrafts] = useState(new Map<string, ComposerDocument>())
  const [sent, setSent] = useState('')
  const [infoOpen, setInfoOpen] = useState(false)
  const pendingSend = useRef<() => void>()
  const submit: RoomCall = async <T,>(method: string, payload: unknown, signal: AbortSignal) => {
    if (method === 'postRoom') {
      setSent(JSON.stringify(payload))
      await new Promise<void>((resolve) => {
        pendingSend.current = resolve
      })
    }
    return call<T>(method, payload, signal)
  }
  return (
    <div className={roomClass(`${conversationLayoutScope} ${roomsScope}`)}>
      <div style={{ position: 'relative', display: 'flex' }}>
        <div
          className={roomClass('cwi-main')}
          style={{ height: 'calc(100vh - 16px)', flex: '1 1 0', minInlineSize: 0 }}
        >
          <div className={roomClass('cwi-main-scroll')}>
            <div className={roomClass('cwr cwr-chat-frame')}>
              <RoomDetail
                room={room}
                rooms={[room]}
                t={translate}
                call={submit}
                localActor={{ actorId: 'user', nodeId: 'host' }}
                locale={locale}
                peers={[]}
                onShortcutHandled={() => {}}
                open={() => {}}
                alias=""
                setAlias={() => {}}
                infoOpen={infoOpen}
                onToggleInfo={() => setInfoOpen((open) => !open)}
                reload={() => {}}
                format={String}
                trackSend={() => {}}
                readVisible
                onRead={() => {}}
                openDirect={() => {}}
                privateChats={[]}
                privateChatsFailed={false}
                privateChatsBusy={false}
                hasUnreadPrivateChat={() => false}
                openRoomDm={() => {}}
                drafts={drafts}
                setDraft={(key, value) => setDrafts((current) => new Map(current).set(key, value))}
              />
            </div>
          </div>
        </div>
        {infoOpen && (
          <aside className={roomClass('cwi-info-pane')} aria-label={translate('rooms.info.title')}>
            <RoomInfoPanel
              room={room}
              t={translate}
              action={(name) =>
                call('roomAction', {
                  host_node_id: room.host_node_id,
                  room_id: room.room_id,
                  action: name,
                  params: {},
                })
              }
              alias=""
              setAlias={() => {}}
              peers={[]}
              rooms={[room]}
              localActor={{ actorId: 'user', nodeId: 'host' }}
              ownId="user@host"
              onClose={() => setInfoOpen(false)}
              onInvite={() => {}}
              onMembers={() => {}}
            />
          </aside>
        )}
      </div>
      <button type="button" onClick={() => pendingSend.current?.()}>
        Complete send
      </button>
      <output aria-label="Sent payload">{sent}</output>
    </div>
  )
}

const target = document.querySelector<HTMLElement>('#fixture')!
createRoot(target).render(
  <ToastProvider>
    <ConfirmProvider defaults={{ cancelLabel: 'Cancel', confirmLabel: 'Confirm' }}>
      {target.dataset.locale ? <ChannelFixture locale={target.dataset.locale} /> : <Fixture />}
    </ConfirmProvider>
  </ToastProvider>,
)
