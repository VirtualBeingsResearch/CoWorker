import {
  deserializeComposerDocument,
  isComposerDocumentEmpty,
  serializeComposerDocument,
  type ComposerDocument,
} from '../patterns/composerDocument.js'

const PLUGIN_DRAFTS_KEY = 'coworker-dsh-im-drafts'
const MAX_PLUGIN_DRAFTS = 80

export function loadPluginDrafts(
  storage: Pick<Storage, 'getItem'> | undefined,
): Map<string, ComposerDocument> {
  const result = new Map<string, ComposerDocument>()
  if (!storage) return result
  try {
    const raw = storage.getItem(PLUGIN_DRAFTS_KEY)
    if (!raw) return result
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') continue
      const doc = deserializeComposerDocument(value)
      if (!isComposerDocumentEmpty(doc)) result.set(key, doc)
    }
  } catch {
    return result
  }
  return result
}

export function savePluginDrafts(
  drafts: ReadonlyMap<string, ComposerDocument>,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined,
): void {
  if (!storage) return
  const entries = [...drafts.entries()]
    .filter(([, doc]) => !isComposerDocumentEmpty(doc))
    .slice(-MAX_PLUGIN_DRAFTS)
  try {
    if (entries.length === 0) {
      storage.removeItem(PLUGIN_DRAFTS_KEY)
      return
    }
    const payload: Record<string, string> = {}
    for (const [key, doc] of entries) {
      payload[key] = serializeComposerDocument(doc)
    }
    storage.setItem(PLUGIN_DRAFTS_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage quota errors.
  }
}
