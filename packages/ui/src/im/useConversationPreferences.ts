import { useMemo, useSyncExternalStore } from 'react'
import { createConversationPreferenceStore } from './conversationPreferences.js'

export function useConversationPreferences(nodeId: string, storage: Storage | undefined) {
  const store = useMemo(() => createConversationPreferenceStore(nodeId, storage), [nodeId, storage])
  const preferences = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return {
    preferences,
    setAlias: store.setAlias,
    setPinned: store.setPinned,
    setMuted: store.setMuted,
    setHidden: store.setHidden,
  }
}
