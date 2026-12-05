import type { RoomBoardItemView } from '../../types.js'

export type BoardItemKind = 'info' | 'task'

/** Stateless info items have `status === null`; tasks carry a workflow state. */
export function boardItemKind(item: Pick<RoomBoardItemView, 'status'>): BoardItemKind {
  return item.status === null ? 'info' : 'task'
}
