import * as React from 'react'
import { IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type {
  ChannelNotificationLevel,
  ChannelView,
  CoworkerUiState,
  CoworkerView,
  RoomMemberInput,
  RoomView,
} from '../../types.js'
import { Button, CheckboxControl, Field, Select, SwitchControl, TextInput, colors } from '../ui.js'
import {
  availableAiMembers,
  notificationLevelOf,
  memberId,
  memberRole,
  roleTag,
  roomMemberMatches,
  silencesMentionAll,
  type AvailableRoomMember,
  type RoomMemberRole,
  type Translate,
} from './shared.js'

interface MemberSelection {
  selected: boolean
  attention_mode?: RoomMemberInput['attention_mode']
  role: RoomMemberRole
}

/** Room metadata, equal membership, mute, and destructive deletion. */
export function RoomSettingsPanel(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  coworker: CoworkerView | null
  channel: ChannelView
  room: RoomView
  onClose: () => void
  onSaved?: () => void
}): React.ReactElement {
  const { t, state, actions, coworker, channel, room, onClose, onSaved } = props
  const [name, setName] = React.useState(room.name)
  const [description, setDescription] = React.useState(room.description)
  const [selections, setSelections] = React.useState<Record<string, MemberSelection>>({})
  const [saving, setSaving] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)

  const aiMembers = React.useMemo<AvailableRoomMember[]>(
    () => (coworker ? availableAiMembers(t, state, coworker.id, room) : []),
    [t, state, coworker?.id, room],
  )
  const existingUser = room.members.find((member) => member['kind'] === 'user')
  const userRole: RoomMemberRole = existingUser ? memberRole(existingUser) : 'owner'
  const profileName = state.userProfile.name.trim()
  const level: ChannelNotificationLevel = coworker
    ? notificationLevelOf(state, coworker.id, channel.id)
    : 'all'
  const silentAll = coworker ? silencesMentionAll(state, coworker.id, channel.id) : false

  React.useEffect(() => {
    setName(room.name)
    setDescription(room.description)
    setConfirmDelete(false)
    setError(null)
    setNotice(null)
    const next: Record<string, MemberSelection> = {}
    for (const available of aiMembers) {
      const existing = room.members.find((member) => roomMemberMatches(available, member))
      next[available.key] = {
        selected: Boolean(existing),
        ...(existing && typeof existing['attention_mode'] === 'string'
          ? { attention_mode: existing['attention_mode'] as RoomMemberInput['attention_mode'] }
          : available.attention_mode
            ? { attention_mode: available.attention_mode }
            : {}),
        role: existing ? memberRole(existing) : 'member',
      }
    }
    setSelections(next)
  }, [room.id, room.updated_at, aiMembers.length])

  const toggleMember = (key: string, next: boolean): void => {
    setSelections((current) => ({
      ...current,
      [key]: current[key]
        ? { ...current[key], selected: next }
        : { selected: next, role: 'member' },
    }))
  }

  const reportFailure = (failure: unknown): void => {
    setError(failure instanceof Error ? failure.message : String(failure))
  }

  const setLevel = (next: string): void => {
    if (!coworker) return
    void actions
      .setChannelNotify(coworker.id, channel.id, {
        level: next as ChannelNotificationLevel,
      })
      .catch(reportFailure)
  }

  const toggleSilentMentionAll = (next: boolean): void => {
    if (!coworker) return
    void actions
      .setChannelNotify(coworker.id, channel.id, { silentMentionAll: next })
      .catch(reportFailure)
  }

  const save = async (): Promise<void> => {
    if (!coworker || saving) return
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const members: RoomMemberInput[] = [
        {
          id: existingUser ? memberId(existingUser) : 'user',
          kind: 'user',
          display_name:
            profileName ||
            (existingUser && typeof existingUser['display_name'] === 'string'
              ? existingUser['display_name']
              : ''),
          role: userRole,
          ...(existingUser && typeof existingUser['attention_mode'] === 'string'
            ? {
                attention_mode: existingUser['attention_mode'] as RoomMemberInput['attention_mode'],
              }
            : {}),
          ...(existingUser && typeof existingUser['participant_id'] === 'string'
            ? { participant_id: existingUser['participant_id'] }
            : coworker.participantId
              ? { participant_id: coworker.participantId }
              : {}),
        },
      ]
      for (const available of aiMembers) {
        const selection = selections[available.key]
        if (!selection?.selected) continue
        const existing = room.members.find((member) => roomMemberMatches(available, member))
        members.push({
          id: available.id,
          kind: available.kind,
          // Re-save the live name rather than the stored snapshot, so a room
          // created from the web console (which stored the generic 「主线」)
          // heals on the next save instead of pinning the old label.
          display_name: available.display_name,
          role: existing ? memberRole(existing) : selection.role,
          ...(existing && typeof existing['attention_mode'] === 'string'
            ? {
                attention_mode: existing['attention_mode'] as RoomMemberInput['attention_mode'],
              }
            : {}),
          ...(available.participant_id ? { participant_id: available.participant_id } : {}),
        })
      }
      const updated = await actions.updateRoom(room.id, {
        name: name.trim(),
        description,
        members,
      })
      if (!updated) throw new Error(t('common.error'))
      setNotice(t('room.saved'))
      onSaved?.()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (deleting) return
    setDeleting(true)
    setError(null)
    try {
      const deleted = await actions.deleteRoom(room.id)
      if (!deleted) throw new Error(t('common.error'))
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setDeleting(false)
    }
  }

  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
    React.createElement(
      Field,
      { label: t('room.name') },
      React.createElement(TextInput, {
        value: name,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value),
      }),
    ),
    React.createElement(
      Field,
      { label: t('room.description') },
      React.createElement(TextInput, {
        value: description,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
          setDescription(event.target.value),
      }),
    ),
    React.createElement(
      Field,
      { label: t('room.memberList') },
      React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        React.createElement(CheckboxControl, {
          checked: true,
          disabled: true,
          label: t('room.youInRoom', { role: roleTag(t, userRole) }),
          onChange: () => undefined,
        }),
        aiMembers.length === 0
          ? React.createElement(
              'span',
              { style: { fontSize: 11, color: colors.labelSecondary } },
              t('room.noMembers'),
            )
          : aiMembers.map((member) =>
              React.createElement(
                'div',
                {
                  key: member.key,
                  style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
                },
                React.createElement(CheckboxControl, {
                  checked: selections[member.key]?.selected === true,
                  label: member.display_name,
                  onChange: (next: boolean) => toggleMember(member.key, next),
                }),
                React.createElement(
                  'span',
                  { style: { fontSize: 10, color: colors.labelTertiary } },
                  roleTag(t, selections[member.key]?.role ?? 'member'),
                ),
              ),
            ),
      ),
    ),
    React.createElement(
      Field,
      { label: t('chat.notifications'), hint: t('chat.notificationsHint') },
      React.createElement(Select, {
        value: level,
        ariaLabel: t('chat.notifications'),
        disabled: !coworker,
        options: [
          { value: 'all', label: t('chat.notificationLevel.all') },
          { value: 'mentions', label: t('chat.notificationLevel.mentions') },
          { value: 'off', label: t('chat.notificationLevel.off') },
        ],
        onChange: setLevel,
      }),
    ),
    React.createElement(SwitchControl, {
      label: t('chat.silenceMentionAll'),
      description: t('chat.silenceMentionAllHint'),
      checked: silentAll,
      disabled: !coworker,
      onChange: toggleSilentMentionAll,
    }),
    error
      ? React.createElement(
          'div',
          { role: 'alert', style: { color: colors.danger, fontSize: 12 } },
          error,
        )
      : null,
    notice
      ? React.createElement(
          'div',
          { role: 'status', style: { color: colors.success, fontSize: 12 } },
          notice,
        )
      : null,
    React.createElement(
      'div',
      { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
      React.createElement(
        Button,
        { small: true, primary: true, disabled: saving || deleting, onClick: () => void save() },
        saving ? t('settings.saving') : t('settings.save'),
      ),
      React.createElement(
        Button,
        { small: true, variant: 'ghost', onClick: onClose },
        t('room.cancel'),
      ),
    ),
    React.createElement(
      'div',
      {
        style: {
          marginTop: 8,
          paddingTop: 12,
          borderTop: `0.5px solid ${colors.border}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        },
      },
      React.createElement(
        Button,
        {
          small: true,
          danger: true,
          icon: React.createElement(IconTrashOutlineRegular, { size: 14 }),
          disabled: deleting,
          onClick: () => setConfirmDelete(true),
        },
        t('room.delete'),
      ),
      confirmDelete
        ? React.createElement(
            'div',
            {
              role: 'alertdialog',
              'aria-label': t('room.delete'),
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                padding: 10,
                borderRadius: 8,
                border: `0.5px solid ${colors.danger}`,
                background: 'var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.06))',
                fontSize: 12,
              },
            },
            React.createElement('div', null, t('room.deleteConfirm', { name: room.name })),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6 } },
              React.createElement(
                Button,
                {
                  small: true,
                  danger: true,
                  disabled: deleting,
                  onClick: () => void remove(),
                },
                deleting ? t('room.deleting') : t('room.delete'),
              ),
              React.createElement(
                Button,
                {
                  small: true,
                  variant: 'ghost',
                  disabled: deleting,
                  onClick: () => setConfirmDelete(false),
                },
                t('room.cancel'),
              ),
            ),
          )
        : null,
    ),
  )
}
