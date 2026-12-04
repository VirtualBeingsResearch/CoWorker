import * as React from 'react'
import {
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconListPenOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconSparkleRegular,
  IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type {
  ChannelView,
  CoworkerDetail,
  CoworkerUiState,
  CoworkerView,
  RoomView,
} from '../../types.js'
import {
  Badge,
  BellIcon,
  BellOffIcon,
  Button,
  IconButton,
  StatusDot,
  TextInput,
  colors,
} from '../ui.js'
import {
  channelDisplayName,
  isMuted,
  memberKind,
  memberRole,
  roleTag,
  roomMemberDisplayName,
  type Translate,
} from './shared.js'

export type DrawerMode = 'settings' | 'thread' | 'board' | 'preview'

/** Chat/room header with remark editing, mute, and read actions. */
export function ChatHeader(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  coworker: CoworkerView | null
  detail: CoworkerDetail | null
  channel: ChannelView | null
  room: RoomView | null
  drawerMode: DrawerMode | null
  onToggleRoomSettings: () => void
}): React.ReactElement {
  const { t, state, actions, coworker, detail, channel, room, drawerMode } = props
  const [editing, setEditing] = React.useState(false)
  const [remark, setRemark] = React.useState('')
  const [saving, setSaving] = React.useState(false)

  React.useEffect(() => {
    setEditing(false)
    setRemark('')
    setSaving(false)
  }, [coworker?.id, channel?.id])

  const muted = coworker && channel ? isMuted(state, coworker.id, channel.id) : false
  const profileName = state.userProfile.name.trim()
  const name = channel ? channelDisplayName(t, channel) : t('panel.title')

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

  const toggleMute = (): void => {
    if (!coworker || !channel) return
    // The bell is the quick switch between "everything" and "mentions only";
    // the room settings panel exposes the third level and the `@all` switch.
    const next = muted ? 'all' : 'mentions'
    void actions.setChannelNotify(coworker.id, channel.id, { level: next }).catch(() => undefined)
  }

  const markRead = (): void => {
    if (!channel) return
    actions.markRead(channel.id)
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
          room && muted ? React.createElement(Badge, { tone: 'warning' }, t('room.muted')) : null,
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
        coworker && channel
          ? React.createElement(
              IconButton,
              {
                title: muted ? t('chat.unmute') : t('chat.mute'),
                active: muted,
                onClick: toggleMute,
              },
              muted
                ? React.createElement(BellOffIcon, { size: 14 })
                : React.createElement(BellIcon, { size: 14 }),
            )
          : null,
        room
          ? React.createElement(
              Button,
              {
                small: true,
                variant: drawerMode === 'settings' ? 'outline' : 'ghost',
                icon: React.createElement(IconSlidersTwoOutlineRegular, { size: 14 }),
                onClick: props.onToggleRoomSettings,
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
