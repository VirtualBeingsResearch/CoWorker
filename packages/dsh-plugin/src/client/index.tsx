import { Button, ToastProvider } from '@coworker/ui/primitives'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { PortalProvider } from '@coworker/ui/portal'
import '@coworker/ui/theme/dsh-host.css'
import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }
import { createImApi, errorCode, type ConnectionRpc, type ImApi } from './api.js'
import {
  ConnectedPeersPanel,
  GovernanceSettings,
  HostedRoomsPanel,
  IdentityBackupPanel,
  OutboxPanel,
  Pairing,
  PeerRoutes,
  RelayPanel,
} from '@coworker/ui/node-admin'
import { roomEn, roomZh } from './rooms/locales.js'
import bundleCss from './bundleSettings.module.css'
import {
  DirectConversation,
  ImPage as SharedImPage,
  conversationLayoutScope,
  conversationListScope,
  hostScope,
  roomsScope,
  type RoomDmScope,
  type WorkspaceComponents,
} from '@coworker/ui/im'
import { conversationLocale } from './conversationLocale.js'
import { extensionLocale } from './extensionLocale.js'
import { createSurfaceLifecycle } from './lifecycle.js'
import { hostedRoomsLocale } from './hostedRoomsLocale.js'
import { peersLocale } from './peersLocale.js'
import {
  DmAttachments,
  RoomAttachments,
  uploadDmAttachment,
  uploadRoomAttachment,
} from './attachments.js'

const NS = 'coworker.im'
const PANEL = 'coworker-im'
const BUNDLE = '@virtualbeings/dsh-plugin-coworker-im'
type SettingsDestination = 'pairing'

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export type Translate = (key: string, args?: Record<string, string | number>) => string
type PageProps = { t: Translate }
type IconProps = { size: number; active: boolean }

function CoworkerImIcon({ size, active }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z" />
    </svg>
  )
}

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
      ? `${hostScope} ${roomsScope} ${conversationLayoutScope} ${conversationListScope}`
      : ''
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
  ctx.effect(
    () =>
      ctx.locale.register(NS, {
        en: {
          ...en.ui,
          ...peersLocale(0),
          ...extensionLocale(0),
          ...roomEn,
          ...conversationLocale(0),
          ...hostedRoomsLocale(0),
        },
        zh: {
          ...zh.ui,
          ...peersLocale(1),
          ...extensionLocale(1),
          ...roomZh,
          ...conversationLocale(1),
          ...hostedRoomsLocale(1),
        },
      }),
    'coworker-im: locale',
  )
  const t = ctx.locale.bind(NS)
  // The bundle detail and Coworker are separate main panels. Carry only the next destination.
  let nextSettings: SettingsDestination | undefined
  function Main({ t: translate }: PageProps) {
    const [initialPane] = useState(() => nextSettings)
    useEffect(() => {
      nextSettings = undefined
    }, [])
    return (
      <ImPage
        api={api}
        t={translate}
        locale={ctx.locale.getLocale().active}
        initialPane={initialPane}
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
      <div className={bundleCss.settings}>
        <p className={bundleCss.muted}>{translate('settings.description')}</p>
        <div className={bundleCss.buttons}>
          <Button onClick={() => open('pairing')}>{translate('nav.pairing')}</Button>
        </div>
        {navigationFailed && (
          <p className={bundleCss.error} role="alert">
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
    slots: ctx.slots,
    layout: ctx.layout,
    effect: ctx.effect,
    on: ctx.on,
    call: ctx.connection.rpc.call,
    surfaces: [
      {
        name: 'sidebar.panellist',
        register: () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL,
              order: 40,
              label: () => t('title'),
            },
            CoworkerImIcon,
          ),
      },
      {
        name: 'main',
        register: () =>
          ctx.slots.register({ name: 'main', key: PANEL, locale: NS }, (props) => (
            <CoworkerUi slot="main">
              <Main {...props} />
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
  t,
  locale,
  initialPane,
}: {
  api: ImApi
  t: Translate
  locale: string
  initialPane?: SettingsDestination | undefined
}) {
  const components: WorkspaceComponents = {
    ConnectedPeersPanel,
    GovernanceSettings,
    HostedRoomsPanel,
    IdentityBackupPanel,
    OutboxPanel,
    Pairing,
    PeerRoutes,
    RelayPanel,
    renderRoomAttachments: (props) => <RoomAttachments {...props} t={t} />,
    renderDmAttachments: (props) => <DmAttachments {...props} t={t} />,
    renderConversationSource: (props) => <ConversationSource api={api} {...props} />,
  }
  return (
    <SharedImPage
      api={api}
      t={t}
      locale={locale}
      initialPane={initialPane}
      errorOf={errorCode}
      storage={browserStorage()}
      newRoomId={() => crypto.randomUUID()}
      uploadRoomAttachment={uploadRoomAttachment}
      uploadDmAttachment={uploadDmAttachment}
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
