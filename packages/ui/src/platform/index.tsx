/*
 * The platform interface, as pure presentation over a host-provided surface.
 *
 * The host shell owns accounts, HTTP, event channels and collaboration. It
 * provides a SurfaceValue through the shared context and injects the two
 * heavy slots (collaborative editor and document title) and an optional call
 * bar, so this module never imports another domain layer.
 */
import { pwClass } from './classes.js'
import './platform.module.css'
import { useState, type FormEvent, type ReactNode } from 'react'
import { Button, Checkbox, EmptyState, Field, Input, Tag } from '../primitives/index.js'
import { useTr } from '../i18n.js'
import type { RenderCollabEditor, RenderDocumentTitle } from './collabEditorSlot.js'
import { PlatformShell } from './ui/shell.js'
import { useSurface } from './surface.js'
import { Doc } from './views/Doc.js'
import { Drive } from './views/Drive.js'
import { Inbox } from './views/Inbox.js'
import { Migration } from './views/Migration.js'
import { Overview } from './views/Overview.js'
import { Room } from './views/Room.js'
import { ProjectBoard } from './views/Board.js'
import { Settings } from './views/Settings.js'
import { WorkItem } from './views/WorkItem.js'

export type {
  CollabEditorHandle,
  CollabEditorSlotProps,
  DocumentTitleSlotProps,
  RenderCollabEditor,
  RenderDocumentTitle,
} from './collabEditorSlot.js'
export * from './adapter.js'
export * from './failure.js'
export * from './surface.js'
export * from './types.js'
export * from './uri.js'
export * from './canonicalUri.js'
export * from './models.js'
export * from './search.js'
export * from './markdownBlocks.js'
export { Failure, PlatformDialog, TrustMark, isAState } from './ui/controls.js'
export { Markdown, SuggestionBlock, type Deciding } from './ui/Markdown.js'
export { Palette } from './ui/palette.js'
export { stateCalled, stateName, statesOf, type StateSaid } from './ui/labels.js'
export { Discussion, Thread } from './ui/discussion.js'
export { ObjectCard, ObjectCards } from './ui/cards.js'
export { asksForSearch, HostMark, PageHead, placeOfUri, useFollow } from './ui/shell.js'
export { ProjectBoard } from './views/Board.js'
export { Doc } from './views/Doc.js'
export { Drive } from './views/Drive.js'
export { Inbox } from './views/Inbox.js'
export { Migration } from './views/Migration.js'
export { Overview } from './views/Overview.js'
export { Room, Timeline } from './views/Room.js'
export { RoomLinks, RoomPicker } from './views/RoomLinks.js'
export { Settings } from './views/Settings.js'
export { WorkItem } from './views/WorkItem.js'

export interface PlatformInterfaceProps {
  /** Collab editor assembled by the host from its schema, plugins and provider. */
  renderCollabEditor?: RenderCollabEditor
  /** Document title control shown above a document body. */
  renderDocumentTitle?: RenderDocumentTitle
  /** Voice call bar assembled by the host, if the host has a richer one. */
  callBar?: ReactNode
}

export function PlatformInterface({
  renderCollabEditor,
  renderDocumentTitle,
  callBar,
}: PlatformInterfaceProps) {
  return (
    <PlatformShell
      callBar={callBar}
      page={
        <AtPlace
          renderCollabEditor={renderCollabEditor}
          renderDocumentTitle={renderDocumentTitle}
        />
      }
    />
  )
}

/** The page for where the person is. */
export function AtPlace({
  renderCollabEditor,
  renderDocumentTitle,
}: {
  renderCollabEditor?: RenderCollabEditor
  renderDocumentTitle?: RenderDocumentTitle
}) {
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
      return place.uri ? (
        <Doc
          uri={place.uri}
          renderCollabEditor={renderCollabEditor}
          renderDocumentTitle={renderDocumentTitle}
        />
      ) : (
        <Missing />
      )
    case 'work':
      return place.uri ? (
        <WorkItem uri={place.uri} renderCollabEditor={renderCollabEditor} />
      ) : (
        <Missing />
      )
    case 'board':
      return place.uri ? <ProjectBoard projectUri={place.uri} /> : <Missing />
    case 'drive':
      return spaceId ? <Drive spaceId={spaceId} nodeId={place.node_id} /> : <Missing />
    case 'room':
      return place.uri ? <Room uri={place.uri} /> : <Missing />
  }
}

function Missing() {
  const tr = useTr()
  return <EmptyState message={tr('platform.ui.state.missing')} />
}

function CoworkerOnboarding() {
  const tr = useTr()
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
    <div className={pwClass('pw-onboarding-stage')} data-pw-page="coworker-onboarding">
      <section className={pwClass('pw-onboarding-card')}>
        <div className={pwClass('pw-onboarding-head')}>
          <Tag tone="accent">{tr('platform.ui.onboarding.badge')}</Tag>
          <h2 className={pwClass('pw-title pw-onboarding-title')}>
            {tr('platform.ui.onboarding.title')}
          </h2>
          <p className={pwClass('pw-muted')}>{tr('platform.ui.onboarding.subtitle')}</p>
        </div>
        <form className={pwClass('pw-stack')} onSubmit={submit}>
          <Field label={tr('platform.ui.onboarding.spaceName')}>
            {(a11y) => (
              <Input
                {...a11y}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={120}
                required
              />
            )}
          </Field>
          <label className={pwClass('pw-onboarding-toggle')}>
            <span className={pwClass('pw-onboarding-toggle-copy')}>
              <strong>{tr('platform.ui.onboarding.inviteToggleTitle')}</strong>
              <span className={pwClass('pw-muted pw-small')}>
                {tr('platform.ui.onboarding.inviteToggleHint')}
              </span>
            </span>
            <Checkbox
              checked={inviteCoworker}
              onChange={(event) => setInviteCoworker(event.target.checked)}
            />
          </label>
          {error && (
            <p className={pwClass('pw-error')} role="alert">
              {error}
            </p>
          )}
          <div className={pwClass('pw-onboarding-actions')}>
            <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
              {tr('platform.ui.onboarding.createPrimary')}
            </Button>
            <Button type="button" variant="outline" disabled={busy} onClick={openInvites}>
              {tr('platform.ui.onboarding.goInviteLink')}
            </Button>
          </div>
        </form>
      </section>
      <div className={pwClass('pw-onboarding-caps')} aria-hidden="true">
        <Tag>{tr('platform.ui.onboarding.capDocs')}</Tag>
        <Tag>{tr('platform.ui.onboarding.capWork')}</Tag>
        <Tag>{tr('platform.ui.onboarding.capDrive')}</Tag>
      </div>
    </div>
  )
}
