/**
 * The collaboration space's own panel in DeepSeek Harness: a Space, its
 * documents, its work, its chats and the inbox, in the four columns beside the
 * sidebar.
 *
 * The panel asks its host where the platform is and who the person at the
 * device is there (`platformBootstrap`); the page then talks to the platform
 * itself, on its loopback address, with the session token it was given.
 *
 * What the plugin has besides the platform is reached from the page's column:
 * the conversation panel, for a chat this page cannot read itself and for
 * every conversation that is no Space's; and the call that is going on,
 * whichever panel it was started in.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { RoomView } from '@virtualbeings/im-proto/node'
import { DshPlatform, type PlatformSession, type VoiceCall } from '@coworker/platform-ui/dsh'
import { VoiceCallBar } from '@coworker/ui/voice'
import type { ImApi } from './api.js'
import type { Translate } from './index.js'
import { callShownAs } from './voice/column.js'
import { maySpeakIn, type VoiceSessions } from './voice/sessions.js'

export const PLATFORM_PANEL = 'coworker-platform'

/** Asks the host for a session on the platform. Every call is given a new token. */
export const platformBootstrap = (api: ImApi): Promise<PlatformSession> =>
  api.invoke<PlatformSession>('platformBootstrap', {}, new AbortController().signal)

/** How often the room a call is in is read again, as the conversation panel reads its rooms. */
const ROOMS_MS = 6_000

/**
 * The call that is going on, for the foot of the column: named after its room
 * and kept in step with it. The call is the plugin's — it goes on whichever
 * panel is open — so this reads it, and asks of it; it ends only by being hung up.
 */
function useCall(
  sessions: VoiceSessions,
  api: ImApi,
): { call: VoiceCall | null; leave: (() => void) | null; roomUri: string | undefined } {
  const snapshot = useSyncExternalStore(sessions.subscribe, sessions.getSnapshot)
  const roomId = snapshot?.session.call.roomId
  const hostNodeId = snapshot?.session.call.hostNodeId
  const call = snapshot?.session.call
  const [rooms, setRooms] = useState<RoomView[]>()
  useEffect(() => {
    if (roomId === undefined) return
    // The room's name, and what it allows whoever is in the call: read again now and then for as long as the call goes on.
    let live = true
    const read = (): void => {
      void api.invoke<RoomView[]>('listRooms', {}, new AbortController().signal).then(
        (listed) => {
          if (live) setRooms(listed)
        },
        () => undefined,
      )
    }
    read()
    const timer = setInterval(read, ROOMS_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [api, roomId, hostNodeId])
  const room = rooms?.find((one) => one.room_id === roomId && one.host_node_id === hostNodeId)
  useEffect(() => {
    // As the room allows: a call the person may no longer send in sends nothing.
    if (call && room) call.setSpeakPermission(maySpeakIn(room))
  }, [call, room])
  if (!snapshot) return { call: null, leave: null, roomUri: undefined }
  return {
    call: callShownAs(snapshot, room?.name),
    leave: () => sessions.leave(),
    roomUri: room
      ? `obj:im:${room.parent_space?.room_id ?? room.room_id}:${room.room_id}`
      : undefined,
  }
}

export interface PlatformPanelProps {
  api: ImApi
  /** The language DeepSeek Harness is reading in. */
  locale: string
  /** The plugin's calls, which go on whichever panel is open. */
  sessions: VoiceSessions
  /** Shows a chat in the conversation panel, by its address. */
  openRoom: (uri: string) => void
  /** Opens the conversation panel: for every conversation that is no Space's, and for the node's own pages. */
  openConversations: () => void
  t: Translate
}

export function PlatformPanel({
  api,
  locale,
  sessions,
  openRoom,
  openConversations,
  t,
}: PlatformPanelProps) {
  const { call, leave, roomUri } = useCall(sessions, api)
  return (
    <DshPlatform
      bootstrap={() => platformBootstrap(api)}
      locale={locale}
      openRoom={openRoom}
      openConversations={openConversations}
      openNodeSettings={openConversations}
      call={call}
      onLeaveCall={leave ?? undefined}
      callBar={
        call ? (
          <VoiceCallBar
            sessions={sessions}
            roomTitle={call.room}
            canSpeak={call.controls?.mayShare ?? false}
            openRoom={() => (roomUri ? openRoom(roomUri) : openConversations())}
            t={t}
          />
        ) : undefined
      }
    />
  )
}

/** Four things side by side — a Space's four modules — in the sidebar, in the host's own line. */
export function PlatformIcon({ size, active }: { size: number; active: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      <path d="M17 13.5v7M13.5 17h7" />
    </svg>
  )
}
