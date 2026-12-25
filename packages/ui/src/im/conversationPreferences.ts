export type ConversationPreference = {
  alias?: string
  pinned: boolean
  muted: boolean
  /**
   * The latest message id seen when the private chat was deleted locally. The
   * chat stays hidden while it has no message or that same message, and a
   * newer message brings it back into the list.
   */
  hiddenMessageId?: string
}

export type ConversationPreferences = ReadonlyMap<string, Readonly<ConversationPreference>>

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>
const defaults: Readonly<ConversationPreference> = { pinned: false, muted: false }

function conversationKind(key: string): 'dm' | 'room' | undefined {
  try {
    const parts: unknown = JSON.parse(key)
    if (!Array.isArray(parts) || !parts.every((part) => typeof part === 'string' && part)) return
    if (JSON.stringify(parts) !== key) return
    if (parts[0] === 'dm' && parts.length === 3) return 'dm'
    if (parts[0] === 'room-dm' && parts.length === 5) return 'dm'
    if (parts[0] === 'room' && parts.length === 2) return 'room'
  } catch {
    // Unrecognized cache keys do not correspond to conversation rows.
  }
}

function normalize(value: unknown, kind: 'dm' | 'room'): ConversationPreference {
  if (!value || typeof value !== 'object') return { ...defaults }
  const alias =
    kind === 'dm' && 'alias' in value && typeof value.alias === 'string' ? value.alias.trim() : ''
  const hiddenMessageId =
    kind === 'dm' && 'hiddenMessageId' in value && typeof value.hiddenMessageId === 'string'
      ? value.hiddenMessageId
      : undefined
  return {
    ...(alias ? { alias } : {}),
    ...(hiddenMessageId === undefined ? {} : { hiddenMessageId }),
    pinned: 'pinned' in value && value.pinned === true,
    muted: 'muted' in value && value.muted === true,
  }
}

function hasPreference({ alias, pinned, muted, hiddenMessageId }: ConversationPreference): boolean {
  return Boolean(alias || pinned || muted) || hiddenMessageId !== undefined
}

function readPreferences(
  storage: PreferenceStorage | undefined,
  storageKey: string,
): ConversationPreferences {
  const preferences = new Map<string, ConversationPreference>()
  try {
    const values: unknown = JSON.parse(storage?.getItem(storageKey) ?? '[]')
    if (!Array.isArray(values)) return preferences
    for (const entry of values) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
      const [key, value] = entry
      const kind = conversationKind(key)
      if (!kind) continue
      const preference = normalize(value, kind)
      if (hasPreference(preference)) preferences.set(key, preference)
    }
  } catch {
    // Unavailable or corrupt storage starts with the default preferences.
  }
  return preferences
}

export function createConversationPreferenceStore(nodeId: string, storage?: PreferenceStorage) {
  const storageKey = `coworker-im:conversation-preferences:v1:${nodeId}`
  let preferences = readPreferences(storage, storageKey)
  const listeners = new Set<() => void>()

  function update(key: string, patch: Partial<ConversationPreference>) {
    const kind = conversationKind(key)
    if (!kind) return
    const current = preferences.get(key) ?? defaults
    const next = normalize({ ...current, ...patch }, kind)
    if (
      current.alias === next.alias &&
      current.pinned === next.pinned &&
      current.muted === next.muted &&
      current.hiddenMessageId === next.hiddenMessageId
    )
      return

    const updated = new Map(preferences)
    if (hasPreference(next)) updated.set(key, next)
    else updated.delete(key)
    preferences = updated
    try {
      storage?.setItem(storageKey, JSON.stringify([...preferences]))
    } catch {
      // Keep the preference available in the open panel if persistence fails.
    }
    for (const listener of listeners) listener()
  }

  return {
    getSnapshot: () => preferences,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setAlias: (key: string, alias: string) => update(key, { alias }),
    setPinned: (key: string, pinned: boolean) => update(key, { pinned }),
    setMuted: (key: string, muted: boolean) => update(key, { muted }),
    setHidden: (key: string, messageId: string | undefined) =>
      update(key, { hiddenMessageId: messageId }),
  }
}
