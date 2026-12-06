import type {
  HumanRoomExtension,
  HumanRoomMessage,
  HumanRoomRole,
  HumanRoomView,
  ImCall,
} from '../../imViews.js'

export type Translate = (key: string, vars?: Record<string, string | number>) => string
export interface RoomPanelProps {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
}

export const managementAllowed = (role: HumanRoomRole): boolean =>
  role === 'admin' || role === 'owner'
export const settingsTabs = (role: HumanRoomRole): readonly ('personal' | 'management')[] =>
  managementAllowed(role) ? ['personal', 'management'] : ['personal']
export const quotePreview = (message: HumanRoomMessage, t: Translate): string =>
  message.recalled_at ? t('chat.recalledQuote') : message.content.slice(0, 180)
export const canWriteSlot = (role: HumanRoomRole, slot: HumanRoomExtension): boolean =>
  role === 'owner' ||
  slot.write_policy === 'members' ||
  (role === 'admin' && slot.write_policy === 'admins_only')
