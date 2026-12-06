import * as React from 'react'
import {
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type {
  ChannelNotificationLevel,
  ChannelView,
  CoworkerUiState,
  CoworkerView,
  RoomAnalyticsView,
  RoomMemberInput,
  RoomView,
} from '../../types.js'
import {
  Badge,
  Button,
  CheckboxControl,
  CollapsibleSection,
  Field,
  Select,
  SwitchControl,
  TextInput,
  colors,
} from '../ui.js'
import { RoomMigrationWizard } from '../migrationWizard.js'
import {
  availableAiMembers,
  memberId,
  memberKind,
  memberRole,
  notificationLevelOf,
  roomMemberMatches,
  roleTag,
  roomMemberDisplayName,
  silencesMentionAll,
  type AvailableRoomMember,
  type RoomMemberRole,
  type Translate,
} from './shared.js'

type HistoryMode = 'since_joined' | 'recent_20' | 'all'

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  if (size < 1024) return `${Math.trunc(size)} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/**
 * Room metadata, announcement, governance, feature switches, analytics and
 * storage quota, notification level, and destructive actions.
 */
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
  const [postPolicy, setPostPolicy] = React.useState(room.channel_post_policy ?? 'all')
  const [allowComments, setAllowComments] = React.useState(room.allow_comments !== false)
  const [announcement, setAnnouncement] = React.useState(room.announcement?.content ?? '')
  const [mentionAll, setMentionAll] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [announcementSaving, setAnnouncementSaving] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [leaving, setLeaving] = React.useState(false)
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [confirmLeave, setConfirmLeave] = React.useState(false)
  const [inviteKey, setInviteKey] = React.useState('')
  const [historyMode, setHistoryMode] = React.useState<HistoryMode>('all')
  const [inviting, setInviting] = React.useState(false)
  const [menuMember, setMenuMember] = React.useState<string | null>(null)
  const [dmTarget, setDmTarget] = React.useState<{ id: string; name: string } | null>(null)
  const [dmText, setDmText] = React.useState('')
  const [dmBusy, setDmBusy] = React.useState(false)
  const [dmNotice, setDmNotice] = React.useState<string | null>(null)
  const [pairBusy, setPairBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [analytics, setAnalytics] = React.useState<RoomAnalyticsView | null>(null)
  const [analyticsLoading, setAnalyticsLoading] = React.useState(false)
  const [analyticsError, setAnalyticsError] = React.useState<string | null>(null)

  const existingUser = room.members.find((member) => member['kind'] === 'user')
  const userRole: RoomMemberRole = existingUser ? memberRole(existingUser) : 'owner'
  const isOwner = userRole === 'owner'
  const canManage = isOwner || userRole === 'admin'
  const readOnly = Boolean(room.archivedReason || room.migrated_to)
  const roomKind = room.kind ?? 'group'
  const analyticsVisible =
    isOwner || (userRole === 'admin' && room.analytics_visibility === 'admins')
  const profileName = state.userProfile.name.trim()
  const level: ChannelNotificationLevel = coworker
    ? notificationLevelOf(state, coworker.id, channel.id)
    : 'all'
  const silentAll = coworker ? silencesMentionAll(state, coworker.id, channel.id) : false
  const aiMembers = React.useMemo<AvailableRoomMember[]>(
    () => (coworker ? availableAiMembers(t, state, coworker.id, room) : []),
    [t, state, coworker?.id, room],
  )
  const availableToInvite = aiMembers.filter(
    (member) => !room.members.some((candidate) => roomMemberMatches(member, candidate)),
  )
  const federation = coworker
    ? (state.roomFederation[`${coworker.id}::room:${room.id}`] ?? null)
    : null
  const unpairedCoworkerIds = federation?.unpairedCoworkerIds ?? []
  const pairTargetOf = (member: Record<string, unknown>): string | null => {
    const nodeId = typeof member['node_id'] === 'string' ? member['node_id'] : ''
    if (!nodeId || !federation) return null
    const node = federation.remoteNodes.find((remote) => remote.nodeId === nodeId)
    if (!node?.coworkerId) return null
    return unpairedCoworkerIds.includes(node.coworkerId) ? node.coworkerId : null
  }

  React.useEffect(() => {
    setName(room.name)
    setDescription(room.description)
    setPostPolicy(room.channel_post_policy ?? 'all')
    setAllowComments(room.allow_comments !== false)
    setAnnouncement(room.announcement?.content ?? '')
    setMentionAll(false)
    setConfirmDelete(false)
    setConfirmLeave(false)
    setError(null)
    setNotice(null)
    setInviteKey('')
    setDmTarget(null)
    setDmText('')
    setDmNotice(null)
  }, [room.id, room.updated_at, room.announcement?.content])

  React.useEffect(() => {
    if (!analyticsVisible || !coworker) {
      setAnalytics(null)
      return
    }
    let cancelled = false
    setAnalyticsLoading(true)
    setAnalyticsError(null)
    actions
      .loadRoomAnalytics(coworker.id, room.id)
      .then((value) => {
        if (!cancelled) setAnalytics(value)
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setAnalyticsError(failure instanceof Error ? failure.message : String(failure))
        }
      })
      .finally(() => {
        if (!cancelled) setAnalyticsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [actions, coworker?.id, room.id, analyticsVisible])

  const reportFailure = (failure: unknown): void => {
    setError(failure instanceof Error ? failure.message : String(failure))
  }

  const setLevel = (next: string): void => {
    if (!coworker) return
    void actions
      .setChannelNotify(coworker.id, channel.id, { level: next as ChannelNotificationLevel })
      .catch(reportFailure)
  }

  const toggleSilentMentionAll = (next: boolean): void => {
    if (!coworker) return
    void actions
      .setChannelNotify(coworker.id, channel.id, { silentMentionAll: next })
      .catch(reportFailure)
  }

  const save = async (): Promise<void> => {
    if (readOnly || !coworker || saving) return
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await actions.updateRoom(room.id, {
        name: name.trim(),
        description,
        ...(room.kind === 'channel'
          ? {
              channel_post_policy: postPolicy,
              allow_comments: allowComments,
            }
          : {}),
      })
      if (!updated) throw new Error(t('common.error'))
      setNotice(t('room.saved'))
      onSaved?.()
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setSaving(false)
    }
  }

  const saveAnnouncement = async (): Promise<void> => {
    if (readOnly || announcementSaving) return
    if (!announcement.trim()) return
    setAnnouncementSaving(true)
    setError(null)
    setNotice(null)
    try {
      await actions.setRoomAnnouncement(room.id, announcement.trim(), mentionAll)
      setNotice(t('room.announcementSaved'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setAnnouncementSaving(false)
    }
  }

  const clearAnnouncement = async (): Promise<void> => {
    if (readOnly || announcementSaving) return
    setAnnouncementSaving(true)
    setError(null)
    try {
      await actions.clearRoomAnnouncement(room.id)
      setAnnouncement('')
      setMentionAll(false)
      setNotice(t('room.announcementCleared'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setAnnouncementSaving(false)
    }
  }

  const invite = async (): Promise<void> => {
    if (readOnly) return
    const available = availableToInvite.find((candidate) => candidate.key === inviteKey)
    if (!available || inviting) return
    setInviting(true)
    setError(null)
    setNotice(null)
    try {
      const memberInput: RoomMemberInput = {
        id: available.id,
        kind: available.kind,
        display_name: available.display_name,
        role: 'member',
        ...(available.participant_id ? { participant_id: available.participant_id } : {}),
        ...(available.node_id ? { node_id: available.node_id } : {}),
        ...(available.remote_actor ? { remote_actor: available.remote_actor } : {}),
        ...(available.attention_mode ? { attention_mode: available.attention_mode } : {}),
      }
      const updated = await actions.inviteMember(room.id, memberInput, historyMode)
      if (!updated) throw new Error(t('common.error'))
      setInviteKey('')
      setNotice(t('room.invite.saved'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setInviting(false)
    }
  }

  const kick = async (targetId: string): Promise<void> => {
    if (readOnly) return
    setMenuMember(null)
    try {
      await actions.kickMember(room.id, targetId)
      setNotice(t('room.memberKicked'))
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const setRole = async (targetId: string, role: 'admin' | 'member'): Promise<void> => {
    if (readOnly) return
    setMenuMember(null)
    try {
      await actions.setMemberRole(room.id, targetId, role)
      setNotice(t('room.roleSaved'))
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const transfer = async (targetId: string): Promise<void> => {
    if (readOnly) return
    setMenuMember(null)
    try {
      await actions.transferOwner(room.id, targetId)
      setNotice(t('room.ownerTransferred'))
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const openMemberDm = (targetId: string, name: string): void => {
    setMenuMember(null)
    setDmTarget({ id: targetId, name })
    setDmText('')
    setDmNotice(null)
    setError(null)
  }

  const sendMemberDm = async (): Promise<void> => {
    if (!coworker || !dmTarget || dmBusy) return
    const content = dmText.trim()
    if (!content) return
    setDmBusy(true)
    setError(null)
    try {
      await actions.sendRoomMemberDm(coworker.id, room.id, dmTarget.id, content)
      setDmText('')
      setDmNotice(t('room.memberDmSent', { name: dmTarget.name }))
      setNotice(null)
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setDmBusy(false)
    }
  }

  const connectDirectly = async (targetCoworkerId: string): Promise<void> => {
    if (!coworker || pairBusy) return
    setMenuMember(null)
    setPairBusy(targetCoworkerId)
    setError(null)
    try {
      await actions.pairCoworkers(coworker.id, targetCoworkerId)
      setNotice(t('room.connectDirectDone'))
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setPairBusy(null)
    }
  }

  const featureSwitch = async (patch: Record<string, unknown>): Promise<void> => {
    if (readOnly) return
    setError(null)
    try {
      await actions.updateRoom(room.id, patch)
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const leave = async (): Promise<void> => {
    if (readOnly || leaving) return
    setLeaving(true)
    setError(null)
    try {
      const left = await actions.leaveRoom(room.id)
      if (!left) throw new Error(t('common.error'))
      setNotice(t('room.left'))
      onClose()
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setLeaving(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (readOnly || deleting) return
    setDeleting(true)
    setError(null)
    try {
      const deleted = await actions.deleteRoom(room.id)
      if (!deleted) throw new Error(t('common.error'))
      onClose()
    } catch (failure) {
      reportFailure(failure)
    } finally {
      setDeleting(false)
    }
  }

  const pruneAttachments = async (): Promise<void> => {
    if (readOnly) return
    setError(null)
    try {
      await actions.pruneRoomAttachments(room.id)
      if (coworker) {
        const next = await actions.loadRoomAnalytics(coworker.id, room.id)
        setAnalytics(next)
      }
      setNotice(t('room.storagePruned'))
    } catch (failure) {
      reportFailure(failure)
    }
  }

  const quotaBytes = room.max_room_storage_bytes ?? 10 * 1024 * 1024 * 1024
  const usedBytes = analytics?.storage?.total_bytes ?? 0
  const quotaPercent = Math.min(100, Math.round((usedBytes / quotaBytes) * 1000) / 10)

  const memberRow = (member: Record<string, unknown>): React.ReactElement => {
    const role = memberRole(member)
    const id = memberId(member)
    const kind = memberKind(member)
    const display = roomMemberDisplayName(t, coworker?.id ?? '', member, null, profileName)
    const isSelf = member['kind'] === 'user'
    const manageable = canManage && !readOnly && !isSelf && role !== 'owner'
    const canDm = !isSelf && room.allow_member_dm === true
    const pairTarget = kind === 'peer' ? pairTargetOf(member) : null
    const hasMenu = manageable || canDm || pairTarget !== null
    return React.createElement(
      'div',
      {
        key: id,
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '5px 0',
          borderBottom: `0.5px solid ${colors.border}`,
        },
      },
      React.createElement(
        'span',
        {
          style: {
            flex: 1,
            minWidth: 0,
            fontSize: 12,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
        display,
      ),
      kind === 'peer'
        ? React.createElement(
            Badge,
            { tone: pairTarget ? 'warning' : 'success' },
            pairTarget ? t('federation.bridgedBadge') : t('federation.directBadge'),
          )
        : null,
      React.createElement(
        Badge,
        {
          tone: role === 'owner' ? 'brand' : role === 'admin' ? 'success' : 'neutral',
        },
        roleTag(t, role),
      ),
      hasMenu
        ? React.createElement(
            Menu,
            {
              open: menuMember === id,
              onClose: () => setMenuMember(null),
              align: 'end',
              portal: true,
              anchor: React.createElement(
                Button,
                {
                  small: true,
                  variant: 'ghost',
                  onClick: () => setMenuMember((current) => (current === id ? null : id)),
                  'aria-label': t('room.memberActions'),
                },
                '⋯',
              ),
            },
            manageable
              ? role === 'member'
                ? React.createElement(MenuItemButton, {
                    onSelect: () => void setRole(id, 'admin'),
                    children: t('room.makeAdmin'),
                  })
                : React.createElement(MenuItemButton, {
                    onSelect: () => void setRole(id, 'member'),
                    children: t('room.removeAdmin'),
                  })
              : null,
            manageable && isOwner && kind !== 'peer'
              ? React.createElement(MenuItemButton, {
                  onSelect: () => void transfer(id),
                  children: t('room.transferOwnerAction'),
                })
              : null,
            canDm
              ? React.createElement(MenuItemButton, {
                  onSelect: () => openMemberDm(id, display),
                  children: t('room.memberDm'),
                })
              : null,
            pairTarget
              ? React.createElement(MenuItemButton, {
                  disabled: pairBusy !== null,
                  onSelect: () => void connectDirectly(pairTarget),
                  children: t('room.connectDirect'),
                })
              : null,
            manageable
              ? React.createElement(MenuItemButton, {
                  danger: true,
                  onSelect: () => void kick(id),
                  children: t('room.kick'),
                })
              : null,
          )
        : null,
    )
  }

  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
    room.migrated_to
      ? React.createElement(
          'div',
          { className: 'cw-archive-banner', style: { margin: 0 }, role: 'status' },
          t('room.migration.readOnlyHint'),
        )
      : null,
    room.archivedReason
      ? React.createElement(
          'div',
          {
            className: 'cw-archive-banner',
            style: { margin: 0 },
            role: 'status',
          },
          room.archivedReason === 'kicked'
            ? t('room.archivedSummary.kicked')
            : t('room.archivedSummary.left'),
        )
      : null,
    React.createElement(
      Field,
      { label: t('room.type'), hint: t(`room.kind.${roomKind}Hint`) },
      React.createElement(TextInput, {
        value: t(`room.kind.${roomKind}`),
        disabled: true,
      }),
    ),
    React.createElement(
      Field,
      { label: t('room.name') },
      React.createElement(TextInput, {
        value: name,
        disabled: readOnly,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value),
      }),
    ),
    React.createElement(
      Field,
      { label: t('room.description') },
      React.createElement(TextInput, {
        value: description,
        disabled: readOnly,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
          setDescription(event.target.value),
      }),
    ),
    room.kind === 'channel'
      ? React.createElement(
          React.Fragment,
          null,
          React.createElement(
            Field,
            { label: t('room.postPolicy') },
            React.createElement(Select, {
              value: postPolicy,
              ariaLabel: t('room.postPolicy'),
              size: 'sm',
              disabled: readOnly,
              onChange: (value) => setPostPolicy(value as 'all' | 'admins_only'),
              options: [
                { value: 'all', label: t('room.postPolicy.all') },
                { value: 'admins_only', label: t('room.postPolicy.adminsOnly') },
              ],
            }),
          ),
          React.createElement(SwitchControl, {
            label: t('room.allowComments'),
            checked: allowComments,
            disabled: readOnly,
            onChange: setAllowComments,
          }),
        )
      : null,
    React.createElement(
      Field,
      { label: t('room.memberList') },
      React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column' } },
        React.createElement(CheckboxControl, {
          checked: true,
          disabled: true,
          label: t('room.youInRoom', { role: roleTag(t, userRole) }),
          onChange: () => undefined,
        }),
        room.members.map(memberRow),
      ),
    ),
    dmTarget
      ? React.createElement(
          'section',
          { className: 'cw-dm-composer', 'aria-label': t('room.memberDm') },
          React.createElement(
            'div',
            { className: 'cw-dm-composer-title' },
            t('room.memberDmTitle', { name: dmTarget.name }),
          ),
          React.createElement(TextInput, {
            value: dmText,
            placeholder: t('room.memberDmPlaceholder'),
            autoFocus: true,
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDmText(event.target.value),
            onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void sendMemberDm()
              } else if (event.key === 'Escape') {
                setDmTarget(null)
              }
            },
          }),
          React.createElement(
            'div',
            { style: { display: 'flex', gap: 6 } },
            React.createElement(
              Button,
              {
                small: true,
                primary: true,
                disabled: dmBusy || !dmText.trim(),
                onClick: () => void sendMemberDm(),
              },
              dmBusy ? t('settings.saving') : t('room.memberDmSend'),
            ),
            React.createElement(
              Button,
              {
                small: true,
                variant: 'ghost',
                disabled: dmBusy,
                onClick: () => setDmTarget(null),
              },
              t('room.cancel'),
            ),
          ),
          dmNotice
            ? React.createElement(
                'div',
                { role: 'status', style: { color: colors.success, fontSize: 11 } },
                dmNotice,
              )
            : null,
        )
      : null,
    !readOnly
      ? React.createElement(
          Field,
          { label: t('room.invite.title'), hint: t(`room.invite.historyHint.${historyMode}`) },
          React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            React.createElement(Select, {
              value: inviteKey || '__none__',
              ariaLabel: t('room.invite.title'),
              size: 'sm',
              options: [
                { value: '__none__', label: t('room.invite.pick') },
                ...availableToInvite.map((member) => ({
                  value: member.key,
                  label: member.groupLabel
                    ? `${member.display_name} · ${member.groupLabel}`
                    : member.display_name,
                })),
              ],
              onChange: (value) => setInviteKey(value === '__none__' ? '' : value),
            }),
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
            React.createElement(
              Button,
              {
                small: true,
                disabled: !inviteKey || inviting,
                onClick: () => void invite(),
              },
              inviting ? t('settings.saving') : t('room.invite.action'),
            ),
          ),
        )
      : null,
    canManage && !readOnly
      ? React.createElement(
          Field,
          { label: t('room.announcement') },
          React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            React.createElement(TextInput, {
              value: announcement,
              placeholder: t('room.announcementPlaceholder'),
              onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                setAnnouncement(event.target.value),
            }),
            React.createElement(CheckboxControl, {
              label: t('room.announcementMentionAll'),
              checked: mentionAll,
              onChange: setMentionAll,
            }),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6 } },
              React.createElement(
                Button,
                {
                  small: true,
                  primary: true,
                  disabled: !announcement.trim() || announcementSaving,
                  onClick: () => void saveAnnouncement(),
                },
                t('settings.save'),
              ),
              room.announcement
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      variant: 'ghost',
                      disabled: announcementSaving,
                      onClick: () => void clearAnnouncement(),
                    },
                    t('room.announcementClear'),
                  )
                : null,
            ),
          ),
        )
      : room.announcement?.content
        ? React.createElement(
            Field,
            { label: t('room.announcement') },
            React.createElement(
              'div',
              { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.55 } },
              room.announcement.content,
            ),
          )
        : null,
    isOwner
      ? React.createElement(
          'section',
          {
            className: 'cw-card',
            style: { display: 'flex', flexDirection: 'column', gap: 4 },
          },
          React.createElement('strong', { style: { fontSize: 12 } }, t('room.features')),
          React.createElement(SwitchControl, {
            label: t('room.allowMemberDm'),
            description: t('room.allowMemberDmHint'),
            checked: room.allow_member_dm === true,
            disabled: readOnly,
            onChange: (next) => void featureSwitch({ allow_member_dm: next }),
          }),
          React.createElement(SwitchControl, {
            label: t('room.readReceipts'),
            description: t('room.readReceiptsHint'),
            checked: room.read_receipts_enabled === true,
            disabled: readOnly,
            onChange: (next) => void featureSwitch({ read_receipts_enabled: next }),
          }),
          React.createElement(
            Field,
            { label: t('room.analyticsVisibility'), hint: t('room.analyticsVisibilityHint') },
            React.createElement(Select, {
              value: room.analytics_visibility ?? 'owner_only',
              ariaLabel: t('room.analyticsVisibility'),
              size: 'sm',
              disabled: readOnly,
              options: [
                { value: 'owner_only', label: t('room.analyticsVisibility.ownerOnly') },
                { value: 'admins', label: t('room.analyticsVisibility.admins') },
              ],
              onChange: (value) => void featureSwitch({ analytics_visibility: value }),
            }),
          ),
        )
      : null,
    isOwner && !room.migrated_to && state.coworkers.length >= 2
      ? React.createElement(
          CollapsibleSection,
          {
            title: t('room.migration.sectionTitle'),
            description: t('room.migration.sectionHint'),
            defaultOpen: false,
          },
          coworker
            ? React.createElement(RoomMigrationWizard, {
                t,
                state,
                actions,
                lockedSourceCoworkerId: coworker.id,
                lockedRoomIds: [room.id],
              })
            : null,
        )
      : null,
    React.createElement(
      Field,
      { label: t('chat.notifications'), hint: t('chat.notificationsHint') },      React.createElement(Select, {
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
    analyticsVisible
      ? React.createElement(
          'section',
          {
            className: 'cw-card',
            style: { display: 'flex', flexDirection: 'column', gap: 8 },
          },
          React.createElement('strong', { style: { fontSize: 12 } }, t('room.analytics')),
          analyticsLoading
            ? React.createElement(
                'div',
                { style: { fontSize: 11, color: colors.labelSecondary } },
                t('common.loading'),
              )
            : analytics
              ? React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(
                    'div',
                    { style: { display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11 } },
                    React.createElement(
                      'span',
                      null,
                      `${t('room.analytics.messages')}: ${analytics.totals?.message_count ?? 0}`,
                    ),
                    React.createElement(
                      'span',
                      null,
                      `${t('room.analytics.activeMembers')}: ${analytics.top_members?.length ?? 0}`,
                    ),
                    React.createElement(
                      'span',
                      null,
                      `${t('room.analytics.reactions')}: ${analytics.totals?.reaction_count ?? 0}`,
                    ),
                  ),
                  React.createElement(
                    'div',
                    { style: { fontSize: 10, color: colors.labelTertiary } },
                    `${formatBytes(usedBytes)} / ${formatBytes(quotaBytes)}`,
                  ),
                  React.createElement(
                    'div',
                    {
                      className: 'cw-quota-bar',
                      role: 'progressbar',
                      'aria-valuemin': 0,
                      'aria-valuemax': 100,
                      'aria-valuenow': quotaPercent,
                    },
                    React.createElement('div', {
                      className: `cw-quota-bar-fill${quotaPercent > 80 ? ' is-warning' : ''}`,
                      style: { width: `${quotaPercent}%` },
                    }),
                  ),
                  React.createElement(
                    Button,
                    { small: true, disabled: readOnly, onClick: () => void pruneAttachments() },
                    t('room.pruneAttachments'),
                  ),
                )
              : React.createElement(
                  'div',
                  { style: { fontSize: 11, color: colors.labelSecondary } },
                  analyticsError ?? t('room.analyticsUnavailable'),
                ),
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
      { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
      React.createElement(
        Button,
        { small: true, primary: true, disabled: saving || deleting || readOnly, onClick: () => void save() },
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
          disabled: leaving || readOnly,
          onClick: () => setConfirmLeave(true),
        },
        t('room.leave'),
      ),
      confirmLeave
        ? React.createElement(
            'div',
            {
              role: 'alertdialog',
              'aria-label': t('room.leave'),
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                padding: 10,
                borderRadius: 8,
                border: `0.5px solid ${colors.borderStrong}`,
                fontSize: 12,
              },
            },
            React.createElement('div', null, t('room.leaveConfirm', { name: room.name })),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6 } },
              React.createElement(
                Button,
                { small: true, danger: true, disabled: leaving, onClick: () => void leave() },
                leaving ? t('settings.saving') : t('room.leave'),
              ),
              React.createElement(
                Button,
                { small: true, variant: 'ghost', onClick: () => setConfirmLeave(false) },
                t('room.cancel'),
              ),
            ),
          )
        : null,
      isOwner && !readOnly
        ? React.createElement(
            React.Fragment,
            null,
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
                      background:
                        'var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.06))',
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
          )
        : null,
    ),
  )
}
