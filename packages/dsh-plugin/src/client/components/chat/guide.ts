import type { CoworkerUiState } from '../../types.js'

export type ChecklistItemId = 'profile' | 'coworker' | 'room' | 'federation'

export interface ChecklistItemStatus {
  id: ChecklistItemId
  done: boolean
  optional?: boolean
}

/** Derive live getting-started progress directly from the current workbench snapshot. */
export function computeChecklistStatus(state: CoworkerUiState): ChecklistItemStatus[] {
  const hasProfile = state.userProfile.name.trim().length > 0
  const hasOnlineCoworker = state.coworkers.some((coworker) => coworker.online)
  const hasRoom = Object.values(state.details).some((detail) =>
    detail.rooms.some((room) => !room.archivedReason),
  )
  const hasTrustedPeer = Object.values(state.peersByCoworker).some((entry) =>
    entry.peers.some((peer) => peer.enabled),
  )
  const hasMultiNode = state.coworkers.length >= 2 && hasTrustedPeer

  return [
    { id: 'profile', done: hasProfile },
    { id: 'coworker', done: hasOnlineCoworker },
    { id: 'room', done: hasRoom },
    { id: 'federation', done: hasMultiNode, optional: true },
  ]
}
