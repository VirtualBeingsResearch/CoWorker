/**
 * Pure helpers for the administration console's Sprite (persistent partner)
 * surface. Keeping status, promotion, direct-chat, and path decisions here
 * makes them testable without React or a browser.
 */

export type SpriteStatus = 'active' | 'sleeping' | 'archived';

export const SPRITE_STATUS_LABEL: Record<SpriteStatus, string> = {
  active: '活跃',
  sleeping: '休眠',
  archived: '归档',
};

export type SpriteManifest = {
  id: string;
  name: string;
  role: string;
  status: 'active' | 'sleeping' | 'archived';
  system_prompt_overlay: string;
  provider: string;
  model: string;
  thinking_effort: string | null;
  palaces: string[];
  workspace_path: string;
  authorized_participants: string[];
  promoted_from_bubble_id: string | null;
  allow_tick: boolean;
  enable_periodic_subconscious: boolean;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type SpriteRuntimeSummary = {
  status: SpriteStatus;
  loaded: boolean;
  sleeping: boolean;
  active_bubbles: number;
  task_count: number;
  alarm_count: number;
  short_term_messages: number;
  memory_tree_nodes: number;
  cycle_count: number;
  current_provider: string;
  current_model: string;
  direct_message_count: number;
};

export type SpriteListItem = {
  manifest: SpriteManifest;
  runtime: SpriteRuntimeSummary;
};

export type SpriteDirectChatMessage = {
  id: string;
  role: 'caretaker' | 'sprite';
  participant_id: string;
  content: string;
  timestamp: string;
  conversation_id: string | null;
  attachments: Array<{ filename: string; media_type: string; saved_path: string }>;
};

export type SpriteTask = {
  id: string;
  description: string;
  details?: string;
  status: string;
  created_at?: string;
  updated_at?: string;
};

export type SpriteAlarm = {
  id: string;
  fire_at?: string;
  trigger_at?: string;
  message?: string;
  repeat_seconds?: number | null;
};

export type SpriteLogEntry = {
  seq?: number | null;
  ts?: string;
  type?: string;
  preview?: string;
  meta?: Record<string, unknown>;
};

export type SpriteDetail = {
  manifest: SpriteManifest;
  runtime: SpriteRuntimeSummary;
  short_term: {
    message_count: number;
    token_estimate: number;
    tree_nodes: number;
    recent_messages: Array<{
      index?: number;
      role?: string;
      content?: unknown;
      timestamp?: string;
      source?: string | null;
    }>;
  };
  tasks: SpriteTask[];
  alarms: SpriteAlarm[];
  bubbles: Array<Record<string, unknown>>;
};

export function spriteStatus(item: SpriteListItem | SpriteDetail): SpriteStatus {
  if (item.manifest.status === 'archived' || item.runtime.status === 'archived') return 'archived';
  if (item.runtime.sleeping || item.runtime.status === 'sleeping') return 'sleeping';
  return 'active';
}

export function spriteStatusLabel(status: SpriteStatus): string {
  return SPRITE_STATUS_LABEL[status];
}

/** The effective model, showing inherited empty manifest fields as a dash. */
export function spriteModelLabel(item: SpriteListItem | SpriteDetail): string {
  const provider = item.runtime.current_provider || item.manifest.provider || '';
  const model = item.runtime.current_model || item.manifest.model || '';
  const joined = [provider, model].filter(Boolean).join('/');
  return joined || '—';
}

/** The caretaker can promote ordinary, non-terminal, non-subconscious bubbles. */
export function spriteIsPromotable(bubble: Record<string, unknown>): boolean {
  if (bubble['mode']) return false;
  if (bubble['promoted_sprite_id']) return false;
  const status = String(bubble['status'] || '');
  return status !== 'cancelled' && status !== 'promoted';
}

/** Merge a fresh page into existing history without duplicating ids or reordering. */
export function mergeDirectChatMessages(
  current: readonly SpriteDirectChatMessage[],
  incoming: readonly SpriteDirectChatMessage[],
): SpriteDirectChatMessage[] {
  const byId = new Map<string, SpriteDirectChatMessage>();
  for (const message of [...current, ...incoming]) {
    if (!message || typeof message.id !== 'string' || !message.id) continue;
    byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) => {
    const byTime = String(a.timestamp).localeCompare(String(b.timestamp));
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });
}

/** Defensive parser for the `/sprites/:id/messages` response. */
export function normalizeDirectChatMessages(value: unknown): SpriteDirectChatMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    if (record.role !== 'caretaker' && record.role !== 'sprite') return [];
    if (typeof record.content !== 'string' || typeof record.id !== 'string') return [];
    return [{
      id: record.id,
      role: record.role,
      participant_id: typeof record.participant_id === 'string' ? record.participant_id : '',
      content: record.content,
      timestamp: typeof record.timestamp === 'string' ? record.timestamp : '',
      conversation_id: typeof record.conversation_id === 'string' ? record.conversation_id : null,
      attachments: Array.isArray(record.attachments)
        ? record.attachments.filter((attachment): attachment is SpriteDirectChatMessage['attachments'][number] => (
            Boolean(attachment) && typeof attachment === 'object'
          ))
        : [],
    }];
  });
}

/** Encode a sprite id once before composing an admin API path. */
export function spriteApiPath(spriteId: string, suffix = ''): string {
  const base = `/api/admin/sprites/${encodeURIComponent(spriteId.trim())}`;
  return suffix ? `${base}/${suffix.replace(/^\/+/, '')}` : base;
}

/** Archived sprites may be read but cannot receive new direct messages. */
export function spriteChatCanSend(status: SpriteStatus): boolean {
  return status !== 'archived';
}

/** Validate an external allow-list entry; host control addresses are never valid. */
export function spriteParticipantGrant(raw: string): string | null {
  const participant = raw.trim();
  if (!participant) return null;
  if (participant.toLowerCase().endsWith(':control')) return null;
  return participant;
}

/** Number of sprites that are loaded and not archived. */
export function spriteActiveCount(items: readonly SpriteListItem[]): number {
  return items.filter(item => spriteStatus(item) !== 'archived').length;
}

/** Flatten a model-visible message content value into readable text. */
export function spriteMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          return (block as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}
