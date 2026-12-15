/*
 * The host-side composition of the platform interface.
 *
 * The interface itself lives in `@coworker/ui/platform`; this shell keeps the
 * runtime surface (accounts, HTTP, event channels, routing) above it and
 * injects the collaboration editor and document title slots.
 */
import type { ReactNode } from 'react'
import {
  PlatformInterface as PlatformPages,
  type Locale,
  type MeView,
  type PlatformApi,
} from '@coworker/ui/platform'
import type { ConnectedAccountRegistry } from './client/accounts.js'
import type { PlatformClient } from './client/client.js'
import type { HostCapabilities } from './types.js'
import {
  SurfaceProvider,
  type Addressing,
  type CallControls,
  type SessionActions,
  type VoiceCall,
} from './ui/surface.js'
import { renderCollabEditor, renderDocumentTitle } from './editorAdapter.js'

export type { Addressing, CallControls, Locale, MeView, SessionActions, VoiceCall }

export interface PlatformInterfaceProps {
  client: PlatformClient
  accounts?: ConnectedAccountRegistry
  me: MeView
  capabilities: HostCapabilities | null
  mode: 'web' | 'desktop'
  locale: Locale
  onLocale?: (locale: Locale) => void
  address?: Addressing
  openRoom?: (uri: string) => void
  openConversations?: () => void
  session?: SessionActions | null
  openNodeSettings?: () => void
  call?: VoiceCall | null
  onLeaveCall?: () => void
  /** Host-specific call bar injected into the resource column. */
  callBar?: ReactNode
}

export function PlatformInterface(props: PlatformInterfaceProps) {
  return (
    <SurfaceProvider {...props}>
      <PlatformPages
        renderCollabEditor={renderCollabEditor}
        renderDocumentTitle={renderDocumentTitle}
        callBar={props.callBar}
      />
    </SurfaceProvider>
  )
}

export type { PlatformApi }
