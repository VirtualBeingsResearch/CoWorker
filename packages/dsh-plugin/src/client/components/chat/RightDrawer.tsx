import * as React from 'react'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HumanRoomView, ImCall } from '../../imViews.js'
import { IconButton, colors } from '../ui.js'
import type { Translate } from './SpaceTagManager.js'
import { RoomMembersPanel } from './RoomMembersPanel.js'
import { RoomSettingsPanel } from './RoomSettingsPanel.js'
import { InviteMembersPanel } from './InviteMembersPanel.js'
import { BoardPanel } from './BoardPanel.js'
import { ExtensionSlotPanel } from './ExtensionSlotPanel.js'
import { RoomMigrationWizard } from '../migrationWizard.js'

export type DrawerMode = 'members' | 'settings' | 'invite' | 'board' | 'extension' | 'migration'
export function RightDrawer(props: {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
  mode: DrawerMode | null
  onClose: () => void
}): React.ReactElement | null {
  const { room, call, t, refresh, mode } = props
  if (!mode || (mode === 'migration' && room.role !== 'owner')) return null
  const titleKey: Record<DrawerMode, string> = {
    members: 'room.memberList',
    settings: 'room.settings',
    invite: 'room.invite.title',
    board: 'room.board',
    extension: 'room.extension.title',
    migration: 'room.migration.sectionTitle',
  }
  const content =
    mode === 'members' ? (
      <RoomMembersPanel room={room} call={call} t={t} refresh={refresh} />
    ) : mode === 'settings' ? (
      <RoomSettingsPanel room={room} call={call} t={t} refresh={refresh} />
    ) : mode === 'invite' ? (
      <InviteMembersPanel room={room} call={call} t={t} refresh={refresh} />
    ) : mode === 'board' ? (
      <BoardPanel room={room} call={call} t={t} refresh={refresh} />
    ) : mode === 'extension' ? (
      <ExtensionSlotPanel room={room} call={call} t={t} refresh={refresh} />
    ) : (
      <RoomMigrationWizard room={room} call={call} t={t} refresh={refresh} />
    )
  return (
    <aside className="cw-right-drawer" aria-label={t(titleKey[mode])}>
      <header className="cw-right-drawer-header">
        <strong className="cw-right-drawer-title">{t(titleKey[mode])}</strong>
        <IconButton title={t('common.close')} onClick={props.onClose}>
          <IconCloseOutlineRegular size={14} />
        </IconButton>
      </header>
      <div className="cw-right-drawer-body cw-scroll" style={{ background: colors.bg }}>
        {content}
      </div>
    </aside>
  )
}
