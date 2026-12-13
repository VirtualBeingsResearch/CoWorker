import type { ComposerDocument, ComposerSegment } from '@coworker/ui/patterns';

const DRAFT_STORAGE_PREFIX = 'coworker-web-chat-drafts:';
const MAX_STORED_DRAFTS = 50;
const SERIALIZED_MARKER = 1;

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function isEmptyDoc(doc: ComposerDocument): boolean {
  return doc.segments.every(segment => (segment.type === 'text' ? segment.text.length === 0 : false));
}

function isTokenKind(value: unknown): value is 'mention' | 'reference' | 'command' {
  return value === 'mention' || value === 'reference' || value === 'command';
}

function serializeDoc(doc: ComposerDocument): string {
  return JSON.stringify({ v: SERIALIZED_MARKER, segments: doc.segments });
}

function deserializeDoc(raw: string): ComposerDocument {
  if (!raw) return { segments: [] };
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { v?: unknown; segments?: unknown } | null;
      if (parsed && parsed.v === SERIALIZED_MARKER && Array.isArray(parsed.segments)) {
        const valid: ComposerSegment[] = [];
        for (const item of parsed.segments) {
          if (!item || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          if (record.type === 'text' && typeof record.text === 'string' && record.text) {
            valid.push({ type: 'text', text: record.text });
          } else if (
            record.type === 'token' &&
            isTokenKind(record.kind) &&
            typeof record.id === 'string' &&
            typeof record.label === 'string' &&
            typeof record.text === 'string'
          ) {
            valid.push({
              type: 'token',
              kind: record.kind,
              id: record.id,
              label: record.label,
              text: record.text,
            });
          }
        }
        return { segments: valid };
      }
    } catch {
      return { segments: [{ type: 'text', text: raw }] };
    }
  }
  return { segments: [{ type: 'text', text: raw }] };
}

export function chatDraftStorageKey(clientId: string): string {
  return `${DRAFT_STORAGE_PREFIX}${clientId}`;
}

/** Reading `localStorage` throws in an opaque origin (a document with no
    readable storage), so drafts fall back to this session's memory there. */
function draftStorage(): StorageLike | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export function setTargetDraft(
  drafts: Record<string, ComposerDocument>,
  target: string,
  doc: ComposerDocument,
): Record<string, ComposerDocument> {
  if (isEmptyDoc(doc)) {
    if (!(target in drafts)) return drafts;
    const next = { ...drafts };
    delete next[target];
    return next;
  }
  return { ...drafts, [target]: doc };
}

export function loadChatDrafts(
  clientId: string,
  storage: StorageLike | undefined = draftStorage(),
): Record<string, ComposerDocument> {
  if (!storage || !clientId) return {};
  try {
    const raw = storage.getItem(chatDraftStorageKey(clientId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, ComposerDocument> = {};
    for (const [target, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') continue;
      const doc = deserializeDoc(value);
      if (!isEmptyDoc(doc)) {
        result[target] = doc;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function saveChatDrafts(
  clientId: string,
  drafts: Record<string, ComposerDocument>,
  storage: StorageLike | undefined = draftStorage(),
): void {
  if (!storage || !clientId) return;
  const entries = Object.entries(drafts)
    .filter(([, doc]) => !isEmptyDoc(doc))
    .slice(-MAX_STORED_DRAFTS);
  const key = chatDraftStorageKey(clientId);
  try {
    if (entries.length === 0) {
      storage.removeItem(key);
      return;
    }
    const serialized: Record<string, string> = {};
    for (const [target, doc] of entries) {
      serialized[target] = serializeDoc(doc);
    }
    storage.setItem(key, JSON.stringify(serialized));
  } catch {
    // Ignore quota errors on draft persistence.
  }
}
