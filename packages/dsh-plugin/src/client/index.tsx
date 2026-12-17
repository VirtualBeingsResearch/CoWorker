import { Button, ToastProvider } from '@coworker/ui/primitives'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { PortalProvider } from '@coworker/ui/portal'
import '@coworker/ui/theme/dsh-host.css'
import { voiceScope } from '@coworker/ui/voice'
import { governanceScope, workbenchScope } from '@coworker/ui/node-admin'
import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }
import { createImApi, errorCode, type ConnectionRpc, type ImApi } from './api.js'
import { Pairing, GovernanceSettings } from '@coworker/ui/node-admin'
import { roomEn, roomZh } from './rooms/locales.js'
import { ImPage as SharedImPage, type RoomDmScope, type WorkspaceComponents } from '@coworker/ui/im'
import { conversationLocale } from './conversationLocale.js'
import {
  DirectConversation,
  conversationLayoutScope,
  conversationListScope,
  hostScope,
  roomsScope,
} from '@coworker/ui/im'
import { VoiceCallBar, VoiceRoomRoster, type VoiceApi } from '@coworker/ui/voice'
import { VoiceSessions } from './voice/sessions.js'
import { ConnectedVoiceRoom } from './voiceNetwork.js'
import { WorkbenchPanel, createWorkbenchApi } from './workbench/index.js'
import { RelayPanel } from '@coworker/ui/node-admin'
import { PeerRoutes } from '@coworker/ui/node-admin'
import { IdentityBackupPanel } from '@coworker/ui/node-admin'
import { extensionLocale } from './extensionLocale.js'
import { createSurfaceLifecycle } from './lifecycle.js'
import { HostedRoomsPanel } from '@coworker/ui/node-admin'
import { hostedRoomsLocale } from './hostedRoomsLocale.js'
import { PlatformIcon, PlatformPanel, PLATFORM_PANEL } from './platformPanel.js'
import { RoomAttachments, uploadRoomAttachment } from './attachments.js'
import { roomOpener } from '@coworker/ui/im'

const NS = 'coworker.im'
const PANEL = 'coworker-im'
const BUNDLE = '@virtualbeings/dsh-plugin-coworker-im'
type SettingsDestination = 'pairing' | 'workbench'
function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

const voiceApiFor = (api: ImApi): VoiceApi => ({
  setVoicePresence: (roomId, hostNodeId, input, signal) =>
    api.invoke('setVoicePresence', { roomId, hostNodeId, input }, signal),
  sendVoiceSignal: (roomId, hostNodeId, input, signal) =>
    api.invoke('sendVoiceSignal', { roomId, hostNodeId, input }, signal),
  pollRoomVoice: (roomId, hostNodeId, cursor, signal) =>
    api.invoke('pollRoomVoice', { roomId, hostNodeId, cursor }, signal),
})

export type Translate = (key: string, args?: Record<string, string | number>) => string
type PageProps = { t: Translate }
type IconProps = { size: number; active: boolean }

interface ClientContext {
  connection: { rpc: ConnectionRpc }
  layout: {
    selectPanel(id: string | null): void
    panelInfo?: { getSnapshot(): { activePanelId: string | null } }
  }
  on?(event: string, listener: (...args: never[]) => unknown): () => void
  locale: {
    register(
      namespace: string,
      dictionaries: { en: Record<string, string>; zh: Record<string, string> },
    ): () => void
    bind(namespace: string): Translate
    getLocale(): { active: string }
  }
  slots: {
    inject(name: string, register: () => () => void): () => void
    register(
      options: { name: 'main'; key: string; locale: string },
      component: (props: PageProps) => React.JSX.Element,
    ): () => void
    register(
      options: { name: 'sidebar.panellist'; id: string; order: number; label: () => string },
      component: (props: IconProps) => React.JSX.Element,
    ): () => void
    register(
      options: { name: 'plugins.bundle.config'; key: string; locale: string },
      component: (props: PageProps & { view: 'page' | 'summary' }) => React.JSX.Element | null,
    ): () => void
  }
  effect(register: () => () => void, label: string): void
}

declare const __COWORKER_UI_CSS__: string

function CoworkerUi({ children, slot }: { children: ReactNode; slot: 'main' | 'settings' }) {
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const scopes =
    slot === 'main'
      ? `${hostScope} ${roomsScope} ${conversationLayoutScope} ${conversationListScope} ${voiceScope} ${workbenchScope} ${governanceScope}`
      : hostScope
  return (
    <div data-cw-theme="dsh" data-cw-slot={slot} className={`cw-ui-root ${scopes}`}>
      <style>{__COWORKER_UI_CSS__}</style>
      <PortalProvider container={portal}>
        <ToastProvider>{children}</ToastProvider>
      </PortalProvider>
      <div ref={setPortal} className="cw-portal-root" />
    </div>
  )
}

export const inject = ['slots', 'connection', 'locale', 'layout']

export function apply(ctx: ClientContext): void {
  const api = createImApi(ctx.connection.rpc)
  const workbenchApi = createWorkbenchApi(api.invoke)
  ctx.effect(
    () =>
      ctx.locale.register(NS, {
        en: {
          ...en.ui,
          ...extensionLocale(0),
          ...roomEn,
          ...conversationLocale(0),
          ...hostedRoomsLocale(0),
        },
        zh: {
          ...zh.ui,
          ...extensionLocale(1),
          ...roomZh,
          ...conversationLocale(1),
          ...hostedRoomsLocale(1),
        },
      }),
    'coworker-im: locale',
  )
  const t = ctx.locale.bind(NS)
  // The calls are the plugin's and not one panel's: a call goes on while the person reads a document in the
  // collaboration space, and ends when the plugin does, or the page is left.
  const voiceSessions = new VoiceSessions()
  ctx.effect(() => {
    const leave = (): void => voiceSessions.leave()
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, 'coworker-im: voice')
  const openConversations = (): void => ctx.layout.selectPanel(PANEL)
  // And back: the conversations are the collaboration space's own panel, with no row on the sidebar while they are open.
  const openSpace = (): void => ctx.layout.selectPanel(PLATFORM_PANEL)
  // A chat the collaboration space's page cannot show itself is shown in the conversation panel, by its address.
  const openRoom = roomOpener(openConversations)
  // The bundle detail and Coworker are separate main panels. Carry only the next destination.
  let nextSettings: SettingsDestination | undefined
  function Main({
    t: translate,
    sessions,
    openSpace,
  }: PageProps & { sessions: VoiceSessions; openSpace: () => void }) {
    const [initialPane] = useState(() => nextSettings)
    useEffect(() => {
      nextSettings = undefined
    }, [])
    return (
      <ImPage
        api={api}
        workbenchApi={workbenchApi}
        t={translate}
        locale={ctx.locale.getLocale().active}
        initialPane={initialPane}
        sessions={sessions}
        openSpace={openSpace}
      />
    )
  }
  function BundleSettings({ t: translate, view }: PageProps & { view: 'page' | 'summary' }) {
    const [navigationFailed, setNavigationFailed] = useState(false)
    if (view !== 'page') return null
    function open(destination: SettingsDestination) {
      nextSettings = destination
      try {
        ctx.layout.selectPanel(PANEL)
      } catch {
        nextSettings = undefined
        setNavigationFailed(true)
      }
    }
    return (
      <div className="cwim cwim-bundle-settings">
        <p className="cwim-muted">{translate('settings.description')}</p>
        <div className="cwim-button-group">
          <Button onClick={() => open('pairing')}>{translate('nav.pairing')}</Button>
          <Button onClick={() => open('workbench')}>{translate('nav.workbench')}</Button>
        </div>
        {navigationFailed && (
          <p className="cwim-error" role="alert">
            {translate('settings.navigationFailed')}
          </p>
        )}
      </div>
    )
  }
  // Explicit lifecycle ownership keeps uninstall clean even when DSH leaves
  // the client tab running or aborts its own slot reversion (see lifecycle.ts).
  createSurfaceLifecycle({
    panelId: PANEL,
    // The platform's panel is the plugin's too: whichever is open is closed with the plugin.
    panels: [PANEL, PLATFORM_PANEL],
    slots: ctx.slots,
    layout: ctx.layout,
    effect: ctx.effect,
    on: ctx.on,
    call: ctx.connection.rpc.call,
    surfaces: [
      // The collaboration space is the plugin's one entry on the sidebar —
      // called what the plugin is — in a main panel of its own: a Space, its
      // documents, its work, its chats and the inbox, in four columns beside
      // the sidebar. The conversation panel is one row away from its foot, for
      // all that a page of text cannot show.
      {
        name: 'main',
        register: () =>
          ctx.slots.register({ name: 'main', key: PLATFORM_PANEL, locale: NS }, () => (
            <CoworkerUi slot="main">
              <PlatformPanel
                api={api}
                locale={ctx.locale.getLocale().active}
                sessions={voiceSessions}
                openRoom={openRoom}
                openConversations={openConversations}
                t={t}
              />
            </CoworkerUi>
          )),
      },
      {
        name: 'sidebar.panellist',
        register: () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PLATFORM_PANEL,
              order: 40,
              label: () => t('title'),
            },
            PlatformIcon,
          ),
      },
      // The conversations have no entry of their own. They are a main panel
      // still, opened from the collaboration space: for the chats that are no
      // Space's, and for the node's own pages.
      {
        name: 'main',
        register: () =>
          ctx.slots.register({ name: 'main', key: PANEL, locale: NS }, (props) => (
            <CoworkerUi slot="main">
              <Main {...props} sessions={voiceSessions} openSpace={openSpace} />
            </CoworkerUi>
          )),
      },
    ],
    config: {
      name: 'plugins.bundle.config',
      register: () =>
        ctx.slots.register({ name: 'plugins.bundle.config', key: BUNDLE, locale: NS }, (props) =>
          props.view === 'page' ? (
            <CoworkerUi slot="settings">
              <BundleSettings {...props} />
            </CoworkerUi>
          ) : null,
        ),
    },
  })
}

function ImPage({
  api,
  workbenchApi,
  t,
  locale,
  initialPane,
  sessions,
  openSpace,
}: {
  api: ImApi
  workbenchApi: ReturnType<typeof createWorkbenchApi>
  t: Translate
  locale: string
  initialPane?: SettingsDestination | undefined
  sessions: VoiceSessions
  /** Opens the collaboration space, whose conversations these are. */
  openSpace: () => void
}) {
  const voiceApi = useMemo(() => voiceApiFor(api), [api])
  const components: WorkspaceComponents = {
    GovernanceSettings,
    HostedRoomsPanel,
    IdentityBackupPanel,
    Pairing,
    PeerRoutes,
    RelayPanel,
    renderVoiceCallBar: (props) => (
      <VoiceCallBar
        sessions={sessions}
        roomTitle={props.roomTitle}
        canSpeak={props.canSpeak}
        openRoom={props.openRoom}
        t={t}
      />
    ),
    renderVoiceRoster: (props) => (
      <VoiceRoomRoster
        sessions={sessions}
        roomId={props.roomId}
        hostNodeId={props.hostNodeId}
        t={t}
      />
    ),
    renderVoiceRoom: (props, onCallFailure) => (
      <ConnectedVoiceRoom
        {...props}
        api={voiceApi}
        connection={api}
        t={t}
        sessions={sessions}
        onCallFailure={onCallFailure}
      />
    ),
    renderRoomAttachments: (props) => <RoomAttachments {...props} t={t} />,
    renderWorkbench: () => <WorkbenchPanel api={workbenchApi} t={t} locale={locale} />,
    renderConversationSource: (props) => <ConversationSource api={api} {...props} />,
  }
  return (
    <SharedImPage
      api={api}
      workbenchApi={workbenchApi}
      t={t}
      locale={locale}
      initialPane={initialPane}
      sessions={sessions}
      openSpace={openSpace}
      errorOf={errorCode}
      storage={browserStorage()}
      newRoomId={() => crypto.randomUUID()}
      uploadRoomAttachment={uploadRoomAttachment}
      components={components}
    />
  )
}

function ConversationSource({
  api,
  nodeId,
  actor,
  privateScope,
  ...rest
}: {
  api: ImApi
  nodeId: string
  actor: string
  privateScope?: RoomDmScope
} & Omit<
  Parameters<typeof DirectConversation>[0],
  'nodeId' | 'actor' | 'privateScope' | 'load' | 'errorOf'
>) {
  const { hostNodeId, roomId } = privateScope ?? {}
  const load = useCallback(
    (signal: AbortSignal) => {
      const recipient = { peerNodeId: nodeId, actorId: actor }
      return roomId && hostNodeId
        ? api.roomDmMessages({ roomId, hostNodeId, ...recipient }, signal)
        : api.messages(recipient, signal)
    },
    [api, nodeId, actor, roomId, hostNodeId],
  )
  return (
    <DirectConversation
      {...rest}
      nodeId={nodeId}
      actor={actor}
      privateScope={privateScope}
      load={load}
      errorOf={errorCode}
    />
  )
}
