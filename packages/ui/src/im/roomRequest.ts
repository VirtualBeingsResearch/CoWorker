/*
 * The chat the collaboration space's page asked the conversation panel to
 * show, by its address.
 *
 * It is kept outside both panels. The page that asks is in one main panel
 * and the chats are shown in another, which is opened for the asking — and
 * is mounted, or mounted again, only once it is open. So the asking stands
 * here until the panel that can answer it reads it.
 */

/** The id of the room a chat's address names — `obj:im:<space_id>:<room_id>` — and nothing for any other address. */
export const roomIn = (uri: string): string | undefined => {
  const matched = /^obj:im:([^:@/]+):([^:@/]+)$/.exec(uri.trim())
  return matched?.[2]
}

let asked: string | undefined
const listeners = new Set<() => void>()

const tell = (): void => {
  for (const listener of [...listeners]) listener()
}

/** Asks for a chat to be shown, by the id of its room. Asked again before it is shown, the last asking stands. */
export const askForRoom = (roomId: string): void => {
  asked = roomId
  tell()
}

/** The room asked for and not yet shown. */
export const askedRoom = (): string | undefined => asked

/** Says the asking was answered — the chat was shown, or is not on this node. */
export const answeredRoom = (): void => {
  asked = undefined
  tell()
}

export const subscribeToRoom = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * What the collaboration space's page calls to show a chat in the conversation
 * panel: the room is asked for by its address, and the panel is opened — it
 * shows the room itself as soon as it is up and has read the node's rooms.
 */
export const roomOpener =
  (openPanel: () => void) =>
  (uri: string): void => {
    const roomId = roomIn(uri)
    // An address that names no room of a Space asks for nothing: no panel is opened to show nothing.
    if (roomId === undefined) return
    askForRoom(roomId)
    openPanel()
  }
