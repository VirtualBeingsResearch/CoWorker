import * as React from 'react'
import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }
import { CoworkerSettings } from './components/settings.js'
import { CoworkerToastOverlay, CoworkerWorkbench } from './components/workbench.js'
import { sharedCss } from './components/ui.js'
import { translate } from './i18n.js'
import { CoworkerStore } from './store.js'
import type { ClientContext, CoworkerUiState } from './types.js'

const PLUGIN_ID = '@virtualbeings/dsh-plugin-coworker'
const EVENT_PATH = '/coworker/events'
const EVENT_TYPES = [
  'coworker.ready',
  'coworker.message',
  'coworker.notify',
  'coworker.room.message',
  'coworker.room.read_cursor',
  'coworker.room.deleted',
  'coworker.room.updated',
  'coworker.room.archived',
  'coworker.room.message.edited',
  'coworker.room.message.recalled',
  'coworker.room.message.reaction',
  'coworker.room.announcement.updated',
  'coworker.room.board.updated',
  'coworker.room.member.changed',
  'coworker.room.read_receipts',
  'coworker.room.typing',
  'coworker.room.migrated',
  'coworker.migration.request',
  'coworker.migration.progress',
  'coworker.peer.invite',
  'coworker.peers.updated',
  'coworker.attention.updated',
  'coworker.status',
  'coworker.unread',
] as const

interface SlotHookProps {
  t: (key: string, vars?: Record<string, string | number>) => string
}

function SidebarPanelIcon(props: {
  size?: number
  active?: boolean
  useBadge: <T>(selector: (state: CoworkerUiState) => T) => T
}): React.ReactElement {
  const unread = props.useBadge((state) => state.totalUnread)
  const online = props.useBadge((state) => state.onlineCount)
  const size = props.size ?? 18
  return React.createElement(
    'span',
    {
      style: {
        position: 'relative',
        width: size,
        height: size,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      },
    },
    React.createElement(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 64 64',
        fill: 'none',
        'aria-hidden': true,
      },
      React.createElement('rect', {
        x: 6,
        y: 8,
        width: 40,
        height: 30,
        rx: 9,
        fill: props.active ? 'currentColor' : 'none',
        stroke: 'currentColor',
        strokeWidth: 4,
        opacity: props.active ? 0.95 : 1,
      }),
      React.createElement('path', {
        d: 'M23 44 30 52 39 44',
        stroke: 'currentColor',
        strokeWidth: 4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      React.createElement('rect', {
        x: 30,
        y: 24,
        width: 28,
        height: 22,
        rx: 7,
        fill: 'var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1, #f7f8fa))',
        stroke: 'currentColor',
        strokeWidth: 4,
      }),
    ),
    online > 0
      ? React.createElement('span', {
          title: `${online} online`,
          style: {
            position: 'absolute',
            right: -1,
            bottom: -1,
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: 'var(--dsw-alias-state-success-primary, #45c48a)',
            border: '1px solid rgba(0,0,0,.4)',
          },
        })
      : null,
    unread > 0
      ? React.createElement(
          'span',
          {
            title: `${unread} unread`,
            style: {
              position: 'absolute',
              top: -5,
              right: -7,
              minWidth: 15,
              height: 15,
              padding: '0 3px',
              borderRadius: 999,
              background: 'var(--dsw-alias-state-error-primary, #ef6b73)',
              color: '#fff',
              fontSize: 9,
              lineHeight: '15px',
              fontWeight: 700,
              textAlign: 'center',
              boxSizing: 'border-box',
            },
          },
          unread > 99 ? '99+' : String(unread),
        )
      : null,
  )
}

function PanelSlot(props: {
  t: SlotHookProps['t']
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}): React.ReactElement {
  return React.createElement(CoworkerWorkbench, {
    t: props.t,
    useCoworker: props.useCoworker,
    actions: props.actions,
  })
}

function SettingsSlot(props: {
  t: SlotHookProps['t']
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}): React.ReactElement {
  return React.createElement(CoworkerSettings, {
    t: props.t,
    useCoworker: props.useCoworker,
    actions: props.actions,
  })
}

function OverlaySlot(props: {
  t: SlotHookProps['t']
  useToasts: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
  openPanel?: () => void
}): React.ReactElement {
  return React.createElement(CoworkerToastOverlay, {
    t: props.t,
    useToasts: props.useToasts,
    actions: props.actions,
    ...(props.openPanel ? { openPanel: props.openPanel } : {}),
  })
}

function buildPlugin(ctx: ClientContext): {
  name: string
  inject: string[]
  apply(context: ClientContext): void
} {
  const store = new CoworkerStore(ctx, {
    notify: (toast) => {
      const notifications = (store.getSnapshot().config?.['notifications'] ?? {}) as Record<
        string,
        unknown
      >
      if (notifications['browser'] !== true) return
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
      try {
        const notification = new Notification(`${toast.actorName ?? toast.coworkerName}`, {
          body: toast.text,
          tag: `coworker-${toast.id}`,
        })
        notification.onclick = () => {
          ctx.layout?.selectPanel('coworker')
          store.navigateToast(toast)
        }
      } catch {
        // Desktop shells may reject notifications; toasts still render.
      }
    },
  })
  return {
    name: PLUGIN_ID,
    inject: ['slots', 'connection', 'locale', 'layout'],
    apply(context: ClientContext): void {
      context.effect(
        () =>
          context.locale.register('coworker', {
            en: en.ui as Record<string, string>,
            zh: zh.ui as Record<string, string>,
          }),
        'coworker: locale',
      )
      context.effect(() => {
        if (typeof document === 'undefined') return
        const style = document.createElement('style')
        style.setAttribute('data-plugin', PLUGIN_ID)
        style.setAttribute('data-plugin-css', `${PLUGIN_ID}/styles.css`)
        style.textContent = sharedCss
        document.head.appendChild(style)
        return () => {
          style.remove()
          // Match DSH's `removeOwnedStyles`: a stale tab may carry an older
          // tag owned by this plugin, so remove every owned copy on dispose.
          for (const node of document.querySelectorAll('style[data-plugin]')) {
            if (node.getAttribute('data-plugin') === PLUGIN_ID) node.remove()
          }
        }
      }, 'coworker: styles')

      const openPanel = (): void => {
        try {
          context.layout?.selectPanel('coworker')
        } catch {
          // The main panel may not be registered while another bundle reloads.
        }
      }
      const slotDisposers = new Set<() => void>()
      const chatSlotDisposers = new Set<() => void>()
      let chatSlotsMounted = false
      let disposed = false
      let source: EventSource | null = null

      const registerSlot = (
        key: string,
        options: Record<string, unknown>,
        component: (props: never) => unknown,
        chatSlot: boolean,
      ): void => {
        const dispose = context.slots.inject(key, () =>
          context.slots.register(options, component as never),
        )
        slotDisposers.add(dispose)
        if (chatSlot) chatSlotDisposers.add(dispose)
      }

      const resetCoworkerPanel = (): void => {
        try {
          if (context.layout?.panelInfo?.getSnapshot().activePanelId === 'coworker') {
            context.layout?.selectPanel(null)
          }
        } catch {
          // The layout may be reloading; never let cleanup fail the plugin.
        }
      }

      /**
       * Register the visible Coworker surfaces directly, matching shipped DSH
       * plugins. `slots.inject` already owns a Cordis effect, so a second
       * `context.effect` wrapper would make disposal ordering ambiguous.
       */
      const mountChatSlots = (): void => {
        if (chatSlotsMounted || disposed) return
        chatSlotsMounted = true
        registerSlot(
          'sidebar.panellist',
          {
            name: 'sidebar.panellist',
            id: 'coworker',
            order: 40,
            label: () => translate(context.locale.getLocale().active, 'panel.title'),
            locale: 'coworker',
            inject: () => ({ hooks: { badge: store } }),
          },
          SidebarPanelIcon as never,
          true,
        )
        registerSlot(
          'main',
          {
            name: 'main',
            key: 'coworker',
            locale: 'coworker',
            inject: () => ({ hooks: { coworker: store }, actions: store }),
          },
          PanelSlot as never,
          true,
        )
        registerSlot(
          'shell.overlay',
          {
            name: 'shell.overlay',
            id: 'coworker-toast',
            order: 500,
            locale: 'coworker',
            inject: () => ({ hooks: { toasts: store }, actions: store, openPanel }),
          },
          OverlaySlot as never,
          true,
        )
      }

      const unmountChatSlots = (): void => {
        if (!chatSlotsMounted) return
        chatSlotsMounted = false
        for (const dispose of [...chatSlotDisposers]) {
          chatSlotDisposers.delete(dispose)
          slotDisposers.delete(dispose)
          try {
            dispose()
          } catch {
            // A slot owner that already unloaded is harmless.
          }
        }
        resetCoworkerPanel()
      }

      const loadAndGuard = async (): Promise<void> => {
        const ok = await store.loadBaseline()
        if (!ok && store.hostUnavailable) {
          // A stale tab outlived a Host disable/uninstall: no route means the
          // sidebar button and main pane must disappear rather than ghost.
          unmountChatSlots()
        }
      }

      const disposeAll = (): void => {
        if (disposed) return
        disposed = true
        for (const dispose of [...slotDisposers]) {
          slotDisposers.delete(dispose)
          try {
            dispose()
          } catch {
            // Idempotent slot disposers may already have run.
          }
        }
        chatSlotDisposers.clear()
        chatSlotsMounted = false
        source?.close()
        source = null
        store.dispose()
        resetCoworkerPanel()
      }

      context.effect(() => () => disposeAll(), 'coworker: dispose')

      // The settings section survives a missing Host route so a stale tab can
      // still re-enable or repair the plugin; the visible chat surfaces are
      // remounted on `connection/reset` when the Host comes back.
      registerSlot(
        'settings.section',
        {
          name: 'settings.section',
          id: 'coworker',
          order: 60,
          label: () => translate(context.locale.getLocale().active, 'settings.title'),
          locale: 'coworker',
          inject: () => ({ hooks: { coworker: store }, actions: store }),
        },
        SettingsSlot as never,
        false,
      )

      const connect = (): void => {
        source?.close()
        try {
          source = new EventSource(EVENT_PATH)
        } catch {
          return
        }
        for (const type of EVENT_TYPES) {
          source.addEventListener(type, (event) => {
            const message = event as MessageEvent<string>
            let data: unknown
            try {
              data = JSON.parse(message.data)
            } catch {
              return
            }
            if (type === 'coworker.ready') {
              void loadAndGuard()
              return
            }
            store.applyEvent(type, data)
          })
        }
        source.addEventListener('error', () => {
          // EventSource reconnects automatically; the baseline is reloaded on ready.
        })
      }

      mountChatSlots()
      void loadAndGuard()
      connect()
      context.effect(
        () =>
          context.on('connection/reset', (() => {
            mountChatSlots()
            void loadAndGuard()
            connect()
          }) as never),
        'coworker: connection reset',
      )
    },
  }
}

const plugin = {
  name: PLUGIN_ID,
  inject: ['slots', 'connection', 'locale', 'layout'],
  apply(context: ClientContext): void {
    buildPlugin(context).apply(context)
  },
}

export default plugin
export { buildPlugin }
