import * as React from 'react'
import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }
import { CoworkerSettings } from './components/settings.js'
import { CoworkerToastOverlay, CoworkerWorkbench } from './components/workbench.js'
import { StyleSheet, sharedCss } from './components/ui.js'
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
        fill: 'var(--dsw-alias-bg-layer-1, #15171c)',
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
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(StyleSheet, { css: sharedCss }),
    React.createElement(CoworkerWorkbench, {
      t: props.t,
      useCoworker: props.useCoworker,
      actions: props.actions,
    }),
  )
}

function SettingsSlot(props: {
  t: SlotHookProps['t']
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}): React.ReactElement {
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(StyleSheet, { css: sharedCss }),
    React.createElement(CoworkerSettings, {
      t: props.t,
      useCoworker: props.useCoworker,
      actions: props.actions,
    }),
  )
}

function OverlaySlot(props: {
  t: SlotHookProps['t']
  useToasts: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
  openPanel?: () => void
}): React.ReactElement {
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(StyleSheet, { css: sharedCss }),
    React.createElement(CoworkerToastOverlay, {
      t: props.t,
      useToasts: props.useToasts,
      actions: props.actions,
      ...(props.openPanel ? { openPanel: props.openPanel } : {}),
    }),
  )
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
      context.effect(() => () => store.dispose(), 'coworker: store')
      const openPanel = (): void => {
        try {
          context.layout?.selectPanel('coworker')
        } catch {
          // The main panel may not be registered while another bundle reloads.
        }
      }
      context.effect(
        () =>
          context.slots.inject('sidebar.panellist', () =>
            context.slots.register(
              {
                name: 'sidebar.panellist',
                id: 'coworker',
                order: 40,
                label: () => translate(context.locale.getLocale().active, 'panel.title'),
                locale: 'coworker',
                inject: () => ({ hooks: { badge: store } }),
              },
              SidebarPanelIcon as never,
            ),
          ),
        'coworker: sidebar panel',
      )
      context.effect(
        () =>
          context.slots.inject('main', () =>
            context.slots.register(
              {
                name: 'main',
                key: 'coworker',
                locale: 'coworker',
                inject: () => ({ hooks: { coworker: store }, actions: store }),
              },
              PanelSlot as never,
            ),
          ),
        'coworker: main panel',
      )
      context.effect(
        () =>
          context.slots.inject('settings.section', () =>
            context.slots.register(
              {
                name: 'settings.section',
                id: 'coworker',
                order: 60,
                label: () => translate(context.locale.getLocale().active, 'settings.title'),
                locale: 'coworker',
                inject: () => ({ hooks: { coworker: store }, actions: store }),
              },
              SettingsSlot as never,
            ),
          ),
        'coworker: settings section',
      )
      context.effect(
        () =>
          context.slots.inject('shell.overlay', () =>
            context.slots.register(
              {
                name: 'shell.overlay',
                id: 'coworker-toast',
                order: 500,
                locale: 'coworker',
                inject: () => ({ hooks: { toasts: store }, actions: store, openPanel }),
              },
              OverlaySlot as never,
            ),
          ),
        'coworker: toast overlay',
      )

      let source: EventSource | null = null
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
              void store.loadBaseline()
              return
            }
            store.applyEvent(type, data)
          })
        }
        source.addEventListener('error', () => {
          // EventSource reconnects automatically; the baseline is reloaded on ready.
        })
      }
      context.effect(() => {
        void store.loadBaseline()
        connect()
        return () => {
          source?.close()
          source = null
        }
      }, 'coworker: events')
      context.effect(
        () =>
          context.on('connection/reset', (() => {
            void store.loadBaseline()
            connect()
          }) as never),
        'coworker: connection reset',
      )
      context.effect(
        () =>
          context.on('dispose', (() => {
            source?.close()
            source = null
          }) as never),
        'coworker: dispose',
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
