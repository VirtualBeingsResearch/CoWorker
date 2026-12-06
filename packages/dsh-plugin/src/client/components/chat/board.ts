export type BoardItemKind = 'info' | 'task'
export function boardItemKind(item: { status?: unknown | null }): BoardItemKind {
  return item.status == null ? 'info' : 'task'
}
