/**
 * The collaboration platform's own panel in DeepSeek Harness (TC-HOST-03):
 * the Space, its documents, its work and its inbox, beside the conversations.
 *
 * The panel asks its host where the platform is and who the person at the
 * device is there (`platformBootstrap`); the page then talks to the platform
 * itself, on its loopback address, with the session token it was given. A
 * chat is handed to the conversation panel, which is the one that reads
 * messages.
 */
import { DshPlatform, type PlatformSession } from '@coworker/platform-ui/dsh'
import type { ImApi } from './api.js'

export const PLATFORM_PANEL = 'coworker-platform'

/** Asks the host for a session on the platform. Every call is given a new token. */
export const platformBootstrap = (api: ImApi): Promise<PlatformSession> =>
  api.invoke<PlatformSession>('platformBootstrap', {}, new AbortController().signal)

export function PlatformPanel({
  api,
  locale,
  openConversations,
}: {
  api: ImApi
  /** The language DeepSeek Harness is reading in. */
  locale: string
  /** Opens the conversation panel: for a chat the person picked, and for the node's own pages. */
  openConversations: () => void
}) {
  return (
    <DshPlatform
      bootstrap={() => platformBootstrap(api)}
      locale={locale}
      openRoom={openConversations}
      openNodeSettings={openConversations}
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
