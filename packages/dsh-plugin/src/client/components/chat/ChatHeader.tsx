import * as React from 'react'
import {
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconListPenOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconSparkleRegular,
  IconUserOutlineRegular,
  IconUsersOutlineRegular,
  Menu,
  MenuItemButton,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type {
  ChannelNotificationLevel,
  ChannelView,
  CoworkerDetail,
  CoworkerUiState,
  CoworkerView,
  RoomOperationsView,
  RoomView,
} from '../../types.js'
import {
  Badge,
  BellIcon,
  BellOffIcon,
  BoardIcon,
  Button,
  IconButton,
  SearchIcon,
  StatusDot,
  TextInput,
  colors,
} from '../ui.js'
import {
  channelDisplayName,
  isMuted,
  memberKind,
  memberRole,
  notificationLevelOf,
  roleTag,
  roomMemberDisplayName,
  type Translate,
} from './shared.js'

export type DrawerMode = 'settings' | 'board' | 'thread' | 'preview' | 'search' | 'invite'

/** Chat/room header with remark editing, notification level, and room tools. */
export function ChatHeader(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  coworker: CoworkerView | null
  detail: CoworkerDetail | null
  channel: ChannelView | null
  room: RoomView | null
  drawerMode: DrawerMode | null
  operations: RoomOperationsView | null
  onOpenDrawer: (mode: DrawerMode) => void
}): React.ReactElement {
  const { t, state, actions, coworker, detail, channel, room, drawerMode, operations } = props
  const [editing, setEditing] = React.useState(false)
  const [remark, setRemark] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [notifyOpen, setNotifyOpen] = React.useState(false)

  React.useEffect(() => {
    setEditing(false)
    setRemark('')
    setSaving(false)
    setNotifyOpen(false)
  }, [coworker?.id, channel?.id])

  const level = coworker && channel ? notificationLevelOf(state, coworker.id, channel.id) : 'all'
  const muted = coworker && channel ? isMuted(state, coworker.id, channel.id) : false
  const profileName = state.userProfile.name.trim()
  const name = channel ? channelDisplayName(t, channel) : t('panel.title')
  // HATEOAS capability gate: a legacy server reports protocol_version 0 and
  // the Phase 1B-only controls stay hidden instead of failing on click.
  const supported = (operations?.protocol_version ?? 0) > 0
  const federation =
    coworker && room ? (state.roomFederation[`${coworker.id}::room:${room.id}`] ?? null) : null
  const federationLabel =
    federation?.mode === 'direct_peer'
      ? t('federation.directBadge')
      : federation?.mode === 'dsh_bridged' || federation?.mode === 'mixed'
        ? t('federation.bridgedBadge')
        : null
  const federationTooltip =
    federation?.mode === 'direct_peer'
      ? t('federation.directTooltip')
      : t('federation.bridgedTooltip')

  const startEditing = (): void => {
    setRemark(channel?.alias ?? '')
    setEditing(true)
  }

  const saveRemark = async (): Promise<void> => {
    if (!coworker || !channel || saving) return
    setSaving(true)
    try {
      await actions.setChannelAlias(coworker.id, channel.id, remark)
      setEditing(false)
    } catch {
      // The shared error banner reports the transport failure.
    } finally {
      setSaving(false)
    }
  }

  const setNotificationLevel = (next: ChannelNotificationLevel): void => {
    if (!coworker || !channel) return
    setNotifyOpen(false)
    void actions.setChannelNotify(coworker.id, channel.id, { level: next }).catch(() => undefined)
  }

  const markRead = (): void => {
    if (!channel) return
    actions.markRead(channel.id)
    if (coworker && room) void actions.markRoomReadSeq(coworker.id, room.id)
  }

  const roomMemberCount = room
    ? room.members.length + (room.members.some((member) => member['kind'] === 'user') ? 0 : 1)
    : 0

  const modelTag =
    channel?.model && channel.model.trim().toLowerCase() !== name.trim().toLowerCase()
      ? channel.model
      : null
  const originalName =
    channel?.alias && (channel.identityName || channel.defaultLabel)
      ? channel.identityName || channel.defaultLabel
      : null

  const members = room ? [...room.members] : []
  if (room && !members.some((member) => member['kind'] === 'user')) {
    members.push({
      id: 'user',
      kind: 'user',
      role: 'member',
      display_name: profileName,
      attention_mode: 'immediate',
    })
  }

  const boardCount = room?.board?.length ?? 0
  const selfRole = room
    ? (() => {
        const self = room.members.find((member) => member['kind'] === 'user')
        return self ? memberRole(self) : 'owner'
      })()
    : 'member'
  const canManageRoom = selfRole === 'owner' || selfRole === 'admin'

  const notificationMenu =
    coworker && channel
      ? React.createElement(
          Menu,
          {
            open: notifyOpen,
            onClose: () => setNotifyOpen(false),
            align: 'end',
            portal: true,
            anchor: React.createElement(
              IconButton,
              {
                title: t('chat.notifications'),
                active: muted,
                onClick: () => setNotifyOpen((value) => !value),
              },
              muted
                ? React.createElement(BellOffIcon, { size: 14 })
                : React.createElement(BellIcon, { size: 14 }),
            ),
          },
          (['all', 'mentions', 'off'] as const).map((option) =>
            React.createElement(MenuItemButton, {
              key: option,
              current: level === option,
              onSelect: () => setNotificationLevel(option),
              children: t(`chat.notificationLevel.${option}`),
            }),
          ),
        )
      : null

  return React.createElement(
    'div',
    { style: { flex: '0 0 auto', background: colors.bg } },
    React.createElement(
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
        },
      },
      React.createElement(
        'div',
        { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          React.createElement(
            'strong',
            {
              style: {
                fontSize: 14,
                fontWeight: 600,
                maxWidth: 360,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            room ? channel?.alias || room.name || channel?.label || name : name,
          ),
          room
            ? null
            : React.createElement(
                IconButton,
                { title: t('chat.editRemark'), onClick: startEditing },
                React.createElement(IconListPenOutlineRegular, { size: 14 }),
              ),
          coworker
            ? React.createElement(StatusDot, {
                status: coworker.status,
                title: t(`status.${coworker.status}`),
              })
            : null,
          room
            ? React.createElement(
                Badge,
                { tone: 'neutral' },
                `${roomMemberCount} ${t('room.members')}`,
              )
            : null,
          room && coworker
            ? React.createElement(Badge, { tone: 'brand' }, coworker.displayName)
            : null,
          room?.kind === 'channel'
            ? React.createElement(Badge, { tone: 'neutral' }, t('room.kind.channel'))
            : null,
          room?.kind === 'space'
            ? React.createElement(Badge, { tone: 'neutral' }, t('room.kind.space'))
            : null,
          room?.archivedReason
            ? React.createElement(
                Badge,
                { tone: 'warning' },
                room.archivedReason === 'kicked'
                  ? t('room.archived.kicked')
                  : t('room.archived.left'),
              )
            : null,
          room?.migrated_to
            ? React.createElement(Badge, { tone: 'warning' }, t('room.migratedBadge'))
            : null,
          room && muted ? React.createElement(Badge, { tone: 'warning' }, t('room.muted')) : null,
          federationLabel
            ? React.createElement(Tooltip, {
                label: federationTooltip,
                side: 'bottom',
                portal: true,
                children: React.createElement(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center' } },
                  React.createElement(
                    Badge,
                    {
                      tone: federation?.mode === 'direct_peer' ? 'success' : 'warning',
                    },
                    federationLabel,
                  ),
                ),
              })
            : null,
          !room && modelTag
            ? React.createElement(
                'span',
                { style: { fontSize: 11, color: colors.labelSecondary } },
                modelTag,
              )
            : null,
          !room && originalName
            ? React.createElement(
                'span',
                { style: { fontSize: 11, color: colors.labelTertiary } },
                originalName,
              )
            : null,
        ),
        coworker?.detail
          ? React.createElement(
              'div',
              {
                style: {
                  fontSize: 11,
                  color: colors.labelSecondary,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              coworker.detail,
            )
          : null,
        editing && coworker && channel
          ? React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 } },
              React.createElement(
                'div',
                { style: { flex: 1, minWidth: 0 } },
                React.createElement(TextInput, {
                  value: remark,
                  autoFocus: true,
                  placeholder: t('chat.remarkPlaceholder'),
                  onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                    setRemark(event.target.value),
                  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void saveRemark()
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      setEditing(false)
                    }
                  },
                }),
              ),
              React.createElement(
                IconButton,
                { title: t('common.yes'), disabled: saving, onClick: () => void saveRemark() },
                React.createElement(IconCheckOutlineRegular, { size: 14 }),
              ),
              React.createElement(
                IconButton,
                { title: t('common.cancel'), disabled: saving, onClick: () => setEditing(false) },
                React.createElement(IconCloseOutlineRegular, { size: 14 }),
              ),
            )
          : null,
      ),
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 4, flex: '0 0 auto' } },
        channel
          ? React.createElement(
              IconButton,
              {
                title: t('room.search'),
                active: drawerMode === 'search',
                onClick: () => props.onOpenDrawer('search'),
              },
              React.createElement(SearchIcon, { size: 14 }),
            )
          : null,
        room && supported
          ? React.createElement(
              'span',
              { style: { position: 'relative', display: 'inline-flex' } },
              React.createElement(
                IconButton,
                {
                  title: t('room.board'),
                  active: drawerMode === 'board',
                  onClick: () => props.onOpenDrawer('board'),
                },
                React.createElement(BoardIcon, { size: 14 }),
              ),
              boardCount > 0
                ? React.createElement(
                    'span',
                    {
                      style: {
                        position: 'absolute',
                        top: -2,
                        right: -2,
                        minWidth: 14,
                        height: 14,
                        padding: '0 3px',
                        borderRadius: 999,
                        background: colors.brand,
                        color: colors.brandFg,
                        fontSize: 9,
                        lineHeight: '14px',
                        textAlign: 'center',
                        pointerEvents: 'none',
                        boxSizing: 'border-box',
                      },
                    },
                    boardCount > 99 ? '99+' : boardCount,
                  )
                : null,
            )
          : null,
        notificationMenu,
        room && canManageRoom && !room.archivedReason && !room.migrated_to
          ? React.createElement(
              Button,
              {
                small: true,
                variant: drawerMode === 'invite' ? 'outline' : 'ghost',
                icon: React.createElement(IconUsersOutlineRegular, { size: 14 }),
                onClick: () => props.onOpenDrawer('invite'),
                className: drawerMode === 'invite' ? 'is-active' : undefined,
                style:
                  drawerMode === 'invite'
                    ? { background: colors.navActive, color: colors.label }
                    : undefined,
              },
              t('room.invite.title'),
            )
          : null,
        room
          ? React.createElement(
              Button,
              {
                small: true,
                variant: drawerMode === 'settings' ? 'outline' : 'ghost',
                icon: React.createElement(IconSlidersTwoOutlineRegular, { size: 14 }),
                onClick: () => props.onOpenDrawer('settings'),
                className: drawerMode === 'settings' ? 'is-active' : undefined,
                style:
                  drawerMode === 'settings'
                    ? { background: colors.navActive, color: colors.label }
                    : undefined,
              },
              t('room.settings'),
            )
          : null,
        React.createElement(
          Button,
          {
            small: true,
            icon: React.createElement(IconCheckOutlineRegular, { size: 14 }),
            onClick: markRead,
          },
          t('room.read'),
        ),
      ),
    ),
    room
      ? React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6,
              padding: '7px 16px',
              borderBottom: `0.5px solid ${colors.border}`,
              background: colors.bgSoft,
            },
          },
          members.map((member) => {
            const kind = memberKind(member)
            const role = memberRole(member)
            const display = roomMemberDisplayName(
              t,
              coworker?.id ?? '',
              member,
              detail,
              profileName,
            )
            return React.createElement(
              'span',
              {
                key: `${member['id'] ?? display}`,
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  minHeight: 22,
                  padding: '2px 8px 2px 6px',
                  borderRadius: 999,
                  border: `0.5px solid ${colors.border}`,
                  background: colors.bg,
                  fontSize: 11,
                  color: colors.label,
                  maxWidth: '100%',
                },
              },
              React.createElement(
                'span',
                { className: 'cw-nav-icon', style: { width: 14, flexBasis: 14 } },
                kind === 'sprite'
                  ? React.createElement(IconSparkleRegular, { size: 13 })
                  : React.createElement(IconUserOutlineRegular, { size: 13 }),
              ),
              React.createElement(
                'span',
                {
                  style: {
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                },
                display,
              ),
              role === 'member'
                ? null
                : React.createElement(
                    'span',
                    { style: { color: colors.labelTertiary, fontSize: 10 } },
                    roleTag(t, role),
                  ),
            )
          }),
        )
      : null,
  )
}
