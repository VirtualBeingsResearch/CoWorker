/**
 * Pure helpers for the administration console's Sprite surface: types,
 * status and tab decisions, and the wording tables for its enums. Keeping
 * them free of imports makes them testable without React or a browser.
 */

export type SpriteStatus = 'active' | 'sleeping' | 'archived';

export const SPRITE_STATUS_LABEL: Record<SpriteStatus, string> = {
  active: '活跃',
  sleeping: '休眠',
  archived: '已归档',
};

/** An external conversation the sprite answers in the main line's place. */
export type SpriteParticipantBinding = {
  participant_id: string;
  conversation_id: string | null;
  bound_at: string;
};

export type SpriteManifest = {
  id: string;
  name: string;
  name_meaning: string;
  role: string;
  status: 'active' | 'sleeping' | 'archived';
  system_prompt_overlay: string;
  /** Empty for the default layout. */
  prompt_template: string;
  bound_participants: SpriteParticipantBinding[];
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
  /** In a model turn right now. */
  thinking?: boolean;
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

export const SPRITE_TABS = ['chat', 'overview', 'memory', 'tasks', 'bubbles', 'logs'] as const;
export type SpriteTab = (typeof SPRITE_TABS)[number];
export const SPRITE_DEFAULT_TAB: SpriteTab = 'chat';
export const SPRITE_ID_PATTERN = /^spr_[A-Za-z0-9_-]{1,80}$/;

export const SPRITE_TASK_STATUS_LABEL: Record<string, string> = {
  pending: '待处理', in_progress: '进行中', completed: '已完成', cancelled: '已取消',
};
export const SPRITE_BUBBLE_STATUS_LABEL: Record<string, string> = {
  running: '运行中', waiting: '等待输入', done: '完成', error: '失败', cancelled: '已取消', timeout: '超时', interrupted: '已中断', promoted: '已升格',
};
export const SPRITE_MESSAGE_ROLE_LABEL: Record<string, string> = {
  system: '系统', user: '消息', assistant: '精灵', tool: '工具结果',
};
export const SPRITE_LOG_TYPE_LABEL: Record<string, string> = {
  message_in: '收到消息', message_tick: '自主轮次', thinking_start: '开始思考', llm_response: '模型回复',
  tool_call: '调用工具', tool_result: '工具结果', system_prompt: '系统提示词', memory_compression: '压缩记忆',
  task_reminder: '任务提醒', auto_recall: '自动回忆', palace_injection: '注入 Palace', pin_reinjected: '回注重点',
  subconscious_spawned: '启动潜意识', subconscious_done: '潜意识完成', summary_llm_response: '摘要模型回复',
  vision_llm_response: '视觉模型回复', long_term_llm_response: '长期记忆模型回复',
};

/** What each template variable of a sprite's prompt stands for. */
export const SPRITE_PROMPT_VARIABLE_DESCRIPTIONS: Record<string, string> = {
  OVERLAY: '专属定位与边界：照看者或主线的补充要求',
  IDENTITY: '名字、寓意、职责与性格',
  PARTNERSHIP: '与宿主主线的关系和汇报方式',
  GUIDELINES: '通用行为与记忆指引',
  AUTHORIZATION: '可用的工具、可写的范围与接手的会话',
  THINKING: 'thinking.md 中的可选思维内容',
  ENVIRONMENT: '操作系统、运行时、目录与时区',
  LANGUAGE_POLICY: '参与者回复语言策略',
  CHANNELS: '当前信道的可选操作指引',
  SKILLS: '已加载 Skill 的可选注册表',
  PALACES: '已加载 Palace 的可选注册表',
};

/** The console's wording for a refusal the server named by code. */
export const SPRITE_ERROR_TEXT: Record<string, string> = {
  'sprite.name_required': '创建精灵需要提供非空名字。',
  'sprite.name_too_long': '精灵名字最多 {{max}} 个字符，收到：{{name}}。',
  'sprite.name_taken': '已经有一个叫「{{name}}」的精灵了。给新的生命体取名不应与现有的重名，请另取一个。现有名字：{{names}}',
  'sprite.name_is_host': '「{{name}}」是主线自己的名字，精灵不能与宿主同名，请另取一个。',
  'sprite.name_reserved': '「{{name}}」是一个地址或保留字，不能作为精灵的名字，请取一个真正的名字。',
  'sprite.prompt_template_invalid': '精灵提示词模板无效（{{code}}{{variable}}）。变量必须单独占一行、只出现一次，且必须包含 IDENTITY、GUIDELINES、LANGUAGE_POLICY；留空使用默认布局。',
  'sprite.transfer_participant_required': '请提供要转交的通信对象。',
  'sprite.transfer_forbidden_address': '{{participant}} 不能交给精灵：宿主控制通道和内部地址都不是可交接的外部会话。',
  'sprite.transfer_archived': '精灵 {{sprite}} 已归档，不能接手会话；请先唤醒它。',
  'sprite.transfer_bubble_owns': '{{participant}} 的这段会话正由泡泡 {{bubble}} 处理。等它结束，或先取消它，再把会话交给精灵。',
  'sprite.transfer_other_sprite': '{{participant}} 的这段会话已经交给精灵 {{name}}（{{sprite}}）。先收回它，或直接与那位精灵协作。',
  'sprite.max_active': '活跃精灵数量已达上限（{{max}}），无法继续{{action}}。请先归档一个精灵或调整 AGENT__MAX_ACTIVE_SPRITES。',
  'sprite.provider_unknown': '精灵配置的 provider 未注册：{{provider}}',
  'sprite.not_found': '精灵不存在：{{id}}',
  'sprite.already_exists': '精灵已存在：{{id}}',
  'sprite.messaging.not_found': '精灵不存在：{{sprite}}',
  'sprite.messaging.archived': '精灵已归档：{{sprite}}。请先唤醒它。',
  'sprite.messaging.not_loaded': '精灵当前未加载：{{sprite}}。请稍后重试。',
  'sprite.messaging.direct_message_required': '直聊消息不能为空',
  'api.admin.sprite_manager_unavailable': '精灵运行时尚未就绪',
  'api.admin.sprite_invalid_id': '精灵 ID 格式无效',
  'api.admin.sprite_invalid_payload': '精灵请求字段无效',
  'api.admin.sprite_missing': '精灵不存在',
  'api.admin.sprite_exists': '精灵已存在',
  'api.admin.sprite_archived': '精灵已归档，请先唤醒它',
  'api.admin.sprite_not_archived': '精灵尚未归档',
  'api.admin.sprite_capacity': '活跃精灵数量已达上限',
  'api.admin.sprite_message_required': '直聊消息不能为空',
  'api.admin.sprite_authorize_control': '不能向宿主控制通道 {{participant}} 授权',
};

/** Whether the sprite is still to answer the newest direct message, or is in a turn right now. */
export function spriteChatThinking(messages: readonly SpriteDirectChatMessage[], runtimeThinking: boolean, now = Date.now()): boolean {
  if (runtimeThinking) return true;
  const last = messages[messages.length - 1];
  // A caretaker turn the sprite has not answered yet reads as thinking, but
  // only for a while: a turn left unanswered before a restart must not spin forever.
  if (!last || last.role !== 'caretaker') return false;
  const sentAt = Date.parse(last.timestamp);
  return Number.isFinite(sentAt) && now - sentAt < CHAT_OPTIMISTIC_WINDOW_MS;
}

/** A caretaker turn counts as unanswered for this long before the indicator gives up. */
export const CHAT_OPTIMISTIC_WINDOW_MS = 2 * 60 * 1000;
/** How often the console asks for newer direct-chat turns while the chat is in view. */
export const CHAT_POLL_MS = 2000;

const STATUS_ORDER: Record<SpriteStatus, number> = { active: 0, sleeping: 1, archived: 2 };

/** Active first, then sleeping, then archived; the most recently changed within each group. */
export function sortSprites(items: readonly SpriteListItem[]): SpriteListItem[] {
  return [...items].sort((a, b) =>
    STATUS_ORDER[spriteStatus(a)] - STATUS_ORDER[spriteStatus(b)]
    || String(b.manifest.updated_at).localeCompare(String(a.manifest.updated_at)),
  );
}

/** Case-insensitive match on the name, its meaning, or the role. */
export function spriteMatchesQuery(item: SpriteListItem, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [item.manifest.name, item.manifest.name_meaning, item.manifest.role]
    .some(value => String(value || '').toLocaleLowerCase().includes(needle));
}

/** The newest message of a page, to ask the server only for what follows it. */
export function spriteChatCursor(messages: readonly SpriteDirectChatMessage[]): string | null {
  const last = messages[messages.length - 1];
  return last ? last.id : null;
}
