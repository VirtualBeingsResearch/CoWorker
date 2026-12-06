import type { CoworkerUiState } from '../../types.js'

export type ChecklistItemId = 'profile' | 'coworker' | 'room' | 'federation'

export interface ChecklistItemStatus {
  id: ChecklistItemId
  done: boolean
  optional?: boolean
}

/** Derive live getting-started progress directly from the current workbench snapshot. */
export function computeChecklistStatus(state: CoworkerUiState): ChecklistItemStatus[] {
  const hasProfile = (state.userProfile?.name ?? '').trim().length > 0
  const hasOnlineCoworker = (state.coworkers ?? []).some((coworker) => coworker.online)
  const hasRoom = (state.imRooms ?? []).length > 0
  const hasMultiNode = (state.imPeers ?? []).some((peer) => peer.enabled !== false)

  return [
    { id: 'profile', done: hasProfile },
    { id: 'coworker', done: hasOnlineCoworker },
    { id: 'room', done: hasRoom },
    { id: 'federation', done: hasMultiNode, optional: true },
  ]
}
