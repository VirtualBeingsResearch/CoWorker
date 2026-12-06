import * as React from 'react'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerView, CoworkerUiState, RoomMemberInput, RoomView } from '../../types.js'
import { Badge, Button, CheckboxControl, Field, Select, colors } from '../ui.js'
import {
  availableAiMembers,
  roomMemberMatches,
  type AvailableRoomMember,
  type Translate,
} from './shared.js'

type HistoryMode = 'since_joined' | 'recent_20' | 'all'

/**
 * Add members to a room from anywhere in the IM surface (header button or the
 * sidebar context menu) instead of digging through the settings drawer.
 */
export function InviteMembersPanel(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  coworker: CoworkerView | null
  room: RoomView
  onClose: () => void
}): React.ReactElement {
  const { t, state, actions, coworker, room, onClose } = props
  const [selected, setSelected] = React.useState<string[]>([])
  const [historyMode, setHistoryMode] = React.useState<HistoryMode>('all')
  const [inviting, setInviting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)

  React.useEffect(() => {
    setSelected([])
    setError(null)
    setNotice(null)
  }, [room.id])

  const candidates = React.useMemo<AvailableRoomMember[]>(() => {
    if (!coworker || room.archivedReason || room.migrated_to) return []
    return availableAiMembers(t, state, coworker.id, room).filter(
      (member) => !room.members.some((candidate) => roomMemberMatches(member, candidate)),
    )
  }, [t, state, coworker?.id, room])

  const groups = React.useMemo(() => {
    const order: string[] = []
    const grouped = new Map<
      string,
      { label: string; federated: boolean; directPaired: boolean; members: AvailableRoomMember[] }
    >()
    for (const member of candidates) {
      const label = member.groupLabel || t('room.localMembers')
      const group = grouped.get(label) ?? {
        label,
        federated: false,
        directPaired: false,
        members: [],
      }
      if (member.federated) {
        group.federated = true
        group.directPaired = group.directPaired || member.directPaired === true
      }
      group.members.push(member)
      if (!grouped.has(label)) order.push(label)
      grouped.set(label, group)
    }
    return order.map((label) => grouped.get(label)!)
  }, [candidates, t])

  const toggle = (key: string, next: boolean): void => {
    setSelected((current) =>
      next ? [...new Set([...current, key])] : current.filter((item) => item !== key),
    )
  }

  const invite = async (): Promise<void> => {
    if (inviting || selected.length === 0 || room.archivedReason || room.migrated_to) return
    const chosen = candidates.filter((member) => selected.includes(member.key))
    if (chosen.length === 0) return
    setInviting(true)
    setError(null)
    setNotice(null)
    let invited = 0
    try {
      for (const member of chosen) {
        const memberInput: RoomMemberInput = {
          id: member.id,
          kind: member.kind,
          display_name: member.display_name,
          role: 'member',
          ...(member.participant_id ? { participant_id: member.participant_id } : {}),
          ...(member.node_id ? { node_id: member.node_id } : {}),
          ...(member.remote_actor ? { remote_actor: member.remote_actor } : {}),
          ...(member.attention_mode ? { attention_mode: member.attention_mode } : {}),
        }
        const updated = await actions.inviteMember(room.id, memberInput, historyMode)
        if (!updated) throw new Error(t('common.error'))
        invited += 1
      }
      setSelected([])
      setNotice(t('room.invite.done', { count: invited }))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      if (invited > 0) setNotice(t('room.invite.done', { count: invited }))
    } finally {
      setInviting(false)
    }
  }

  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
    React.createElement(
      'div',
      { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.55 } },
      t('room.invite.hint'),
    ),
    room.migrated_to
      ? React.createElement(
          'div',
          { className: 'cw-archive-banner', role: 'status', style: { margin: 0 } },
          t('room.migration.readOnlyHint'),
        )
      : null,
    room.archivedReason
      ? React.createElement(
          'div',
          { className: 'cw-archive-banner', role: 'status', style: { margin: 0 } },
          room.archivedReason === 'kicked'
            ? t('room.archivedSummary.kicked')
            : t('room.archivedSummary.left'),
        )
      : null,
    candidates.length === 0
      ? React.createElement(
          'div',
          { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.6 } },
          React.createElement('div', null, t('room.invite.none')),
          React.createElement(
            'div',
            { style: { fontSize: 11, color: colors.labelTertiary, marginTop: 4 } },
            t('room.invite.noneHint'),
          ),
        )
      : React.createElement(
          Field,
          { label: t('room.invite.title') },
          React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            groups.map((group) =>
              React.createElement(
                'div',
                { key: group.label, className: 'cw-member-group' },
                React.createElement(
                  'div',
                  { className: 'cw-member-group-label' },
                  React.createElement('span', null, group.label),
                  group.federated
                    ? React.createElement(
                        Badge,
                        { tone: group.directPaired ? 'success' : 'warning' },
                        group.directPaired
                          ? t('federation.directBadge')
                          : t('federation.bridgedBadge'),
                      )
                    : null,
                ),
                group.members.map((member) =>
                  React.createElement(CheckboxControl, {
                    key: member.key,
                    checked: selected.includes(member.key),
                    label: member.display_name,
                    onChange: (next: boolean) => toggle(member.key, next),
                  }),
                ),
              ),
            ),
          ),
        ),
    candidates.length > 0
      ? React.createElement(
          Field,
          { label: t('room.invite.historyMode'), hint: t(`room.invite.historyHint.${historyMode}`) },
          React.createElement(Select, {
            value: historyMode,
            ariaLabel: t('room.invite.historyMode'),
            size: 'sm',
            options: [
              { value: 'all', label: t('room.invite.all') },
              { value: 'recent_20', label: t('room.invite.recent20') },
              { value: 'since_joined', label: t('room.invite.sinceJoined') },
            ],
            onChange: (value) => setHistoryMode(value as HistoryMode),
          }),
        )
      : null,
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
      { style: { display: 'flex', gap: 6 } },
      React.createElement(
        Button,
        {
          small: true,
          primary: true,
          disabled: inviting || selected.length === 0 || Boolean(room.archivedReason || room.migrated_to),
          onClick: () => void invite(),
        },
        inviting ? t('settings.saving') : t('room.invite.action'),
      ),
      React.createElement(
        Button,
        { small: true, variant: 'ghost', disabled: inviting, onClick: onClose },
        t('room.cancel'),
      ),
    ),
  )
}
