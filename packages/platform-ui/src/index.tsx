/*
 * The interface, whole: the surface every page stands on, the shell that lays
 * out its columns, and the page for wherever the person is.
 *
 *   <PlatformInterface client={…} me={…} mode="web" … />
 *
 * It is the same on a page of its own and beside the sidebar of DeepSeek
 * Harness. What differs is only what the host around it provides: where the
 * page is written to and read from, the panel that shows the chats this page
 * cannot read itself, and whether the account's session is this page's to end.
 */
import { useState, type FormEvent } from 'react'
import type { ConnectedAccountRegistry } from './client/accounts.js'
import type { PlatformClient } from './client/client.js'
import type { HostCapabilities, MeView } from './types.js'
import type { Locale } from './strings.js'
import { PlatformShell } from './ui/shell.js'
import { Button, Chip, Empty, Field } from './ui/atoms.js'
import {
  SurfaceProvider,
  useSurface,
  type Addressing,
  type CallControls,
  type SessionActions,
  type VoiceCall,
} from './ui/surface.js'
import { tr } from './strings.js'
import { Doc } from './views/Doc.js'
import { Drive } from './views/Drive.js'
import { Inbox } from './views/Inbox.js'
import { Migration } from './views/Migration.js'
import { Overview } from './views/Overview.js'
import { Room } from './views/Room.js'
import { ProjectBoard } from './views/Board.js'
import { Settings } from './views/Settings.js'
import { WorkItem } from './views/WorkItem.js'

export type { Addressing, CallControls, Locale, MeView, SessionActions, VoiceCall }

export interface PlatformInterfaceProps {
  client: PlatformClient
  /**
   * The other platforms the person is also connected on. With it the page
   * holds several accounts at once, and what is asked of the platform is
   * answered by the one that owns it; without it the page is the one account.
   */
  accounts?: ConnectedAccountRegistry
  me: MeView
  /** What kind of host this is, and what it can do. `null` until it is read, or when it says nothing. */
  capabilities: HostCapabilities | null
  mode: 'web' | 'desktop'
  locale: Locale
  onLocale?: (locale: Locale) => void
  address?: Addressing
  /**
   * Gives a chat to the panel that shows chats, by its address. Only a chat
   * this page cannot read itself is given. Absent where there is no panel.
   */
  openRoom?: (uri: string) => void
  /** Opens every conversation the host shows, beside the chats of a Space. Absent where the host shows none. */
  openConversations?: () => void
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
  const { place, space, capabilities } = useSurface()
  const spaceId = place.space_id ?? space?.space_id
  switch (place.view) {
    case 'overview':
      if (spaceId) return <Overview spaceId={spaceId} />
      return capabilities?.kind === 'coworker' ? <CoworkerOnboarding /> : <Inbox />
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

function CoworkerOnboarding() {
  const { client, accounts, go, setSettingsTab } = useSurface()
  const [name, setName] = useState(() => tr('platform.ui.onboarding.defaultName'))
  const [inviteCoworker, setInviteCoworker] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const create = async () => {
    const trimmed = name.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    try {
      const home = accounts?.home()
      const targetClient = home?.client ?? client
      const created = await targetClient.createSpace({
        name: trimmed,
        modules: ['im', 'doc', 'work', 'drive'],
        invite_coworker: inviteCoworker,
      })
      if (home && accounts) {
        await accounts.refresh()
        accounts.select(created.space.space_id, home)
      }
      go({ view: 'overview', space_id: created.space.space_id })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void create()
  }

  const openInvites = () => {
    setSettingsTab('profile')
    go({ view: 'settings' })
  }

  return (
    <div className="pw-onboarding-stage" data-pw-page="coworker-onboarding">
      <section className="pw-onboarding-card">
        <div className="pw-onboarding-head">
          <Chip tone="accent">{tr('platform.ui.onboarding.badge')}</Chip>
          <h2 className="pw-title pw-onboarding-title">{tr('platform.ui.onboarding.title')}</h2>
          <p className="pw-muted">{tr('platform.ui.onboarding.subtitle')}</p>
        </div>
        <form className="pw-stack" onSubmit={submit}>
          <Field label={tr('platform.ui.onboarding.spaceName')}>
            {(a11y) => (
              <input
                {...a11y}
                className="pw-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={120}
                required
              />
            )}
          </Field>
          <label className="pw-onboarding-toggle">
            <span className="pw-onboarding-toggle-copy">
              <strong>{tr('platform.ui.onboarding.inviteToggleTitle')}</strong>
              <span className="pw-muted pw-small">
                {tr('platform.ui.onboarding.inviteToggleHint')}
              </span>
            </span>
            <input
              type="checkbox"
              className="pw-toggle-input"
              checked={inviteCoworker}
              onChange={(event) => setInviteCoworker(event.target.checked)}
            />
          </label>
          {error && (
            <p className="pw-error" role="alert">
              {error}
            </p>
          )}
          <div className="pw-onboarding-actions">
            <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
              {tr('platform.ui.onboarding.createPrimary')}
            </Button>
            <Button type="button" variant="default" disabled={busy} onClick={openInvites}>
              {tr('platform.ui.onboarding.goInviteLink')}
            </Button>
          </div>
        </form>
      </section>
      <div className="pw-onboarding-caps" aria-hidden="true">
        <Chip>{tr('platform.ui.onboarding.capDocs')}</Chip>
        <Chip>{tr('platform.ui.onboarding.capWork')}</Chip>
        <Chip>{tr('platform.ui.onboarding.capDrive')}</Chip>
      </div>
    </div>
  )
}
