import { useMemo, useSyncExternalStore } from 'react'
import { createConversationPreferenceStore } from './conversationPreferences.js'

export function useConversationPreferences(nodeId: string) {
  const store = useMemo(() => {
    let storage: Storage | undefined
    try {
      storage = window.localStorage
    } catch {
      // The open panel still holds preferences if browser storage is disabled.
    }
    return createConversationPreferenceStore(nodeId, storage)
  }, [nodeId])
  const preferences = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return {
    preferences,
    setAlias: store.setAlias,
    setPinned: store.setPinned,
    setMuted: store.setMuted,
  }
}
