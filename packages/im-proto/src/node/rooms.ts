/**
 * Thin aggregation entry for the room service, kept at its historical path so
 * relative imports continue to work. The implementation lives in `./rooms/`.
 */
export { RoomService as default, RoomService } from './rooms/messages.js'
export type { RoomInvite, RoomServiceOptions, SpaceLifecycleHooks } from './rooms/types.js'
export { roomActions } from './roomGovernance.js'
export { RoomError, memberId } from './roomState.js'
export type {
  RoomView,
  RoomMessage,
  SpaceChild,
  CreateActorRoom,
  ActorMember,
  RoomRecord,
  RoomInfo,
  RoomTag,
  RoomKind,
  MemberRole,
} from './roomState.js'
