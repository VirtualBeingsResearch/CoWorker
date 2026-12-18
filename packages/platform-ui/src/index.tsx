/*
 * The host-side composition of the platform interface.
 *
 * The interface itself lives in `@coworker/ui/platform`; this shell keeps the
 * runtime surface (accounts, HTTP, event channels, routing) above it and
 * injects the collaboration editor and document title slots.
 */
import { useMemo, type ReactNode } from 'react'
import {
  PlatformInterface as PlatformPages,
  type Locale,
  type MeView,
  type PlatformApi,
} from '@coworker/ui/platform'
import { ConnectedAccountRegistry, RoutedClient } from './client/accounts.js'
import type { PlatformClient } from './client/client.js'
import type { HostCapabilities } from './types.js'
import { SurfaceProvider, type Addressing, type SessionActions } from './ui/surface.js'
import { createCollabEditorRenderer, renderDocumentTitle } from './editorAdapter.js'

export type { Addressing, Locale, MeView, SessionActions }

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
  /** Host-specific call bar injected into the resource column. */
  callBar?: ReactNode
}

export function PlatformInterface(props: PlatformInterfaceProps) {
  const editorClient = useMemo(
    () => (props.accounts ? new RoutedClient(props.accounts) : props.client),
    [props.accounts, props.client],
  )
  const renderCollabEditor = useMemo(() => createCollabEditorRenderer(editorClient), [editorClient])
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
