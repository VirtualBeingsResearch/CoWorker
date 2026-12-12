/*
 * The interface, whole: the surface every page stands on, the shell that lays
 * out its columns, and the page for wherever the person is.
 *
 *   <PlatformInterface client={…} me={…} mode="web" … />
 *
 * It is the same on a page of its own and beside the sidebar of DeepSeek
 * Harness. What differs is only what the host around it provides: where the
 * page is written to and read from, the panel that shows chats, and whether
 * the account's session is this page's to end.
 */
import { useEffect, type ReactNode } from 'react'
import type { PlatformClient } from './client/client.js'
import type { HostCapabilities, MeView } from './types.js'
import type { Locale } from './strings.js'
import { ChatElsewhere, PlatformShell } from './ui/shell.js'
import { Empty, Failure, Skeleton } from './ui/atoms.js'
import {
  useLoad,
  SurfaceProvider,
  useSurface,
  type Addressing,
  type SessionActions,
  type VoiceCall,
} from './ui/surface.js'
import { tr } from './strings.js'
import { Doc } from './views/Doc.js'
import { Drive } from './views/Drive.js'
import { Inbox } from './views/Inbox.js'
import { Migration } from './views/Migration.js'
import { Overview } from './views/Overview.js'
import { ProjectBoard } from './views/Board.js'
import { Settings } from './views/Settings.js'
import { WorkItem } from './views/WorkItem.js'

export type { Addressing, Locale, MeView, SessionActions, VoiceCall }

export interface PlatformInterfaceProps {
  client: PlatformClient
  me: MeView
  /** What kind of host this is, and what it can do. `null` until it is read, or when it says nothing. */
  capabilities: HostCapabilities | null
  mode: 'web' | 'desktop'
  locale: Locale
  onLocale?: (locale: Locale) => void
  address?: Addressing
  /** Gives a chat to the panel that shows chats. Absent where the page has none. */
  openRoom?: (uri: string) => void
  session?: SessionActions | null
  openNodeSettings?: () => void
  /** A call that is going on, kept on the foot of the resource column for as long as it does. */
  call?: VoiceCall | null
  onLeaveCall?: () => void
}

export function PlatformInterface(props: PlatformInterfaceProps) {
  return (
    <SurfaceProvider {...props}>
      <PlatformShell page={<AtPlace />} />
    </SurfaceProvider>
  )
}

/** The page for where the person is. */
export function AtPlace() {
  const { place, space } = useSurface()
  const spaceId = place.space_id ?? space?.space_id
  switch (place.view) {
    case 'overview':
      return spaceId ? <Overview spaceId={spaceId} /> : <Inbox />
    case 'inbox':
      return <Inbox />
    case 'settings':
      return <Settings />
    case 'migration':
      return spaceId ? <Migration spaceId={spaceId} /> : <Inbox />
    case 'doc':
      return place.uri ? <Doc uri={place.uri} /> : <Missing />
    case 'work':
      return place.uri ? <WorkItem uri={place.uri} /> : <Missing />
    case 'board':
      return place.uri ? <ProjectBoard projectUri={place.uri} /> : <Missing />
    case 'drive':
      return spaceId ? <Drive spaceId={spaceId} nodeId={place.node_id} /> : <Missing />
    case 'room':
      return place.uri ? <Room uri={place.uri} /> : <Missing />
  }
}

function Missing() {
  return <Empty title={tr('platform.ui.state.missing')} />
}

/** A chat. Its messages are read by the panel that shows chats, never by this page; here it is named, and handed over. */
function Room({ uri }: { uri: string }) {
  const { client, openRoom, space } = useSurface()
  const spaceId = space?.space_id ?? ''
  const tree = useLoad(spaceId, 'tree', () => client.tree(spaceId))
  const room = tree.status === 'ready' ? tree.data.rooms.find((one) => one.uri === uri) : undefined
  // Handed to the panel that shows chats, once it is found; the page under it only says where the chat went.
  useEffect(() => {
    if (room) openRoom?.(uri)
  }, [openRoom, uri, room])
  // The page says which page it is from the moment it is shown, and not only once it has read what it shows.
  const page = (inside: ReactNode) => (
    <div className="pw-page" data-pw-page="room" data-pw-uri={uri}>
      {inside}
    </div>
  )
  if (tree.status === 'failed') return page(<Failure failure={tree.failure} again={tree.again} />)
  if (tree.status === 'loading') return page(<Skeleton rows={4} />)
  if (!room) return page(<Missing />)
  return page(<ChatElsewhere name={room.name} />)
}
