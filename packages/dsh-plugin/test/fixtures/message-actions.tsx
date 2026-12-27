import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PortalProvider } from '@coworker/ui/portal'
import { ConfirmProvider } from '@coworker/ui/patterns'
import { ToastProvider } from '@coworker/ui/primitives'
import '@coworker/ui/theme/dsh-host.css'
import {
  RoomDetail,
  RoomSettings,
  conversationLayoutScope,
  conversationListScope,
  hostScope,
  roomClass,
  roomsScope,
  type RoomCall,
  type RoomAction,
  type RoomMessage,
  type RoomOutcome,
  type RoomTranslate,
  type RoomView,
} from '@coworker/ui/im'
import { roomEn } from '../../src/client/rooms/locales.js'

const t: RoomTranslate = (key, args) =>
  roomEn[key as keyof typeof roomEn].replace(/\{(\w+)\}/g, (placeholder, name) =>
    String(args?.[name] ?? placeholder),
  )

const timestamp = '2026-01-01T12:00:00.000Z'
const ownId = 'user@host'

function makeMessage(id: string, overrides: Partial<RoomMessage> = {}): RoomMessage {
  return {
    message_id: id,
    client_msg_id: id,
    seq: +id.split('-')[1]!,
    speaker_actor: 'user',
    speaker_node_id: 'host',
    speaker_name: 'Me',
    content: 'Hello group',
    created_at: timestamp,
    mentions: [],
    mention_all: false,
    attachments: [],
    edit_version: 0,
    reactions: [],
    ...overrides,
  }
}

const initialMessages: RoomMessage[] = [
  makeMessage('m-1', {
    reactions: [
      { emoji: '👍', member_id: ownId },
      { emoji: '👍', member_id: 'alice@peer' },
      { emoji: '❤️', member_id: 'alice@peer' },
    ],
  }),
  makeMessage('m-2', {
    speaker_actor: 'alice',
    speaker_node_id: 'peer',
    speaker_name: 'Alice',
    content: 'Welcome!',
  }),
]

const roomTemplate = {
  room_id: 'room',
  host_node_id: 'host',
  owner_member_id: 'alice@peer',
  kind: 'group',
  name: 'Fixture group',
  archived: false,
  reachable: true,
  role: 'member',
  members_visible: true,
  members: [],
  tags: [],
  allow_comments: true,
  post_policy: 'all',
  invite_policy: 'all_members',
  read_receipts_enabled: false,
  member_count: 2,
} satisfies Partial<RoomView>

function Fixture() {
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const [messages, setMessages] = useState(initialMessages)
  const [lastAction, setLastAction] = useState('')
  const room = { ...roomTemplate, messages } as RoomView
  const elsewhere = {
    ...roomTemplate,
    room_id: 'elsewhere',
    name: 'Elsewhere',
    messages: [],
  } as RoomView
  const call: RoomCall = async <T,>(method: string, payload: unknown) => {
    if (method === 'roomAction') {
      const request = payload as {
        action: string
        params?: {
          message_id?: string
          emoji?: string
          reaction?: 'add' | 'remove'
          content?: string
        }
      }
      setLastAction(`${request.action} ${JSON.stringify(request.params ?? {})}`)
      const messageId = request.params?.message_id
      if (request.action === 'react' && messageId && request.params?.emoji) {
        const { emoji, reaction } = request.params
        setMessages((rows) =>
          rows.map((row) => {
            if (row.message_id !== messageId) return row
            const reactions = row.reactions.filter(
              (entry) => !(entry.emoji === emoji && entry.member_id === ownId),
            )
            if (reaction === 'add') reactions.push({ emoji, member_id: ownId })
            return { ...row, reactions }
          }),
        )
      }
      if (request.action === 'edit_message' && messageId && request.params?.content) {
        setMessages((rows) =>
          rows.map((row) =>
            row.message_id === messageId
              ? { ...row, content: request.params!.content!, edit_version: row.edit_version + 1 }
              : row,
          ),
        )
      }
      if (request.action === 'recall_message' && messageId) {
        setMessages((rows) =>
          rows.map((row) =>
            row.message_id === messageId ? { ...row, recalled_at: timestamp } : row,
          ),
        )
      }
      return { status: 'accepted' } as RoomOutcome as T
    }
    return { status: 'accepted' } as RoomOutcome as T
  }
  return (
    <div
      data-cw-theme="dsh"
      className={`${hostScope} ${roomsScope} ${conversationLayoutScope} ${conversationListScope}`}
    >
      <PortalProvider container={portal}>
        <div
          className={roomClass('cwi-main')}
          style={{ height: 'calc(100vh - 16px)', display: 'flex', flexDirection: 'column' }}
        >
          <div
            className={roomClass('cwi-main-scroll')}
            style={{ flex: '1 1 0', minHeight: 0, overflow: 'auto' }}
          >
            <div className={roomClass('cwr cwr-chat-frame')}>
              <RoomDetail
                room={room}
                rooms={[room, elsewhere]}
                t={t}
                call={call}
                localActor={{ actorId: 'user', nodeId: 'host' }}
                locale="en"
                peers={[]}
                onShortcutHandled={() => {}}
                open={() => {}}
                alias=""
                setAlias={() => {}}
                infoOpen={false}
                onToggleInfo={() => {}}
                reload={() => {}}
                format={(value) => new Date(value).toISOString()}
                trackSend={() => {}}
                readVisible
                onRead={() => {}}
                openDirect={() => {}}
                privateChats={[]}
                privateChatsFailed={false}
                privateChatsBusy={false}
                hasUnreadPrivateChat={() => false}
                openRoomDm={() => {}}
                drafts={new Map()}
                setDraft={() => {}}
              />
            </div>
          </div>
        </div>
        <output aria-label="Last action">{lastAction}</output>
        <div ref={setPortal} className="cw-portal-root" />
      </PortalProvider>
    </div>
  )
}

function PolicyFixture() {
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const [room, setRoom] = useState(
    () =>
      ({
        ...roomTemplate,
        role: 'owner',
        allow_member_dm: false,
        allow_comments: true,
        allow_multi_hop: true,
        slow_mode_seconds: 0,
        max_attachment_bytes: 0,
        announcement_version: 0,
        extensions: {},
      }) as unknown as RoomView,
  )
  const [alias, setAlias] = useState('')
  const [lastAction, setLastAction] = useState('')
  const action: RoomAction = async (name, params = {}) => {
    setLastAction(JSON.stringify({ name, params }))
    setRoom((current) => ({ ...current, ...params }) as RoomView)
    return { status: 'accepted' }
  }
  return (
    <div
      data-cw-theme="dsh"
      className={`${hostScope} ${roomsScope} ${conversationLayoutScope} ${conversationListScope}`}
      style={{ width: 760, boxSizing: 'border-box', padding: 16 }}
    >
      <PortalProvider container={portal}>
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
        <output aria-label="Last action">{lastAction}</output>
        <div ref={setPortal} className="cw-portal-root" />
      </PortalProvider>
    </div>
  )
}

const target = document.querySelector<HTMLElement>('#fixture')!
createRoot(target).render(
  <ToastProvider>
    <ConfirmProvider defaults={{ cancelLabel: 'Cancel', confirmLabel: 'Confirm' }}>
      {target.dataset.mode === 'policies' ? <PolicyFixture /> : <Fixture />}
    </ConfirmProvider>
  </ToastProvider>,
)
