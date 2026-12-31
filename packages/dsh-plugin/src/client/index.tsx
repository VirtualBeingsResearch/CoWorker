import { Button, Tag, ToastProvider } from '@coworker/ui/primitives'
import { ConfirmProvider, NoticeBanner, SectionCard } from '@coworker/ui/patterns'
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
  LocalNetworkDrawer,
  LocalReachabilityBadge,
  OutboxPanel,
  Pairing,
  PeerRoutes,
  RelayPanel,
  type GovernanceSectionKey,
  type HumanImIdentity,
  type HumanImPeer,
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
type SettingsDestination = { pane: 'pairing'; section?: GovernanceSectionKey }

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

function CoworkerUi({
  children,
  slot,
  t,
}: {
  children: ReactNode
  slot: 'main' | 'settings'
  t: Translate
}) {
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const scopes =
    slot === 'main'
      ? `${hostScope} ${roomsScope} ${conversationLayoutScope} ${conversationListScope}`
      : ''
  return (
    <div data-cw-theme="dsh" data-cw-slot={slot} className={`cw-ui-root ${scopes}`}>
      <style>{__COWORKER_UI_CSS__}</style>
      <PortalProvider container={portal}>
        <ToastProvider>
          <ConfirmProvider
            defaults={{
              cancelLabel: t('confirm.cancel'),
              confirmLabel: t('confirm.confirm'),
              formatError: (error) => t(`error.${errorCode(error)}`),
            }}
          >
            {children}
          </ConfirmProvider>
        </ToastProvider>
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
  const destinationListeners = new Set<(destination: SettingsDestination) => void>()
  function Main({ t: translate }: PageProps) {
    const [destination, setDestination] = useState(() => nextSettings)
    const [destinationVersion, setDestinationVersion] = useState(0)
    useEffect(() => {
      nextSettings = undefined
      const onDestination = (next: SettingsDestination) => {
        nextSettings = undefined
        setDestination(next)
        setDestinationVersion((version) => version + 1)
      }
      destinationListeners.add(onDestination)
      return () => {
        destinationListeners.delete(onDestination)
      }
    }, [])
    return (
      <ImPage
        api={api}
        t={translate}
        locale={ctx.locale.getLocale().active}
        initialPane={destination?.pane}
        initialSection={destination?.section}
        navigationRequest={destinationVersion}
      />
    )
  }
  function BundleSettings({ t: translate, view }: PageProps & { view: 'page' | 'summary' }) {
    const [navigationFailed, setNavigationFailed] = useState(false)
    const [summary, setSummary] = useState<{ local: HumanImIdentity; peers: HumanImPeer[] }>()
    useEffect(() => {
      if (view !== 'page') return
      const controller = new AbortController()
      void api
        .snapshot(controller.signal)
        .then((data) => {
          if (!controller.signal.aborted) setSummary(data)
        })
        .catch(() => undefined)
      return () => controller.abort()
    }, [view])
    if (view !== 'page') return null
    function open(section: GovernanceSectionKey) {
      const destination: SettingsDestination = { pane: 'pairing', section }
      nextSettings = destination
      setNavigationFailed(false)
      try {
        for (const listener of destinationListeners) listener(destination)
        ctx.layout.selectPanel(PANEL)
      } catch {
        nextSettings = undefined
        setNavigationFailed(true)
      }
    }
    const peerCount = summary?.peers.length ?? 0
    const scope = summary?.local.scope
    return (
      <div className={bundleCss.settings}>
        <SectionCard
          className={bundleCss.card}
          title={translate('governance.title')}
          description={translate('settings.description')}
          badge={
            summary
              ? {
                  label: translate(
                    peerCount > 0 ? 'settings.statusOnline' : 'settings.statusEmpty',
                    { count: peerCount },
                  ),
                  tone: 'success',
                }
              : undefined
          }
          badgeShape="pill"
        >
          {summary && (
            <div className={bundleCss.meta}>
              <code className={bundleCss.nodeId}>
                <bdi>{summary.local.nodeId}</bdi>
              </code>
              {scope && (
                <Tag shape="pill" dot tone={scope === 'direct_https' ? 'accent' : 'neutral'}>
                  {translate(
                    scope === 'direct_https'
                      ? 'peers.network.scopeDirect'
                      : scope === 'outbound_only'
                        ? 'peers.network.scopeOutbound'
                        : 'peers.network.scopeLoopback',
                  )}
                </Tag>
              )}
            </div>
          )}
          <div className={bundleCss.buttons}>
            <Button variant="primary" size="sm" onClick={() => open('identity')}>
              {translate('governance.identity')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => open('hosted')}>
              {translate('governance.hosted')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => open('relay')}>
              {translate('governance.relay')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => open('security')}>
              {translate('governance.security')}
            </Button>
          </div>
          {navigationFailed && (
            <NoticeBanner tone="danger" role="alert">
              {translate('settings.navigationFailed')}
            </NoticeBanner>
          )}
        </SectionCard>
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
            <CoworkerUi slot="main" t={props.t}>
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
            <CoworkerUi slot="settings" t={props.t}>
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
  initialSection,
  navigationRequest,
}: {
  api: ImApi
  t: Translate
  locale: string
  initialPane?: 'pairing' | undefined
  initialSection?: GovernanceSectionKey | undefined
  navigationRequest?: number
}) {
  const components: WorkspaceComponents = {
    ConnectedPeersPanel,
    GovernanceSettings,
    HostedRoomsPanel,
    IdentityBackupPanel,
    LocalNetworkDrawer,
    LocalReachabilityBadge,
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
      initialSection={initialSection}
      navigationRequest={navigationRequest}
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
