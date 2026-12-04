import * as React from 'react'
import {
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState, UiAttachment, UiMessage } from '../types.js'
import { markdownLabels } from './markdown.js'
import { CoworkerSettings } from './settings.js'
import { Button, IconButton, StatusDot, colors, radii } from './ui.js'
import { ChatHeader, type DrawerMode } from './chat/ChatHeader.js'
import { Composer } from './chat/Composer.js'
import { MessageList } from './chat/MessageList.js'
import { OnboardingCard } from './chat/OnboardingCard.js'
import { RightDrawer } from './chat/RightDrawer.js'
import { RoomSettingsPanel } from './chat/RoomSettingsPanel.js'
import { Sidebar } from './chat/Sidebar.js'
import { channelKey, formatTime, type Translate } from './chat/shared.js'

export interface WorkbenchProps {
  t: Translate
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}

export function CoworkerWorkbench(props: WorkbenchProps): React.ReactElement {
  const { t, useCoworker, actions } = props
  const state = useCoworker((snapshot) => snapshot)
  const activeCoworker =
    state.coworkers.find((coworker) => coworker.id === state.activeCoworkerId) ?? null
  const detail = state.activeCoworkerId ? (state.details[state.activeCoworkerId] ?? null) : null
  const channels = detail?.channels ?? []
  const activeChannel = channels.find((channel) => channel.id === state.activeChannelId) ?? null
  const room =
    activeChannel?.kind === 'room'
      ? (detail?.rooms.find((item) => `room:${item.id}` === activeChannel.id) ?? null)
      : null
  const messages = state.activeCoworkerId
    ? (state.messages[channelKey(state.activeCoworkerId, state.activeChannelId)] ?? [])
    : []
  const [draft, setDraft] = React.useState('')
  const [attachments, setAttachments] = React.useState<readonly UiAttachment[]>([])
  const [quote, setQuote] = React.useState<UiMessage | null>(null)
  const [drawerMode, setDrawerMode] = React.useState<DrawerMode | null>(null)
  const markdownChrome = React.useMemo<MarkdownLabels>(() => markdownLabels(t), [t])

  React.useEffect(() => {
    setDraft('')
    setAttachments([])
    setQuote(null)
    setDrawerMode(null)
  }, [state.activeCoworkerId, state.activeChannelId])

  // The panel is mounted only while its DSH main slot is active; the store uses
  // this to keep toast popups quiet for the channel already on screen.
  React.useEffect(() => {
    actions.setPanelVisible(true)
    return () => actions.setPanelVisible(false)
  }, [actions])

  const send = (): void => {
    const text = draft.trim()
    if (!text && attachments.length === 0) return
    const payload = {
      text: draft,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(quote ? { quote: quote.text } : {}),
    }
    setDraft('')
    setAttachments([])
    setQuote(null)
    void actions.sendMessage(payload)
  }

  const onboarding = state.ready && !state.userProfile.prompted && state.view !== 'settings'

  const settingsHeader = React.createElement(
    'header',
    {
      style: {
        borderBottom: `0.5px solid ${colors.border}`,
        padding: '10px 16px',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        minHeight: 52,
        boxSizing: 'border-box',
        background: colors.bg,
      },
    },
    React.createElement(
      Button,
      {
        small: true,
        icon: React.createElement(IconChevronLeftOutlineRegular, { size: 14 }),
        onClick: () => actions.setView('chat'),
      },
      t('settings.backToChat'),
    ),
    React.createElement(
      'strong',
      { style: { fontSize: 16, fontWeight: 500, flex: 1, minWidth: 0 } },
      t('settings.title'),
    ),
  )

  const chatBody = onboarding
    ? React.createElement(OnboardingCard, { t, actions })
    : React.createElement(
        React.Fragment,
        null,
        activeCoworker || activeChannel
          ? React.createElement(ChatHeader, {
              t,
              state,
              actions,
              coworker: activeCoworker,
              detail,
              channel: activeChannel,
              room,
              drawerMode,
              onToggleRoomSettings: () =>
                setDrawerMode((current) => (current === 'settings' ? null : 'settings')),
            })
          : null,
        React.createElement(MessageList, {
          t,
          messages,
          channel: activeChannel,
          room,
          detail,
          profileName: state.userProfile.name,
          labels: markdownChrome,
          error: state.error,
          emptyText: activeCoworker ? t('chat.empty') : t('nav.empty'),
          showSettingsCta: state.coworkers.length === 0,
          onRetry: () => void actions.loadBaseline(),
          onOpenSettings: () => actions.setView('settings'),
          onQuote: setQuote,
        }),
        React.createElement(Composer, {
          t,
          channel: activeChannel,
          room,
          detail,
          coworkerId: state.activeCoworkerId,
          profileName: state.userProfile.name,
          draft,
          setDraft,
          attachments,
          setAttachments,
          quote,
          setQuote,
          onSend: send,
        }),
      )

  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        height: '100%',
        minHeight: 0,
        color: colors.label,
        background: colors.bg,
        fontSize: 13,
      },
    },
    React.createElement(Sidebar, { t, state, actions }),
    React.createElement(
      'main',
      {
        style: {
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          background: colors.bg,
          fontFamily: 'var(--dsw-font-family)',
        },
      },
      state.view === 'settings'
        ? React.createElement(
            React.Fragment,
            null,
            settingsHeader,
            // The settings page is taller than the panel on every window size,
            // so this seat must scroll: the page root sizes itself to its
            // content, and a clipping seat would cut the lower cards off with
            // no scrollbar to reach them.
            React.createElement(
              'div',
              {
                className: 'cw-scroll',
                style: { flex: 1, minHeight: 0, overflow: 'auto' },
              },
              React.createElement(CoworkerSettings, { t, useCoworker, actions }),
            ),
          )
        : chatBody,
    ),
    state.view !== 'settings' && room && activeChannel
      ? React.createElement(
          RightDrawer,
          {
            t,
            mode: drawerMode,
            title: t('room.settings'),
            onClose: () => setDrawerMode(null),
          },
          React.createElement(RoomSettingsPanel, {
            t,
            state,
            actions,
            coworker: activeCoworker,
            channel: activeChannel,
            room,
            onClose: () => setDrawerMode(null),
          }),
        )
      : null,
  )
}

export function ToastStack(props: {
  t: Translate
  toasts: CoworkerUiState['toasts']
  actions: CoworkerStore
  openPanel?: () => void
}): React.ReactElement {
  const { t, toasts, actions, openPanel } = props
  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        maxWidth: 360,
      },
    },
    toasts.map((toast) =>
      React.createElement(
        'div',
        {
          key: toast.id,
          style: {
            background: colors.bgRaised,
            color: colors.label,
            border: `0.5px solid ${colors.borderStrong}`,
            borderRadius: radii.md,
            boxShadow: 'var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.12))',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            animation: 'cw-toast-in .18s ease-out',
          },
        },
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          React.createElement(StatusDot, { status: 'online' }),
          React.createElement('strong', null, toast.actorName || toast.coworkerName),
          React.createElement(
            'span',
            { style: { color: colors.labelSecondary, fontSize: 11 } },
            formatTime(toast.timestamp),
          ),
          React.createElement(
            IconButton,
            {
              title: t('toast.dismiss'),
              onClick: () => actions.dismissToast(toast.id),
            },
            React.createElement(IconCloseOutlineRegular, { size: 14 }),
          ),
        ),
        React.createElement(
          'div',
          {
            onClick: () => {
              openPanel?.()
              actions.navigateToast(toast)
            },
            style: { cursor: 'pointer', fontSize: 12, lineHeight: 1.45, opacity: 0.92 },
          },
          toast.text,
        ),
        React.createElement(
          Button,
          {
            small: true,
            onClick: () => {
              openPanel?.()
              actions.navigateToast(toast)
            },
          },
          t('toast.open'),
        ),
      ),
    ),
  )
}

export function CoworkerToastOverlay(props: {
  t: Translate
  useToasts: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
  openPanel?: () => void
}): React.ReactElement {
  const toasts = props.useToasts((state) => state.toasts)
  if (toasts.length === 0) return React.createElement(React.Fragment, null)
  return React.createElement(
    'div',
    {
      style: {
        position: 'fixed',
        right: 18,
        bottom: 18,
        zIndex: 60,
        pointerEvents: 'auto',
      },
    },
    React.createElement(ToastStack, {
      t: props.t,
      toasts,
      actions: props.actions,
      ...(props.openPanel ? { openPanel: props.openPanel } : {}),
    }),
  )
}
