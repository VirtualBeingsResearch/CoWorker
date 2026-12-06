import * as React from 'react'
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconUserOutlineRegular,
  IconUsersOutlineRegular,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type { ChannelView, CoworkerUiState, RoomMemberInput, RoomView } from '../../types.js'
import {
  Badge,
  BellOffIcon,
  Button,
  ChannelIcon,
  CheckboxControl,
  Field,
  GuideIcon,
  IconButton,
  Select,
  SpaceIcon,
  StatusDot,
  SwitchControl,
  TextInput,
  colors,
} from '../ui.js'
import {
  availableAiMembers,
  channelKey,
  isMentioned,
  memberRole,
  notificationLevelOf,
  unreadOf,
  type AvailableRoomMember,
  type Translate,
} from './shared.js'
import { layoutRooms } from './spaces.js'
import { rowMenuEntries } from './rowMenu.js'

interface DirectEntry {
  coworkerId: string
  coworkerName: string
  status: string
  channel: ChannelView
}

interface RoomEntry {
  coworkerId: string
  coworkerName: string
  status: string
  channel: ChannelView
  room: RoomView | null
}

type RoomKind = 'group' | 'channel' | 'space'

function unreadPill(count: number): React.ReactElement {
  return React.createElement(
    'span',
    {
      style: {
        background: colors.danger,
        color: colors.brandFg,
        borderRadius: 999,
        minWidth: 16,
        height: 16,
        padding: '0 4px',
        fontSize: 10,
        lineHeight: '16px',
        textAlign: 'center',
        flex: '0 0 auto',
      },
    },
    count > 99 ? '99+' : count,
  )
}

function mentionPill(): React.ReactElement {
  return React.createElement(
    'span',
    {
      style: {
        background: colors.danger,
        color: colors.brandFg,
        borderRadius: 999,
        minWidth: 16,
        height: 16,
        padding: '0 4px',
        fontSize: 10,
        fontWeight: 700,
        lineHeight: '16px',
        textAlign: 'center',
        flex: '0 0 auto',
      },
    },
    '@',
  )
}

function quietDot(): React.ReactElement {
  return React.createElement('span', {
    'aria-hidden': true,
    style: {
      width: 6,
      height: 6,
      borderRadius: 999,
      background: colors.labelTertiary,
      flex: '0 0 auto',
      margin: '0 5px',
    },
  })
}

function MutedIndicator(): React.ReactElement {
  return React.createElement(
    'span',
    {
      title: 'muted',
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        color: colors.labelTertiary,
        flex: '0 0 auto',
      },
    },
    React.createElement(BellOffIcon, { size: 12 }),
  )
}

function archivedBadge(t: Translate, room: RoomView): React.ReactElement | null {
  if (!room.archivedReason) return null
  return React.createElement(
    Badge,
    { tone: 'warning' },
    room.archivedReason === 'kicked' ? t('room.archived.kicked') : t('room.archived.left'),
  )
}

function migratedBadge(t: Translate, room: RoomView): React.ReactElement | null {
  if (!room.migrated_to) return null
  return React.createElement(Badge, { tone: 'warning' }, t('room.migratedBadge'))
}

function roomBadges(t: Translate, room: RoomView): React.ReactElement {
  return React.createElement(React.Fragment, null, migratedBadge(t, room), archivedBadge(t, room))
}

/** Aggregated navigation across every teammate, DM, sprite, and room. */
export function Sidebar(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  /** Open a conversation first, then its room drawer (settings or invite). */
  onOpenRoomDrawer?: (coworkerId: string, channelId: string, mode: 'settings' | 'invite') => void
  /** Incremented by parent views (guide, onboarding, empty state) to open room creation. */
  createRoomSignal?: number
}): React.ReactElement {
  const { t, state, actions, createRoomSignal } = props
  const [creating, setCreating] = React.useState(false)
  const [roomName, setRoomName] = React.useState('')
  const [roomDescription, setRoomDescription] = React.useState('')
  const [roomKind, setRoomKind] = React.useState<RoomKind>('group')
  const [parentSpaceId, setParentSpaceId] = React.useState('')
  const [adminsOnly, setAdminsOnly] = React.useState(false)
  const [allowComments, setAllowComments] = React.useState(true)
  const [hostId, setHostId] = React.useState('')
  const [ownerKey, setOwnerKey] = React.useState('self')
  const [selectedKeys, setSelectedKeys] = React.useState<string[]>(['main'])
  const [submitting, setSubmitting] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [expandedSpaces, setExpandedSpaces] = React.useState<Record<string, boolean>>({})
  const [inviteBusy, setInviteBusy] = React.useState<string | null>(null)
  const [inviteError, setInviteError] = React.useState<string | null>(null)
  const [migrationBusy, setMigrationBusy] = React.useState<string | null>(null)
  const [migrationError, setMigrationError] = React.useState<string | null>(null)
  const [rowMenu, setRowMenu] = React.useState<{
    coworkerId: string
    channelId: string
    x: number
    y: number
    seq: number
  } | null>(null)
  const [aliasEditor, setAliasEditor] = React.useState<{
    coworkerId: string
    channelId: string
    label: string
    roomName: string
  } | null>(null)
  const [aliasDraft, setAliasDraft] = React.useState('')
  const [aliasSaving, setAliasSaving] = React.useState(false)
  const [aliasError, setAliasError] = React.useState<string | null>(null)
  const [roomPrompt, setRoomPrompt] = React.useState<{
    coworkerId: string
    channelId: string
    roomId: string
    kind: 'leave' | 'delete'
    name: string
  } | null>(null)
  const [roomActionBusy, setRoomActionBusy] = React.useState(false)
  const [roomActionError, setRoomActionError] = React.useState<string | null>(null)
  const [roomNotice, setRoomNotice] = React.useState<string | null>(null)
  const menuSeq = React.useRef(0)

  const defaultHostId = (): string => {
    const onlineRemote = state.coworkers.find(
      (coworker) => coworker.online && coworker.mode !== 'local',
    )
    return (
      onlineRemote?.id ??
      state.activeCoworkerId ??
      state.coworkers.find((coworker) => coworker.online)?.id ??
      state.coworkers[0]?.id ??
      ''
    )
  }

  const openCreate = (spaceId = ''): void => {
    const nextHost = defaultHostId()
    setHostId(nextHost)
    setOwnerKey('self')
    setSelectedKeys(['main'])
    setRoomName('')
    setRoomDescription('')
    setRoomKind('group')
    setParentSpaceId(spaceId)
    setAdminsOnly(false)
    setAllowComments(true)
    setFormError(null)
    setCreating(true)
  }

  React.useEffect(() => {
    if (!createRoomSignal) return
    if (state.coworkers.length === 0) return
    openCreate()
  }, [createRoomSignal])

  const directEntries: DirectEntry[] = []
  const roomEntries: RoomEntry[] = []
  for (const coworker of state.coworkers) {
    const detail = state.details[coworker.id]
    for (const channel of detail?.channels ?? []) {
      if (channel.kind === 'room') {
        roomEntries.push({
          coworkerId: coworker.id,
          coworkerName: coworker.displayName,
          status: coworker.status,
          channel,
          room: detail?.rooms.find((item) => `room:${item.id}` === channel.id) ?? null,
        })
      } else {
        directEntries.push({
          coworkerId: coworker.id,
          coworkerName: coworker.displayName,
          status: coworker.status,
          channel,
        })
      }
    }
  }

  const layout = layoutRooms(roomEntries.flatMap((entry) => (entry.room ? [entry.room] : [])))
  const spaces = layout.spaces.map((space) =>
    roomEntries.find((entry) => entry.room?.id === space.id)!,
  )
  const entryOfRoom = (room: RoomView): RoomEntry | undefined =>
    roomEntries.find((entry) => entry.room?.id === room.id)
  const childrenOf = (spaceId: string): RoomEntry[] =>
    (layout.childrenBySpace[spaceId] ?? [])
      .map(entryOfRoom)
      .filter((entry): entry is RoomEntry => entry !== undefined)
  const standaloneRooms = layout.standalone
    .map(entryOfRoom)
    .filter((entry): entry is RoomEntry => entry !== undefined)

  const directName = (entry: DirectEntry): string => {
    const channel = entry.channel
    const key = channelKey(entry.coworkerId, channel.id)
    const alias = channel.alias || state.channelAliases[key]
    if (alias) return alias
    if (channel.kind === 'main') {
      return channel.identityName || channel.defaultLabel || t('roles.main')
    }
    return channel.defaultLabel || channel.label || t('roles.main')
  }

  const roomNameOf = (entry: RoomEntry): string => {
    const key = channelKey(entry.coworkerId, entry.channel.id)
    return (
      entry.channel.alias ||
      state.channelAliases[key] ||
      entry.channel.defaultLabel ||
      entry.channel.label
    )
  }

  /**
   * Right-click options for one navigation row. The row itself stays a plain
   * button: this handler opens the shared DSH menu primitive at the pointer
   * (or at the row's bottom edge for keyboard gestures), exactly like the
   * shipped context menus.
   */
  const rowMenuTriggerProps = (
    coworkerId: string,
    channelId: string,
  ): {
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => void
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void
  } => ({
    onContextMenu: (event) => {
      event.preventDefault()
      event.stopPropagation()
      menuSeq.current += 1
      setRowMenu({
        coworkerId,
        channelId,
        x: event.clientX,
        y: event.clientY,
        seq: menuSeq.current,
      })
    },
    onKeyDown: (event) => {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      menuSeq.current += 1
      setRowMenu({
        coworkerId,
        channelId,
        x: rect.left,
        y: rect.bottom,
        seq: menuSeq.current,
      })
    },
  })

  /** A row's room, role, and alias inputs for menu labels and capability gates. */
  const channelContext = (
    coworkerId: string,
    channelId: string,
  ): { channel: ChannelView | null; room: RoomView | null } => {
    const detail = state.details[coworkerId]
    const channel = detail?.channels.find((item) => item.id === channelId) ?? null
    const room =
      channel?.kind === 'room'
        ? (detail?.rooms.find((item) => `room:${item.id}` === channel.id) ?? null)
        : null
    return { channel, room }
  }

  const roleOfRoom = (room: RoomView | null): 'owner' | 'admin' | 'member' => {
    const self = room?.members.find((member) => member['kind'] === 'user')
    return self ? memberRole(self) : 'owner'
  }

  const openAliasEditor = (coworkerId: string, channel: ChannelView, label: string): void => {
    const key = channelKey(coworkerId, channel.id)
    setAliasEditor({ coworkerId, channelId: channel.id, label, roomName: label })
    setAliasDraft(channel.alias || state.channelAliases[key] || '')
    setAliasError(null)
    setRoomNotice(null)
  }

  const saveAlias = async (): Promise<void> => {
    if (!aliasEditor || aliasSaving) return
    setAliasSaving(true)
    setAliasError(null)
    try {
      await actions.setChannelAlias(aliasEditor.coworkerId, aliasEditor.channelId, aliasDraft)
      setAliasEditor(null)
      setAliasDraft('')
    } catch (error) {
      setAliasError(error instanceof Error ? error.message : String(error))
    } finally {
      setAliasSaving(false)
    }
  }

  const runRoomPrompt = async (): Promise<void> => {
    if (!roomPrompt || roomActionBusy) return
    setRoomActionBusy(true)
    setRoomActionError(null)
    setRoomNotice(null)
    try {
      actions.selectConversation(roomPrompt.coworkerId, roomPrompt.channelId)
      const ok =
        roomPrompt.kind === 'leave'
          ? await actions.leaveRoom(roomPrompt.roomId)
          : await actions.deleteRoom(roomPrompt.roomId)
      if (!ok) throw new Error(t('common.error'))
      setRoomNotice(roomPrompt.kind === 'leave' ? t('room.left') : t('room.deleted'))
      setRoomPrompt(null)
    } catch (error) {
      setRoomActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setRoomActionBusy(false)
    }
  }

  /** Menu entries plus the dispatcher for one row. */
  const menuFor = (
    coworkerId: string,
    channelId: string,
  ): { items: MenuEntry[]; run: (id: string) => void } => {
    const { channel, room } = channelContext(coworkerId, channelId)
    const items: MenuEntry[] = []
    const run = (id: string): void => {
      if (!channel) return
      switch (id) {
        case 'open':
          actions.selectConversation(coworkerId, channelId)
          return
        case 'settings':
          props.onOpenRoomDrawer?.(coworkerId, channelId, 'settings')
          return
        case 'invite':
          props.onOpenRoomDrawer?.(coworkerId, channelId, 'invite')
          return
        case 'remark': {
          const key = channelKey(coworkerId, channelId)
          openAliasEditor(
            coworkerId,
            channel,
            room?.name ||
              channel.alias ||
              state.channelAliases[key] ||
              channel.defaultLabel ||
              channel.label ||
              t('nav.direct'),
          )
          return
        }
        case 'notify': {
          const level = notificationLevelOf(state, coworkerId, channelId)
          void actions
            .setChannelNotify(coworkerId, channelId, { level: level === 'off' ? 'all' : 'off' })
            .catch((error: unknown) =>
              setRoomActionError(error instanceof Error ? error.message : String(error)),
            )
          return
        }
        case 'read':
          actions.markRead(channelId, false, coworkerId)
          if (room) void actions.markRoomReadSeq(coworkerId, room.id).catch(() => undefined)
          return
        case 'leave':
          if (room) {
            setRoomPrompt({
              coworkerId,
              channelId,
              roomId: room.id,
              kind: 'leave',
              name: room.name,
            })
            setRoomActionError(null)
          }
          return
        case 'delete':
          if (room) {
            setRoomPrompt({
              coworkerId,
              channelId,
              roomId: room.id,
              kind: 'delete',
              name: room.name,
            })
            setRoomActionError(null)
          }
          return
        case 'space.toggle':
          if (room) {
            setExpandedSpaces((current) => ({ ...current, [room.id]: current[room.id] !== true }))
          }
          return
        case 'space.newRoom':
          if (room) openCreate(room.id)
          return
        default:
          return
      }
    }
    if (!channel) return { items, run }
    const entries = rowMenuEntries(t, {
      kind: room ? (room.kind === 'space' ? 'space' : 'room') : 'direct',
      active: state.activeCoworkerId === coworkerId && state.activeChannelId === channelId,
      level: notificationLevelOf(state, coworkerId, channelId),
      unread: unreadOf(state, coworkerId, channelId),
      role: roleOfRoom(room),
      archived: Boolean(room?.archivedReason),
      migrated: Boolean(room?.migrated_to),
      spaceOpen: room ? expandedSpaces[room.id] === true : false,
    })
    return { items: entries, run }
  }

  const rowMenuSpec = rowMenu ? menuFor(rowMenu.coworkerId, rowMenu.channelId) : null

  const rowActions = (
    coworkerId: string,
    channel: ChannelView,
    label: string,
    icon: React.ReactNode,
    sourceTag: string | null,
    status?: string,
    extra?: React.ReactNode,
    indent?: number,
  ): React.ReactElement => {
    const key = channelKey(coworkerId, channel.id)
    const level = notificationLevelOf(state, coworkerId, channel.id)
    const quiet = level !== 'all'
    const unread = unreadOf(state, coworkerId, channel.id)
    const mentioned = isMentioned(state, coworkerId, channel.id)
    const active = state.activeCoworkerId === coworkerId && state.activeChannelId === channel.id
    return React.createElement(
      Button,
      {
        key,
        variant: 'ghost',
        title: label,
        onClick: () => actions.selectConversation(coworkerId, channel.id),
        className: `cw-nav-row${active ? ' is-active' : ''}`,
        ...rowMenuTriggerProps(coworkerId, channel.id),
        style: {
          minHeight: 32,
          fontSize: 13,
          ...(indent ? { paddingLeft: 10 + indent } : {}),
        },
      },
      React.createElement('span', { className: 'cw-nav-icon' }, icon),
      status ? React.createElement(StatusDot, { status, title: t(`status.${status}`) }) : null,
      React.createElement(
        'span',
        {
          style: {
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
        label,
      ),
      extra ?? null,
      sourceTag
        ? React.createElement(
            'span',
            {
              style: {
                maxWidth: 74,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: 10,
                color: colors.labelTertiary,
                flex: '0 0 auto',
              },
            },
            sourceTag,
          )
        : null,
      quiet ? React.createElement(MutedIndicator, null) : null,
      level === 'off'
        ? null
        : level === 'mentions'
          ? unread > 0
            ? mentioned
              ? mentionPill()
              : quietDot()
            : null
          : unread > 0
            ? unreadPill(unread)
            : null,
    )
  }

  const roomRow = (entry: RoomEntry, indent?: number): React.ReactElement => {
    const icon =
      entry.room?.kind === 'channel'
        ? React.createElement(ChannelIcon, { size: 15 })
        : React.createElement(IconUsersOutlineRegular, { size: 15 })
    return rowActions(
      entry.coworkerId,
      entry.channel,
      roomNameOf(entry),
      icon,
      state.coworkers.length > 1 ? entry.coworkerName : null,
      undefined,
      entry.room ? roomBadges(t, entry.room) : null,
      indent,
    )
  }

  const hostCoworker = state.coworkers.find((coworker) => coworker.id === hostId) ?? null
  const aiMembers: AvailableRoomMember[] = hostId ? availableAiMembers(t, state, hostId) : []
  const ownerCandidates = aiMembers.filter((member) => !member.federated)
  const participantId = hostCoworker?.participantId ?? null
  const profileName = state.userProfile.name.trim()

  const toggleSelected = (key: string, next: boolean): void => {
    setSelectedKeys((current) =>
      next ? [...new Set([...current, key])] : current.filter((item) => item !== key),
    )
  }

  const changeOwner = (key: string): void => {
    setOwnerKey(key)
    if (key !== 'self') {
      setSelectedKeys((current) => [...new Set([...current, key])])
    }
  }

  const changeHost = (nextId: string): void => {
    setHostId(nextId)
    setOwnerKey('self')
    setSelectedKeys(['main'])
  }

  const submitRoom = async (): Promise<void> => {
    if (!hostId || !roomName.trim() || submitting) return
    setSubmitting(true)
    setFormError(null)
    try {
      const selected = new Set(selectedKeys)
      if (ownerKey !== 'self') selected.add(ownerKey)
      const chosen = aiMembers.filter((member) => selected.has(member.key))
      const members: RoomMemberInput[] = [
        {
          id: 'user',
          kind: 'user',
          role: ownerKey === 'self' ? 'owner' : 'admin',
          ...(profileName ? { display_name: profileName } : {}),
          ...(participantId ? { participant_id: participantId } : {}),
        },
        ...chosen.map((member) => ({
          id: member.id,
          kind: member.kind,
          display_name: member.display_name,
          role: member.key === ownerKey ? ('owner' as const) : ('member' as const),
          ...(member.participant_id ? { participant_id: member.participant_id } : {}),
          ...(member.node_id ? { node_id: member.node_id } : {}),
          ...(member.remote_actor ? { remote_actor: member.remote_actor } : {}),
        })),
      ]
      const created = await actions.createRoom({
        coworkerId: hostId,
        name: roomName.trim(),
        ...(roomDescription.trim() ? { description: roomDescription.trim() } : {}),
        kind: roomKind,
        ...(roomKind !== 'space' && parentSpaceId ? { spaceId: parentSpaceId } : {}),
        ...(roomKind === 'channel'
          ? {
              channelPostPolicy: adminsOnly ? ('admins_only' as const) : ('all' as const),
              allowComments,
            }
          : {}),
        members,
        // Agents own their attention; the room creator never dictates it.
        defaultUnmentionedPolicy: 'member_modes',
      })
      if (!created) throw new Error(t('common.error'))
      setCreating(false)
      setRoomName('')
      setRoomDescription('')
      setRoomKind('group')
      setParentSpaceId('')
      setAdminsOnly(false)
      setAllowComments(true)
      setSelectedKeys(['main'])
      setOwnerKey('self')
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const respondInvite = async (
    coworkerId: string,
    inviteId: string,
    action: 'accept' | 'decline',
  ): Promise<void> => {
    const key = `${coworkerId}::${inviteId}`
    if (inviteBusy) return
    setInviteBusy(key)
    setInviteError(null)
    try {
      if (action === 'accept') await actions.acceptInvite(coworkerId, inviteId)
      else await actions.declineInvite(coworkerId, inviteId)
    } catch (error) {
      setInviteError(error instanceof Error ? error.message : String(error))
    } finally {
      setInviteBusy(null)
    }
  }

  const respondMigration = async (
    coworkerId: string,
    requestId: string,
    action: 'accept' | 'decline',
  ): Promise<void> => {
    const key = `${coworkerId}::${requestId}`
    if (migrationBusy) return
    setMigrationBusy(key)
    setMigrationError(null)
    try {
      if (action === 'accept') await actions.acceptMigrationRequest(coworkerId, requestId)
      else await actions.declineMigrationRequest(coworkerId, requestId)
    } catch (error) {
      setMigrationError(error instanceof Error ? error.message : String(error))
    } finally {
      setMigrationBusy(null)
    }
  }

  const memberGroups = (() => {
    const order: string[] = []
    const groups = new Map<
      string,
      { label: string; federated: boolean; directPaired: boolean; members: AvailableRoomMember[] }
    >()
    for (const member of aiMembers) {
      const label = member.groupLabel || t('room.localMembers')
      const group = groups.get(label) ?? {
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
      if (!groups.has(label)) order.push(label)
      groups.set(label, group)
    }
    return order.map((label) => groups.get(label)!)
  })()

  const memberCheckbox = (member: AvailableRoomMember): React.ReactElement =>
    React.createElement(CheckboxControl, {
      key: member.key,
      checked: selectedKeys.includes(member.key) || ownerKey === member.key,
      disabled: ownerKey === member.key,
      label: member.display_name,
      onChange: (next: boolean) => toggleSelected(member.key, next),
    })

  const sectionLabel = (text: string): React.ReactElement =>
    React.createElement(
      'div',
      {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          padding: '6px 2px 2px',
          fontSize: 10,
          textTransform: 'uppercase',
          letterSpacing: 0.4,
          color: colors.labelSecondary,
        },
      },
      text,
    )

  const renderSpace = (entry: RoomEntry): React.ReactElement => {
    const roomId = entry.room?.id ?? entry.channel.id
    const open = expandedSpaces[roomId] === true
    const childEntries = childrenOf(roomId)
    return React.createElement(
      React.Fragment,
      { key: `space-${entry.coworkerId}-${roomId}` },
      Button({
        variant: 'ghost',
        className: 'cw-nav-row',
        onClick: () => setExpandedSpaces((current) => ({ ...current, [roomId]: !open })),
        style: { minHeight: 32, fontSize: 13 },
        'aria-expanded': open,
        ...rowMenuTriggerProps(entry.coworkerId, entry.channel.id),
        children: [
          React.createElement(
            'span',
            { className: 'cw-nav-icon' },
            React.createElement(SpaceIcon, { size: 15 }),
          ),
          React.createElement(
            'span',
            {
              style: {
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            roomNameOf(entry),
          ),
          archivedBadge(t, entry.room ?? { id: roomId, name: '', description: '', members: [] }),
          migratedBadge(t, entry.room ?? { id: roomId, name: '', description: '', members: [] }),
          open
            ? React.createElement(IconChevronDownOutlineRegular, { size: 13 })
            : React.createElement(IconChevronRightOutlineRegular, { size: 13 }),
        ],
      }),
      open && childEntries.length === 0
        ? React.createElement(
            'div',
            { style: { fontSize: 11, color: colors.labelSecondary, padding: '2px 12px 4px 22px' } },
            t('room.spaceEmpty'),
          )
        : open
          ? childEntries.map((child) => roomRow(child, 18))
          : null,
    )
  }

  return React.createElement(
    'nav',
    {
      style: {
        width: 248,
        flex: '0 0 248px',
        borderRight: `0.5px solid ${colors.borderStrong}`,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        boxSizing: 'border-box',
        background: colors.sidebarBg,
        fontFamily: 'var(--dsw-font-family)',
      },
    },
    React.createElement(
      'div',
      {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '10px 10px 6px',
          flex: '0 0 auto',
        },
      },
      React.createElement(
        'strong',
        { style: { fontSize: 13, flex: 1, minWidth: 0 } },
        t('panel.title'),
      ),
      React.createElement(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            fontSize: 10,
            color: colors.labelSecondary,
            background: colors.bgSoft,
            borderRadius: 999,
            padding: '2px 6px',
            whiteSpace: 'nowrap',
          },
        },
        React.createElement(StatusDot, {
          status: state.onlineCount > 0 ? 'online' : 'offline',
        }),
        t('chat.onlineCount', { online: state.onlineCount, total: state.coworkers.length }),
      ),
      React.createElement(
        IconButton,
        { title: t('common.refresh'), onClick: () => void actions.loadBaseline() },
        React.createElement(IconRefreshOutlineRegular, { size: 14 }),
      ),
    ),
    React.createElement(
      'div',
      {
        className: 'cw-scroll',
        style: {
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          padding: '0 8px 8px',
        },
      },
      sectionLabel(t('nav.direct')),
      state.coworkers.length === 0
        ? React.createElement(
            'div',
            { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.5, padding: 4 } },
            t('nav.empty'),
          )
        : directEntries.map((entry) => {
            const icon =
              entry.channel.kind === 'sprite'
                ? React.createElement(IconSparkleRegular, { size: 15 })
                : React.createElement(IconUserOutlineRegular, { size: 15 })
            return rowActions(
              entry.coworkerId,
              entry.channel,
              directName(entry),
              icon,
              state.coworkers.length > 1 ? entry.coworkerName : null,
              entry.status,
            )
          }),
      React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            marginTop: 6,
            padding: '4px 2px 2px',
          },
        },
        React.createElement(
          'div',
          {
            style: {
              flex: 1,
              fontSize: 10,
              textTransform: 'uppercase',
              letterSpacing: 0.4,
              color: colors.labelSecondary,
            },
          },
          t('nav.rooms'),
        ),
        React.createElement(
          IconButton,
          { title: t('nav.newRoom'), onClick: () => openCreate() },
          React.createElement(IconPlusOutlineRegular, { size: 14 }),
        ),
      ),
      state.pendingInvites.length > 0
        ? React.createElement(
            React.Fragment,
            null,
            sectionLabel(t('invite.pendingSection')),
            state.pendingInvites.map((entry) => {
              const inviteKey = `${entry.coworkerId}::${entry.invite.invite_id}`
              const busy = inviteBusy === inviteKey
              return React.createElement(
                'div',
                { key: inviteKey, className: 'cw-invite-card' },
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-title' },
                  entry.invite.room_name || entry.invite.room_id,
                ),
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-meta' },
                  t('invite.from', {
                    name:
                      entry.invite.inviter_name ||
                      entry.invite.inviter_node_id ||
                      entry.invite.host_node_id,
                  }),
                ),
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-meta' },
                  t('invite.receiver', { name: entry.coworkerName }),
                ),
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-actions' },
                  React.createElement(
                    Button,
                    {
                      small: true,
                      primary: true,
                      disabled: busy,
                      onClick: () =>
                        void respondInvite(entry.coworkerId, entry.invite.invite_id, 'accept'),
                    },
                    t('invite.accept'),
                  ),
                  React.createElement(
                    Button,
                    {
                      small: true,
                      variant: 'ghost',
                      disabled: busy,
                      onClick: () =>
                        void respondInvite(entry.coworkerId, entry.invite.invite_id, 'decline'),
                    },
                    t('invite.decline'),
                  ),
                ),
              )
            }),
            inviteError
              ? React.createElement(
                  'div',
                  {
                    role: 'alert',
                    style: { color: colors.danger, fontSize: 11, padding: '0 2px' },
                  },
                  inviteError,
                )
              : null,
          )
        : null,
      state.pendingMigrationRequests.length > 0
        ? React.createElement(
            React.Fragment,
            null,
            sectionLabel(t('migration.pendingSection')),
            state.pendingMigrationRequests.map((entry) => {
              const requestKey = `${entry.coworkerId}::${entry.request.request_id}`
              const busy = migrationBusy === requestKey
              const newHost = entry.request.new_host_name || entry.request.new_host_node_id
              return React.createElement(
                'div',
                { key: requestKey, className: 'cw-invite-card' },
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-title' },
                  entry.request.room_name || entry.request.room_id,
                ),
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-meta' },
                  t('migration.request.route', {
                    oldHost: entry.request.old_host_node_id,
                    newHost,
                    newNode: entry.request.new_host_node_id,
                  }),
                ),
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-meta' },
                  t('migration.request.from', {
                    name: entry.request.requester_name || entry.coworkerName,
                  }),
                ),
                React.createElement(
                  'div',
                  { className: 'cw-invite-card-actions' },
                  React.createElement(
                    Button,
                    {
                      small: true,
                      primary: true,
                      disabled: busy,
                      onClick: () =>
                        void respondMigration(entry.coworkerId, entry.request.request_id, 'accept'),
                    },
                    t('migration.accept'),
                  ),
                  React.createElement(
                    Button,
                    {
                      small: true,
                      variant: 'ghost',
                      disabled: busy,
                      onClick: () =>
                        void respondMigration(
                          entry.coworkerId,
                          entry.request.request_id,
                          'decline',
                        ),
                    },
                    t('migration.decline'),
                  ),
                ),
              )
            }),
            migrationError
              ? React.createElement(
                  'div',
                  {
                    role: 'alert',
                    style: { color: colors.danger, fontSize: 11, padding: '0 2px' },
                  },
                  migrationError,
                )
              : null,
          )
        : null,
      // Spaces only appear when at least one exists, so a new installation
      // keeps the exact flat Phase 1A room list.
      spaces.length === 0
        ? roomEntries.length === 0
          ? React.createElement(
              'div',
              { style: { fontSize: 11, color: colors.labelSecondary, padding: '2px 4px' } },
              t('room.empty'),
            )
          : roomEntries.map((entry) => roomRow(entry))
        : React.createElement(
            React.Fragment,
            null,
            sectionLabel(t('nav.spaces')),
            spaces.map(renderSpace),
            standaloneRooms.length > 0 ? sectionLabel(t('nav.groups')) : null,
            standaloneRooms.map((entry) => roomRow(entry)),
          ),
      aliasEditor
        ? React.createElement(
            'section',
            {
              className: 'cw-card',
              style: {
                marginTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                padding: 10,
              },
            },
            React.createElement(
              'div',
              { style: { fontSize: 12, fontWeight: 600 } },
              `${t('chat.editRemark')} · ${aliasEditor.roomName}`,
            ),
            React.createElement(
              Field,
              { label: t('chat.editRemark') },
              React.createElement(TextInput, {
                value: aliasDraft,
                placeholder: t('chat.remarkPlaceholder'),
                autoFocus: true,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setAliasDraft(event.target.value),
                onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void saveAlias()
                  } else if (event.key === 'Escape') {
                    setAliasEditor(null)
                    setAliasDraft('')
                    setAliasError(null)
                  }
                },
              }),
            ),
            aliasError
              ? React.createElement(
                  'div',
                  { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
                  aliasError,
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
                  disabled: aliasSaving,
                  onClick: () => void saveAlias(),
                },
                aliasSaving ? t('settings.saving') : t('settings.save'),
              ),
              React.createElement(
                Button,
                {
                  small: true,
                  variant: 'ghost',
                  onClick: () => {
                    setAliasEditor(null)
                    setAliasDraft('')
                    setAliasError(null)
                  },
                },
                t('room.cancel'),
              ),
            ),
          )
        : null,
      roomPrompt
        ? React.createElement(
            'section',
            {
              className: 'cw-card',
              role: 'alertdialog',
              'aria-label': roomPrompt.kind === 'leave' ? t('room.leave') : t('room.delete'),
              style: {
                marginTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                padding: 10,
                ...(roomPrompt.kind === 'delete' ? { borderColor: colors.danger } : {}),
              },
            },
            React.createElement(
              'div',
              { style: { fontSize: 12, lineHeight: 1.5 } },
              roomPrompt.kind === 'leave'
                ? t('room.leaveConfirm', { name: roomPrompt.name })
                : t('room.deleteConfirm', { name: roomPrompt.name }),
            ),
            roomActionError
              ? React.createElement(
                  'div',
                  { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
                  roomActionError,
                )
              : null,
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6 } },
              React.createElement(
                Button,
                {
                  small: true,
                  danger: true,
                  disabled: roomActionBusy,
                  onClick: () => void runRoomPrompt(),
                },
                roomActionBusy
                  ? t('settings.saving')
                  : roomPrompt.kind === 'leave'
                    ? t('room.leave')
                    : t('room.delete'),
              ),
              React.createElement(
                Button,
                {
                  small: true,
                  variant: 'ghost',
                  disabled: roomActionBusy,
                  onClick: () => {
                    setRoomPrompt(null)
                    setRoomActionError(null)
                  },
                },
                t('room.cancel'),
              ),
            ),
          )
        : null,
      roomActionError && !roomPrompt
        ? React.createElement(
            'div',
            { role: 'alert', style: { color: colors.danger, fontSize: 11, padding: '4px 2px' } },
            roomActionError,
          )
        : null,
      roomNotice && !roomPrompt
        ? React.createElement(
            'div',
            { role: 'status', style: { color: colors.success, fontSize: 11, padding: '4px 2px' } },
            roomNotice,
          )
        : null,
      creating
        ? React.createElement(
            'section',
            {
              className: 'cw-card',
              style: {
                marginTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                padding: 10,
              },
            },
            React.createElement(
              'div',
              { style: { fontSize: 12, fontWeight: 600 } },
              t('room.create'),
            ),
            React.createElement(
              Field,
              { label: t('room.type'), hint: t(`room.kind.${roomKind}Hint`) },
              React.createElement(Select, {
                value: roomKind,
                ariaLabel: t('room.type'),
                size: 'sm',
                onChange: (value) => {
                  const nextKind = value as RoomKind
                  setRoomKind(nextKind)
                  if (nextKind === 'channel') {
                    setAdminsOnly(true)
                    setAllowComments(true)
                  } else if (nextKind === 'group') {
                    setAdminsOnly(false)
                  }
                },
                options: [
                  { value: 'group', label: t('room.kind.group') },
                  { value: 'channel', label: t('room.kind.channel') },
                  { value: 'space', label: t('room.kind.space') },
                ],
              }),
            ),
            spaces.length > 0 && roomKind !== 'space'
              ? React.createElement(
                  Field,
                  { label: t('room.parentSpace') },
                  React.createElement(Select, {
                    value: parentSpaceId || '__none__',
                    ariaLabel: t('room.parentSpace'),
                    size: 'sm',
                    onChange: (value) => setParentSpaceId(value === '__none__' ? '' : value),
                    options: [
                      { value: '__none__', label: t('room.standalone') },
                      ...spaces.map((space) => ({
                        value: space.room?.id ?? '',
                        label: roomNameOf(space),
                      })),
                    ],
                  }),
                )
              : null,
            roomKind === 'channel'
              ? React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(SwitchControl, {
                    label: t('room.postPolicyAdminsOnly'),
                    checked: adminsOnly,
                    onChange: setAdminsOnly,
                  }),
                  React.createElement(SwitchControl, {
                    label: t('room.allowComments'),
                    checked: allowComments,
                    onChange: setAllowComments,
                  }),
                )
              : null,
            React.createElement(
              Field,
              { label: t('room.name') },
              React.createElement(TextInput, {
                value: roomName,
                placeholder: t('room.name'),
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setRoomName(event.target.value),
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.description') },
              React.createElement(TextInput, {
                value: roomDescription,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setRoomDescription(event.target.value),
              }),
            ),
            state.coworkers.length > 1
              ? React.createElement(
                  Field,
                  { label: t('room.hostNode') },
                  React.createElement(Select, {
                    value: hostId,
                    ariaLabel: t('room.hostNode'),
                    size: 'sm',
                    onChange: changeHost,
                    options: state.coworkers.map((coworker) => ({
                      value: coworker.id,
                      label: `${coworker.displayName} · ${t(`status.${coworker.status}`)}`,
                    })),
                  }),
                )
              : null,
            React.createElement(
              Field,
              { label: t('room.owner'), hint: t('room.ownerRoleHint') },
              React.createElement(Select, {
                value: ownerKey,
                ariaLabel: t('room.owner'),
                size: 'sm',
                onChange: changeOwner,
                options: [
                  { value: 'self', label: t('room.ownerSelf') },
                  ...ownerCandidates.map((member) => ({
                    value: member.key,
                    label: member.display_name,
                  })),
                ],
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.memberList') },
              React.createElement(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                React.createElement(CheckboxControl, {
                  checked: true,
                  disabled: true,
                  label: `${profileName || t('roles.user')} · ${roleTagFor(
                    t,
                    ownerKey === 'self' ? 'owner' : 'admin',
                  )}`,
                  onChange: () => undefined,
                }),
                aiMembers.length === 0
                  ? React.createElement(
                      'span',
                      { style: { fontSize: 11, color: colors.labelSecondary } },
                      t('room.noMembers'),
                    )
                  : memberGroups.map((group) =>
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
                        group.members.map(memberCheckbox),
                      ),
                    ),
              ),
            ),
            formError
              ? React.createElement(
                  'div',
                  { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
                  formError,
                )
              : null,
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6, marginTop: 2 } },
              React.createElement(
                Button,
                {
                  small: true,
                  primary: true,
                  disabled: !roomName.trim() || submitting,
                  onClick: () => void submitRoom(),
                },
                t('room.createAction'),
              ),
              React.createElement(
                Button,
                { small: true, variant: 'ghost', onClick: () => setCreating(false) },
                t('room.cancel'),
              ),
            ),
          )
        : null,
    ),
    rowMenu && rowMenuSpec
      ? React.createElement(Menu, {
          key: `cw-row-menu-${rowMenu.seq}`,
          open: true,
          contextual: true,
          autoFocus: true,
          portal: true,
          anchor: null,
          anchorPoint: { x: rowMenu.x, y: rowMenu.y },
          items: rowMenuSpec.items,
          onClose: () => setRowMenu(null),
          onSelect: (id: string) => {
            const run = rowMenuSpec.run
            setRowMenu(null)
            run(id)
          },
        })
      : null,
    React.createElement(
      'div',
      {
        style: {
          flex: '0 0 auto',
          padding: 8,
          borderTop: `0.5px solid ${colors.border}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
        },
      },
      React.createElement(
        Button,
        {
          variant: 'ghost',
          className: `cw-nav-row${state.view === 'guide' ? ' is-active' : ''}`,
          onClick: () => actions.setView('guide'),
        },
        React.createElement(
          'span',
          { className: 'cw-nav-icon' },
          React.createElement(GuideIcon, { size: 15 }),
        ),
        t('guide.open'),
      ),
      React.createElement(
        Button,
        {
          variant: 'ghost',
          className: `cw-nav-row${state.view === 'settings' ? ' is-active' : ''}`,
          onClick: () => actions.setView('settings'),
        },
        React.createElement(
          'span',
          { className: 'cw-nav-icon' },
          React.createElement(IconSettingsOutlineRegular, { size: 15 }),
        ),
        t('settings.openCoworker'),
      ),
    ),
  )
}

function roleTagFor(t: Translate, role: 'owner' | 'admin' | 'member'): string {
  return t(`room.role.${role}`)
}
