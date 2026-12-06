import * as React from 'react'
import {
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState, RoomOperationsView, UiAttachment, UiMessage } from '../types.js'
import { markdownLabels } from './markdown.js'
import { CoworkerSettings } from './settings.js'
import { Button, IconButton, StatusDot, colors, radii } from './ui.js'
import { AnnouncementBar } from './chat/AnnouncementBar.js'
import { BoardPanel } from './chat/BoardPanel.js'
import { ChatHeader, type DrawerMode } from './chat/ChatHeader.js'
import { Composer } from './chat/Composer.js'
import { FederationBanner } from './chat/FederationBanner.js'
import { GettingStartedChecklist, GuideView } from './chat/GuideView.js'
import { computeChecklistStatus } from './chat/guide.js'
import { InviteMembersPanel } from './chat/InviteMembersPanel.js'
import { MediaPreviewPanel } from './chat/MediaPreviewPanel.js'
import { MessageList } from './chat/MessageList.js'
import { OnboardingCard } from './chat/OnboardingCard.js'
import { RightDrawer } from './chat/RightDrawer.js'
import { RoomSettingsPanel } from './chat/RoomSettingsPanel.js'
import { SearchPanel } from './chat/SearchPanel.js'
import { Sidebar } from './chat/Sidebar.js'
import { ThreadPanel } from './chat/ThreadPanel.js'
import { TombstoneBanner } from './chat/TombstoneBanner.js'
import { channelKey, formatTime, memberRole, type Translate } from './chat/shared.js'

export interface WorkbenchProps {
  t: Translate
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}

interface PreviewState {
  message: UiMessage
  attachment: Record<string, unknown>
  url: string
}

function readFileAsAttachment(file: File): Promise<UiAttachment> {
  return new Promise<UiAttachment>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('failed to read file'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve({
        filename: file.name || 'attachment',
        media_type: file.type || 'application/octet-stream',
        data: comma >= 0 ? result.slice(comma + 1) : result,
      })
    }
    reader.readAsDataURL(file)
  })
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
  const [replyTo, setReplyTo] = React.useState<UiMessage | null>(null)
  const [editingMessage, setEditingMessage] = React.useState<UiMessage | null>(null)
  const [drawerMode, setDrawerMode] = React.useState<DrawerMode | null>(null)
  const [threadRoot, setThreadRoot] = React.useState<UiMessage | null>(null)
  const [preview, setPreview] = React.useState<PreviewState | null>(null)
  const [focusMessageId, setFocusMessageId] = React.useState<string | null>(null)
  const [uploading, setUploading] = React.useState(false)
  const [createRoomSignal, setCreateRoomSignal] = React.useState(0)
  const [, forceTyping] = React.useReducer((value: number) => value + 1, 0)
  const pendingDrawer = React.useRef<{
    coworkerId: string
    channelId: string
    mode: DrawerMode
  } | null>(null)
  const markdownChrome = React.useMemo<MarkdownLabels>(() => markdownLabels(t), [t])

  const roomKey = room && state.activeCoworkerId ? `${state.activeCoworkerId}::room:${room.id}` : ''
  const operations: RoomOperationsView | null = roomKey
    ? (state.roomOperations[roomKey] ?? null)
    : null
  const readReceipts = roomKey ? (state.roomReadReceipts[roomKey] ?? null) : null
  const federation = roomKey ? (state.roomFederation[roomKey] ?? null) : null
  const typingEntries = roomKey
    ? (state.roomTyping[roomKey] ?? []).filter((entry) => entry.expiresAt > Date.now())
    : []
  const userRole = room
    ? (() => {
        const member = room.members.find((candidate) => candidate['kind'] === 'user')
        return member ? memberRole(member) : 'owner'
      })()
    : 'member'
  const isAdmin = userRole === 'owner' || userRole === 'admin'

  const forwardTargets = React.useMemo(() => {
    const targets: Array<{ coworkerId: string; roomId: string; label: string }> = []
    for (const [coworkerId, coworkerDetail] of Object.entries(state.details)) {
      const coworkerName =
        state.coworkers.find((item) => item.id === coworkerId)?.displayName ?? coworkerId
      for (const target of coworkerDetail.rooms) {
        if (!target.archivedReason) {
          targets.push({
            coworkerId,
            roomId: target.id,
            label: state.coworkers.length > 1 ? `${target.name} · ${coworkerName}` : target.name,
          })
        }
      }
    }
    return targets
  }, [state.details, state.coworkers])

  React.useEffect(() => {
    setDraft('')
    setAttachments([])
    setReplyTo(null)
    setEditingMessage(null)
    setDrawerMode(null)
    setThreadRoot(null)
    setPreview(null)
    setFocusMessageId(null)
    // A sidebar gesture selects the conversation and asks for its drawer in
    // one click; re-open it here because this reset runs after that selection.
    const pending = pendingDrawer.current
    if (
      pending &&
      pending.coworkerId === state.activeCoworkerId &&
      pending.channelId === state.activeChannelId
    ) {
      pendingDrawer.current = null
      setDrawerMode(pending.mode)
    }
  }, [state.activeCoworkerId, state.activeChannelId])

  const openRoomDrawer = React.useCallback(
    (coworkerId: string, channelId: string, mode: 'settings' | 'invite'): void => {
      if (state.activeCoworkerId === coworkerId && state.activeChannelId === channelId) {
        setDrawerMode(mode)
        return
      }
      pendingDrawer.current = { coworkerId, channelId, mode }
      actions.selectConversation(coworkerId, channelId)
    },
    [actions, state.activeCoworkerId, state.activeChannelId],
  )

  // The panel is mounted only while its DSH main slot is active; the store uses
  // this to keep toast popups quiet for the channel already on screen.
  React.useEffect(() => {
    actions.setPanelVisible(true)
    return () => actions.setPanelVisible(false)
  }, [actions])

  React.useEffect(() => {
    void actions.loadStickers()
    void actions.refreshCacheStats()
  }, [actions])

  React.useEffect(() => {
    if (typingEntries.length === 0) return
    const timer = setInterval(() => forceTyping(), 1_000)
    return () => clearInterval(timer)
  }, [typingEntries.length])

  const send = (mentions?: readonly string[]): void => {
    if (editingMessage) {
      const text = draft.trim()
      if (!text) return
      void actions
        .editRoomMessage(editingMessage, text)
        .then(() => {
          setEditingMessage(null)
          setDraft('')
        })
        .catch(() => undefined)
      return
    }
    const text = draft.trim()
    if (!text && attachments.length === 0) return
    const payload = {
      text: draft,
      ...(mentions && mentions.length > 0 ? { mentions } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(replyTo ? { quote: replyTo.text, replyToId: replyTo.id } : {}),
    }
    setDraft('')
    setAttachments([])
    setReplyTo(null)
    void actions.sendMessage(payload)
  }

  const pickFiles = async (files: File[]): Promise<void> => {
    if (files.length === 0) return
    const supported =
      Boolean(room) && (operations?.protocol_version ?? 0) > 0 && !room?.archivedReason
    if (!supported) {
      const inline = await Promise.all(files.map(readFileAsAttachment))
      setAttachments([...attachments, ...inline].slice(0, 5))
      return
    }
    setUploading(true)
    try {
      const uploaded: UiAttachment[] = []
      for (const file of files) {
        // `null` means the teammate has no attachment routes, so the file goes
        // inline. A real failure surfaces through the store error banner and
        // keeps the composer unchanged.
        const attachment = await actions.uploadRoomAttachment(file)
        uploaded.push(attachment ?? (await readFileAsAttachment(file)))
      }
      setAttachments([...attachments, ...uploaded].slice(0, 5))
    } catch {
      // Already reported by the store.
    } finally {
      setUploading(false)
    }
  }

  const pinToBoard = (message: UiMessage): void => {
    if (!room) return
    setDrawerMode('board')
    void actions
      .saveBoardItem(room.id, {
        title: `${t('room.board.pinned')}: ${message.text.slice(0, 60) || message.id}`,
        content: message.text,
        status: null,
        pinnedMessageId: message.id,
      })
      .catch(() => undefined)
  }

  const download = (message: UiMessage, attachment: Record<string, unknown>): void => {
    const directUrl = typeof attachment['url'] === 'string' ? attachment['url'] : ''
    const inlineData = typeof attachment['data'] === 'string' ? attachment['data'] : ''
    if (inlineData) {
      const mediaType =
        (typeof attachment['media_type'] === 'string' && attachment['media_type']) ||
        'application/octet-stream'
      const anchor = document.createElement('a')
      anchor.href = `data:${mediaType};base64,${inlineData}`
      anchor.download =
        (typeof attachment['filename'] === 'string' && attachment['filename']) || 'attachment'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      return
    }
    if (directUrl) {
      window.open(directUrl, '_blank', 'noopener,noreferrer')
      return
    }
    void actions
      .downloadAttachment(message, attachment)
      .then((result) => {
        if (result?.url) window.open(result.url, '_blank', 'noopener,noreferrer')
      })
      .catch(() => undefined)
  }

  const openCreateRoom = React.useCallback((): void => {
    actions.setView('chat')
    setCreateRoomSignal((count) => count + 1)
  }, [actions])

  const onboarding =
    state.ready &&
    !state.userProfile.prompted &&
    state.view !== 'settings' &&
    state.view !== 'guide'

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

  const guideHeader = React.createElement(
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
      t('guide.title'),
    ),
  )

  const checklistDismissed = state.userProfile.checklistDismissed === true
  const checklistIncompleteCore = computeChecklistStatus(state).some(
    (item) => !item.optional && !item.done,
  )

  const emptyQuickActions: React.ReactNode = (() => {
    if (!state.ready) return null
    if (state.coworkers.length === 0) {
      return React.createElement(
        'div',
        { className: 'cw-empty-quick-card' },
        React.createElement(
          'div',
          { style: { fontSize: 13, fontWeight: 600, color: colors.label } },
          t('guide.empty.noCoworkerTitle'),
        ),
        React.createElement(
          'div',
          { style: { fontSize: 12, lineHeight: '18px', color: colors.labelSecondary } },
          t('guide.empty.noCoworkerDesc'),
        ),
        React.createElement(
          'div',
          { className: 'cw-empty-quick-actions' },
          React.createElement(
            Button,
            { small: true, variant: 'outline', onClick: () => actions.setView('guide') },
            t('guide.empty.openGuide'),
          ),
        ),
        !checklistDismissed
          ? React.createElement(GettingStartedChecklist, {
              t,
              state,
              actions,
              compact: true,
              onOpenSettings: () => actions.setView('settings'),
              onCreateRoom: openCreateRoom,
            })
          : null,
      )
    }
    if (room && !room.archivedReason && !room.migrated_to) {
      const kindKey =
        room.kind === 'channel'
          ? 'guide.empty.roomDesc.channel'
          : room.kind === 'space'
            ? 'guide.empty.roomDesc.space'
            : 'guide.empty.roomDesc.group'
      return React.createElement(
        'div',
        { className: 'cw-empty-quick-card' },
        React.createElement(
          'div',
          { style: { fontSize: 13, fontWeight: 600, color: colors.label } },
          t('guide.empty.roomTitle'),
        ),
        React.createElement(
          'div',
          { style: { fontSize: 12, lineHeight: '18px', color: colors.labelSecondary } },
          t(kindKey),
        ),
        React.createElement(
          'div',
          { className: 'cw-empty-quick-actions' },
          React.createElement(
            Button,
            { small: true, primary: true, onClick: () => setDrawerMode('invite') },
            t('room.invite.open'),
          ),
          React.createElement(
            Button,
            { small: true, variant: 'outline', onClick: () => setDrawerMode('settings') },
            t('room.settings'),
          ),
          React.createElement(
            Button,
            { small: true, variant: 'ghost', onClick: () => actions.setView('guide') },
            t('guide.empty.openGuide'),
          ),
        ),
      )
    }
    if (activeCoworker && !room) {
      return React.createElement(
        'div',
        { className: 'cw-empty-quick-card' },
        React.createElement(
          'div',
          { style: { fontSize: 13, fontWeight: 600, color: colors.label } },
          t('guide.empty.dmTitle'),
        ),
        React.createElement(
          'div',
          { style: { fontSize: 12, lineHeight: '18px', color: colors.labelSecondary } },
          t('guide.empty.dmDesc'),
        ),
        React.createElement(
          'div',
          { className: 'cw-empty-quick-actions' },
          React.createElement(
            Button,
            {
              small: true,
              primary: true,
              onClick: () => setDraft(t('guide.empty.dmSamplePrompt')),
            },
            t('guide.empty.tryGreeting'),
          ),
          React.createElement(
            Button,
            { small: true, variant: 'outline', onClick: openCreateRoom },
            t('guide.checklist.action.createRoom'),
          ),
          React.createElement(
            Button,
            { small: true, variant: 'ghost', onClick: () => actions.setView('guide') },
            t('guide.empty.openGuide'),
          ),
        ),
        !checklistDismissed && checklistIncompleteCore
          ? React.createElement(GettingStartedChecklist, {
              t,
              state,
              actions,
              compact: true,
              onOpenSettings: () => actions.setView('settings'),
              onCreateRoom: openCreateRoom,
            })
          : null,
      )
    }
    return null
  })()

  const chatBody = onboarding
    ? React.createElement(OnboardingCard, {
        t,
        state,
        actions,
        onOpenSettings: () => actions.setView('settings'),
        onCreateRoom: openCreateRoom,
      })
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
              operations,
              onOpenDrawer: (mode: DrawerMode) =>
                setDrawerMode((current) => (current === mode ? null : mode)),
            })
          : null,
        room?.migrated_to
          ? React.createElement(TombstoneBanner, { t, state, actions, room })
          : null,
        room && federation && state.activeCoworkerId
          ? React.createElement(FederationBanner, {
              t,
              state,
              actions,
              hostCoworkerId: state.activeCoworkerId,
              roomId: room.id,
              federation,
            })
          : null,
        room?.announcement?.content
          ? React.createElement(AnnouncementBar, {
              t,
              announcement: room.announcement,
              labels: markdownChrome,
            })
          : null,
        room?.archivedReason
          ? React.createElement(
              'div',
              { className: 'cw-archive-banner', role: 'status' },
              room.archivedReason === 'kicked'
                ? t('room.archivedSummary.kicked')
                : t('room.archivedSummary.left'),
            )
          : null,
        room?.migrated_to
          ? React.createElement(
              'div',
              { className: 'cw-archive-banner', role: 'status' },
              t('room.migration.readOnlyHint'),
            )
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
          operations,
          readReceipts,
          forwardTargets,
          isAdmin,
          focusMessageId,
          emptyQuickActions,
          onRetry: () => void actions.loadBaseline(),
          onOpenSettings: () => actions.setView('settings'),
          onQuote: (message) => {
            setEditingMessage(null)
            setReplyTo(message)
          },
          onReact: (message, emoji) =>
            void actions.reactToMessage(message, emoji).catch(() => undefined),
          onEdit: (message) => {
            setReplyTo(null)
            setEditingMessage(message)
            setDraft(message.text)
          },
          onRecall: (message) => void actions.recallMessage(message).catch(() => undefined),
          onOpenThread: (message) => {
            setThreadRoot(message)
            setDrawerMode('thread')
          },
          onPin: pinToBoard,
          onForward: (target, message) =>
            void actions.forwardMessages(target, [message]).catch(() => undefined),
          onPreview: (message, attachment, url) => {
            setPreview({ message, attachment, url })
            setDrawerMode('preview')
          },
          onDownload: download,
        }),
        typingEntries.length > 0
          ? React.createElement(
              'div',
              { className: 'cw-typing-bar', role: 'status' },
              t('chat.typingMembers', {
                names: typingEntries.map((entry) => entry.actorName).join(', '),
              }),
            )
          : null,
        room?.archivedReason || room?.migrated_to
          ? null
          : React.createElement(Composer, {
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
              replyTo,
              setReplyTo,
              editingMessage,
              onCancelEdit: () => {
                setEditingMessage(null)
                setDraft('')
              },
              stickers: state.stickers,
              coworkers: state.coworkers,
              uploading,
              onSend: send,
              onSendSticker: (sticker) => void actions.sendSticker(sticker).catch(() => undefined),
              onAddSticker: (file) => void actions.addSticker(file).catch(() => undefined),
              onRemoveSticker: (stickerId) =>
                void actions.removeSticker(stickerId).catch(() => undefined),
              onPickFiles: (files) => void pickFiles(files),
              ...(room && state.activeCoworkerId
                ? {
                    onTyping: () => {
                      const coworkerId = state.activeCoworkerId
                      if (coworkerId) void actions.sendRoomTyping(coworkerId, room.id)
                    },
                  }
                : {}),
            }),
      )

  const drawerTitle = (() => {
    switch (drawerMode) {
      case 'settings':
        return t('room.settings')
      case 'invite':
        return t('room.invite.title')
      case 'board':
        return t('room.board')
      case 'thread':
        return t('chat.thread')
      case 'preview':
        return t('chat.preview')
      case 'search':
        return t('room.search')
      default:
        return ''
    }
  })()

  const drawerContent = (() => {
    if (!activeChannel) return null
    if (drawerMode === 'search') {
      return React.createElement(SearchPanel, {
        t,
        state,
        actions,
        channel: activeChannel,
        room,
        detail,
        profileName: state.userProfile.name,
        onJump: (messageId) => {
          setFocusMessageId(messageId)
          setDrawerMode(null)
        },
        onClose: () => setDrawerMode(null),
      })
    }
    if (!room) return null
    if (drawerMode === 'invite') {
      return React.createElement(InviteMembersPanel, {
        t,
        state,
        actions,
        coworker: activeCoworker,
        room,
        onClose: () => setDrawerMode(null),
      })
    }
    if (drawerMode === 'settings') {
      return React.createElement(RoomSettingsPanel, {
        t,
        state,
        actions,
        coworker: activeCoworker,
        channel: activeChannel,
        room,
        onClose: () => setDrawerMode(null),
      })
    }
    if (drawerMode === 'board') {
      return React.createElement(BoardPanel, {
        t,
        state,
        actions,
        room,
        onClose: () => setDrawerMode(null),
      })
    }
    if (drawerMode === 'thread' && threadRoot) {
      return React.createElement(ThreadPanel, {
        t,
        state,
        actions,
        room,
        root: threadRoot,
        detail,
        profileName: state.userProfile.name,
        labels: markdownChrome,
        onClose: () => setDrawerMode(null),
      })
    }
    if (drawerMode === 'preview' && preview) {
      return React.createElement(MediaPreviewPanel, {
        t,
        message: preview.message,
        attachment: preview.attachment,
        url: preview.url,
        onClose: () => setDrawerMode(null),
      })
    }
    return null
  })()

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
    React.createElement(Sidebar, {
      t,
      state,
      actions,
      onOpenRoomDrawer: openRoomDrawer,
      createRoomSignal,
    }),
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
        : state.view === 'guide'
          ? React.createElement(
              React.Fragment,
              null,
              guideHeader,
              React.createElement(
                'div',
                {
                  className: 'cw-scroll',
                  style: { flex: 1, minHeight: 0, overflow: 'auto' },
                },
                React.createElement(GuideView, {
                  t,
                  state,
                  actions,
                  onOpenSettings: () => actions.setView('settings'),
                  onCreateRoom: openCreateRoom,
                }),
              ),
            )
          : chatBody,
    ),
    state.view === 'chat' && activeChannel && (drawerMode === 'search' || room)
      ? React.createElement(
          RightDrawer,
          {
            t,
            mode: drawerMode,
            title: drawerTitle,
            onClose: () => setDrawerMode(null),
          },
          drawerContent,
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
