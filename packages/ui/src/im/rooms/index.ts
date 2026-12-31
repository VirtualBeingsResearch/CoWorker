import roomsCss from './styles.module.css'

export { roomClass } from './classes.js'
export { useRoomDirectory } from './directory.js'
export { useRoomDateFormat } from './dateFormat.js'
export { useRoomNoticeExposure } from './noticeExposure.js'
export { Board } from './board.js'
export { DmAttachments, RoomAttachments } from './attachments.js'
export { Chat } from './chat.js'
export { CreateRoom, RoomDetail } from './detail.js'
export { DirectConversation } from './directConversation.js'
export { deleteConfirmKey, deleteLabelKey, leaveConfirmKey } from './confirmKeys.js'
export { EvictionNotice, useRetirementCountdown } from './eviction.js'
export { Inbox, InboxAudit, Invitation, SpaceAccessBanner } from './inbox.js'
export {
  INBOX_FILTERS,
  buildSystemInbox,
  historyIds,
  hostKeyFingerprint,
  inviteCountdown,
  inviterName,
  isTicketActive,
  relativeTime,
  shortNodeId,
  useInboxClock,
  type InboxCardKind,
  type InboxFilter,
  type InboxTicketView,
  type InviteCountdown,
  type SystemInboxItem,
} from './inboxModel.js'
export {
  eventTicket,
  projectInbox,
  retirementDeadline,
  spaceAccessChange,
  type ActiveInvite,
  type InboxEntry,
} from './inboxProjection.js'
export { RoomInfoPanel } from './infoPanel.js'
export {
  memberProfile,
  messageAuthor,
  rosterHidden,
  rosterMembers,
  rosterNames,
  type DirectRecipient,
  type MemberProfile,
  type ProfileSource,
} from './memberProfile.js'
export { MemberProfileButton, MemberProfileCard } from './memberProfileCard.js'
export { isForeground, useMessageExposure } from './messageExposure.js'
export { useReadCursor } from './readCursor.js'
export { ReadReceipts } from './receipts.js'
export {
  ROOM_DM_MAX_BYTES,
  allowsRoomDm,
  canOpenRoomDm,
  projectRoomDmThreads,
  roomDmKey,
  sameRoomDmScope,
  type RoomDmMessage,
  type RoomDmPreviews,
  type RoomDmRoom,
  type RoomDmScope,
} from './roomDm.js'
export { Extensions, RoomSettings } from './settings.js'
export { MemberList, SpaceOverview, Tags } from './space.js'
export { Timeline } from './timeline.js'
export { ChildSpaceBinding, CrossHostManagement } from './spaceManagement.js'
export {
  KINDS,
  keyOf,
  localizedOutcome,
  matchesTags,
  projectAttachments,
  succeeded,
  targetOf,
  type AcknowledgeInbox,
  type ActorMember,
  type AttachmentRef,
  type FormatDate,
  type HumanImMessage,
  type InboxRow,
  type MemberRole,
  type RoomAction,
  type RoomCall,
  type RoomData,
  type RoomExtension,
  type RoomInfo,
  type RoomInvite,
  type RoomKey,
  type RoomKind,
  type RoomMessage,
  type RoomOutcome,
  type RoomPeer,
  type RoomPolicies,
  type RoomsPanelProps,
  type RoomTag,
  type RoomTagView,
  type RoomTarget,
  type RoomTranslate,
  type RoomView,
  type SignedInviteTicket,
  type SpaceChild,
} from './types.js'
export {
  Check,
  ChoiceChecklist,
  Confirm,
  Feedback,
  Label,
  RoomSection,
  useOperation,
  useRoomScope,
} from './ui.js'

export const roomsScope = roomsCss.scope
