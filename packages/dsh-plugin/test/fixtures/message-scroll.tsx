import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Chat } from '../../src/client/rooms/chat.js'
import { RoomSettings } from '../../src/client/rooms/settings.js'
import type { RoomCall, RoomMessage, RoomView } from '../../src/client/rooms/types.js'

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
        peers={[]}
        rooms={[room]}
        localActor={{ nodeId: 'host' }}
      />
    </>
  )
}

createRoot(document.querySelector('#fixture')!).render(<Fixture />)
