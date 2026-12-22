import type {
  BubbleEventSnapshot,
  BubbleLifecycleEvent,
  BubbleLifecycleEventKind,
  BubbleScope,
} from '../api/types';

/** A JSON object shaped like one admin bubble/timeline record. */
export type BubbleRecord = Record<string, unknown>;

export type SseFrame = {
  event: string;
  data: string;
};

const FRAME_SEPARATOR = /\r?\n\r?\n/;
const KNOWN_EVENT_KINDS = new Set<string>([
  'spawned',
  'activity',
  'checkpoint',
  'waiting',
  'resumed',
  'done',
  'timeout',
  'error',
  'cancelled',
  'interrupted',
]);

function isRecord(value: unknown): value is BubbleRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseFrame(raw: string): SseFrame | null {
  let event = 'message';
  const data: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length > 0 ? { event, data: data.join('\n') } : null;
}

/**
 * Splits an SSE byte-decoded buffer into complete frames. The remainder must be
 * kept by the caller until the next chunk, because boundaries can fall inside a
 * frame or even inside the CRLF pair.
 */
export function splitSseBuffer(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let rest = buffer;
  for (;;) {
    const match = FRAME_SEPARATOR.exec(rest);
    if (!match) break;
    const raw = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);
    const frame = parseFrame(raw);
    if (frame) frames.push(frame);
  }
  return { frames, rest };
}

/** Parses the snapshot frame and ignores malformed payloads. */
export function parseBubbleSnapshot(frame: SseFrame): BubbleRecord[] | null {
  if (frame.event !== 'snapshot') return null;
  try {
    const parsed = JSON.parse(frame.data) as Partial<BubbleEventSnapshot>;
    if (!Array.isArray(parsed.bubbles)) return null;
    return parsed.bubbles.filter(isRecord);
  } catch {
    return null;
  }
}

/** Parses one lifecycle event; unknown kinds or malformed payloads are dropped. */
export function parseBubbleLifecycleEvent(frame: SseFrame): BubbleLifecycleEvent | null {
  if (frame.event !== 'bubble') return null;
  try {
    const parsed = JSON.parse(frame.data) as Record<string, unknown>;
    const kind = typeof parsed.kind === 'string' ? parsed.kind : '';
    const scope = parsed.scope === 'subconscious' ? 'subconscious' : parsed.scope === 'bubbles' ? 'bubbles' : '';
    if (!KNOWN_EVENT_KINDS.has(kind) || !scope || !isRecord(parsed.bubble)) return null;
    return {
      kind: kind as BubbleLifecycleEventKind,
      ts: typeof parsed.ts === 'string' ? parsed.ts : '',
      scope: scope as BubbleScope,
      bubble: parsed.bubble,
      ...(isRecord(parsed.detail) ? { detail: parsed.detail } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Stable list key for a bubble record. The subconscious console addresses one
 * record by its `<bubble id>_<mode>` log id, while lifecycle events carry the
 * raw bubble id plus its mode.
 */
export function bubbleRecordKey(record: BubbleRecord, scope: BubbleScope): string {
  const id = String(record.id ?? '').trim();
  if (!id) return '';
  const mode = String(record.mode ?? '').trim();
  return scope === 'subconscious' && mode ? `${id}_${mode}` : id;
}

function isActiveRecord(record: BubbleRecord): boolean {
  return record.status === 'running' || record.status === 'waiting';
}

function upsertBubbleRecord(
  list: BubbleRecord[],
  incoming: BubbleRecord,
  scope: BubbleScope,
): BubbleRecord[] {
  const key = bubbleRecordKey(incoming, scope);
  if (!key) return list;
  // Lifecycle events carry the raw bubble id; the subconscious console also
  // needs the `<id>_<mode>` log id that the list and history endpoints use.
  const record =
    scope === 'subconscious' && !incoming.log_id ? { ...incoming, log_id: key } : incoming;
  const index = list.findIndex((item) => bubbleRecordKey(item, scope) === key);
  if (index >= 0) {
    const next = [...list];
    next[index] = { ...list[index], ...record };
    return next;
  }
  return isActiveRecord(record) ? [record, ...list] : [...list, record];
}

/** Merges the connection snapshot without discarding already loaded history. */
export function mergeBubbleSnapshot(
  list: BubbleRecord[],
  incoming: BubbleRecord[],
  scope: BubbleScope,
): BubbleRecord[] {
  let next = list;
  for (const record of incoming) next = upsertBubbleRecord(next, record, scope);
  return next;
}

/** Replaces or inserts the bubble referenced by one live lifecycle event. */
export function mergeBubbleEvent(
  list: BubbleRecord[],
  event: BubbleLifecycleEvent,
  scope: BubbleScope,
): BubbleRecord[] {
  if (event.scope !== scope) return list;
  return upsertBubbleRecord(list, event.bubble, scope);
}

/** Lifetime input + output tokens; cached/reasoning are subsets and not added. */
export function bubbleTokenTotal(record: BubbleRecord): number {
  const usage = isRecord(record.token_usage) ? record.token_usage : {};
  const input = Number(usage.input_tokens);
  const output = Number(usage.output_tokens);
  const total =
    (Number.isFinite(input) ? Math.max(0, input) : 0) +
    (Number.isFinite(output) ? Math.max(0, output) : 0);
  return Math.trunc(total);
}
