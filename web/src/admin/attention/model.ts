/**
 * Pure attention/rooms model helpers for the Care Station page.
 *
 * The HTTP payloads are normalized here so the React view can stay defensive
 * without duplicating field knowledge in every component. Request builders are
 * kept pure as well: the same functions power the page and the unit tests.
 */

export const ATTENTION_MODES = ['immediate', 'digest', 'badge', 'mention_or_badge'] as const;
export type AttentionMode = typeof ATTENTION_MODES[number];

export const ATTENTION_ROUTES = ['immediate', 'digest', 'badge'] as const;
export type AttentionRoute = typeof ATTENTION_ROUTES[number];

export type AttentionFeedbackVerdict =
  | 'false_positive'
  | 'helpful'
  | 'missed_urgent'
  | 'ok_deferred';

export const ATTENTION_OWNER_PATTERN = /^(?:main|sprite:[a-z0-9][a-z0-9_-]{0,47})$/;

export type AttentionAttribution = {
  factor: string;
  delta: number;
  detail: string;
};

export type AttentionDecision = {
  event_id: string;
  salience: number;
  route: AttentionRoute;
  reasons: AttentionAttribution[];
  locked_by_l0: boolean;
};

export type AttentionDecisionInput = {
  event_id: string;
  owner_id: string;
  channel_key: string;
  channel_label: string;
  speaker_kind: string;
  speaker_id: string;
  speaker_name: string;
  content: string;
  is_mention: boolean;
  is_direct: boolean;
  is_system_alert: boolean;
  unread_count: number;
  oldest_unread_age_seconds: number;
  recent_burst_count: number;
};

export type AttentionFeedbackSample = {
  event_id: string;
  verdict: AttentionFeedbackVerdict;
  note: string;
  at: string;
  channel_key: string;
  sender_id: string;
};

export type AttentionFeedbackStats = {
  helpful: number;
  false_positive: number;
  missed_urgent: number;
  ok_deferred: number;
  recent_samples: AttentionFeedbackSample[];
};

export type AttentionDecisionRecord = {
  decision: AttentionDecision;
  input: AttentionDecisionInput;
  at: string;
  feedback?: { verdict: AttentionFeedbackVerdict; note: string; at: string };
};

export type AttentionRule = {
  id: string;
  kind: 'keyword' | 'sender' | 'channel';
  pattern: string;
  delta?: number;
  route?: AttentionRoute;
  enabled?: boolean;
};

export type AttentionInspection = {
  owner_id: string;
  version: number;
  updated_at: string;
  l0_locks: Record<string, { mode: AttentionMode; reason?: string }>;
  channel_defaults: Record<string, AttentionMode>;
  sender_weights: Record<string, number>;
  channel_weights: Record<string, number>;
  active_focus: string[];
  rules: AttentionRule[];
  history_versions: number[];
  feedback_stats: AttentionFeedbackStats;
  recent_decisions: AttentionDecisionRecord[];
};

export type AttentionSnapshot = {
  owners: AttentionInspection[];
  generated_at: string;
};

export type UnreadChannelSummary = {
  channel_key: string;
  channel_label: string;
  unread_count: number;
  latest_seq: number;
  last_read_seq: number;
  mention_count: number;
  latest_speakers: string[];
  latest_at: string;
  attention_mode: AttentionMode;
  locked: boolean;
};

export type RoomMemberKind = 'user' | 'main' | 'sprite' | 'local_agent';
export type RoomMemberAttentionMode = AttentionMode | 'mention_only';
export type RoomDefaultUnmentionedPolicy = 'main_only' | 'member_modes';

export type RoomMember = {
  id: string;
  kind: RoomMemberKind;
  display_name: string;
  attention_mode: RoomMemberAttentionMode;
  participant_id?: string;
};

export type RoomRecord = {
  id: string;
  name: string;
  description: string;
  members: RoomMember[];
  default_unmentioned_policy: RoomDefaultUnmentionedPolicy;
  max_auto_hops: number;
  auto_hops_count: number;
  created_at: string;
  updated_at: string;
};

export type RoomMessage = {
  id: number;
  seq: number;
  message_id: string;
  channel_key: string;
  channel_label: string;
  speaker_kind: string;
  speaker_id: string;
  speaker_name: string;
  content: string;
  mentions: string[];
  attachments: unknown[];
  created_at: string;
};

export type RoomPostResult = {
  room: RoomRecord | null;
  message: RoomMessage | null;
  mentions: string[];
  deliveries: Array<{ member_id: string; owner_id: string; route: AttentionRoute }>;
  auto_hops_count: number;
  loop_breaker: boolean;
};

export type AttentionChannelRow = {
  channel_key: string;
  channel_label: string;
  mode: AttentionMode;
  locked: boolean;
  reason: string;
  unread_count: number;
  mention_count: number;
  latest_seq: number;
  last_read_seq: number;
  latest_speakers: string[];
  latest_at: string;
};

export type SpriteRoomChoice = {
  id: string;
  name: string;
  participant_id?: string;
  attention_mode?: RoomMemberAttentionMode;
};

export type RoomMemberInput = {
  id: string;
  kind: RoomMemberKind;
  display_name?: string;
  attention_mode?: RoomMemberAttentionMode;
  participant_id?: string;
};

export type RoomCreateDraft = {
  name: string;
  description?: string;
  user?: RoomMemberInput | null;
  main?: { display_name?: string; attention_mode?: RoomMemberAttentionMode } | null;
  sprites: readonly SpriteRoomChoice[];
  defaultPolicy: RoomDefaultUnmentionedPolicy;
  maxAutoHops: number;
};

export type RoomCreateRequest = {
  name: string;
  description: string;
  members: RoomMemberInput[];
  default_unmentioned_policy: RoomDefaultUnmentionedPolicy;
  max_auto_hops: number;
};

export type RoomUpdateDraft = {
  name: string;
  description?: string;
  existingMembers: readonly RoomMember[];
  spriteCatalog: readonly SpriteRoomChoice[];
  selectedSpriteIds: readonly string[];
  includeMain: boolean;
  mainDisplayName?: string;
  defaultPolicy: RoomDefaultUnmentionedPolicy;
  maxAutoHops: number;
};

export type RoomUpdateRequest = {
  name: string;
  description: string;
  members: RoomMemberInput[];
  default_unmentioned_policy: RoomDefaultUnmentionedPolicy;
  max_auto_hops: number;
};

export type RoomMessageRequest = {
  content: string;
  sender_id: string;
  sender_name: string;
};

export const ATTENTION_MODE_LABEL: Record<AttentionMode, string> = {
  immediate: '立即',
  digest: '摘要',
  badge: '徽章',
  mention_or_badge: '提及或徽章',
};

export const ATTENTION_ROUTE_LABEL: Record<AttentionRoute, string> = {
  immediate: '立即',
  digest: '摘要',
  badge: '徽章',
};

export const ATTENTION_RULE_KIND_LABEL: Record<AttentionRule['kind'], string> = {
  keyword: '关键词',
  sender: '发送者',
  channel: '信道',
};

export const FEEDBACK_VERDICT_LABEL: Record<AttentionFeedbackVerdict, string> = {
  helpful: '有帮助',
  false_positive: '误报',
  missed_urgent: '漏掉紧急',
  ok_deferred: '延后合适',
};

export const ROOM_MEMBER_KIND_LABEL: Record<RoomMemberKind, string> = {
  user: '用户',
  main: '主线',
  sprite: '精灵',
  local_agent: '本地智能体',
};

export const ROOM_POLICY_LABEL: Record<RoomDefaultUnmentionedPolicy, string> = {
  main_only: '仅主线',
  member_modes: '按成员模式',
};

export const SPEAKER_KIND_LABEL: Record<string, string> = {
  user: '用户',
  main: '主线',
  sprite: '精灵',
  bubble: '泡泡',
  local_agent: '本地智能体',
  system: '系统',
};

export function isAttentionMode(value: unknown): value is AttentionMode {
  return typeof value === 'string' && (ATTENTION_MODES as readonly string[]).includes(value);
}

export function isAttentionRoute(value: unknown): value is AttentionRoute {
  return typeof value === 'string' && (ATTENTION_ROUTES as readonly string[]).includes(value);
}

export function isRoomMemberKind(value: unknown): value is RoomMemberKind {
  return value === 'user' || value === 'main' || value === 'sprite' || value === 'local_agent';
}

export function isRoomMemberAttentionMode(value: unknown): value is RoomMemberAttentionMode {
  return isAttentionMode(value) || value === 'mention_only';
}

export function attentionModeLabel(mode: AttentionMode): string {
  return ATTENTION_MODE_LABEL[mode];
}

export function attentionRouteLabel(route: AttentionRoute): string {
  return ATTENTION_ROUTE_LABEL[route];
}

export function roomMemberKindLabel(kind: RoomMemberKind): string {
  return ROOM_MEMBER_KIND_LABEL[kind];
}

export function roomPolicyLabel(policy: RoomDefaultUnmentionedPolicy): string {
  return ROOM_POLICY_LABEL[policy];
}

export function speakerKindLabel(kind: string): string {
  return SPEAKER_KIND_LABEL[kind] || kind;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function asInteger(value: unknown, fallback = 0): number {
  return Math.trunc(asNumber(value, fallback));
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function asNumberRecord(value: unknown): Record<string, number> {
  const entries = Object.entries(asRecord(value))
    .map(([key, raw]) => [key, Number(raw)] as const)
    .filter(([key, number]) => key.trim().length > 0 && Number.isFinite(number));
  return Object.fromEntries(entries);
}

function asModeRecord(value: unknown): Record<string, AttentionMode> {
  const result: Record<string, AttentionMode> = {};
  for (const [key, mode] of Object.entries(asRecord(value))) {
    if (key.trim() && isAttentionMode(mode)) result[key] = mode;
  }
  return result;
}

function asLockRecord(value: unknown): Record<string, { mode: AttentionMode; reason?: string }> {
  const result: Record<string, { mode: AttentionMode; reason?: string }> = {};
  for (const [key, raw] of Object.entries(asRecord(value))) {
    if (!key.trim()) continue;
    const lock = asRecord(raw);
    if (!isAttentionMode(lock.mode)) continue;
    const reason = asString(lock.reason).trim();
    result[key] = { mode: lock.mode, ...(reason ? { reason } : {}) };
  }
  return result;
}

function asAttribution(value: unknown): AttentionAttribution {
  const raw = asRecord(value);
  return {
    factor: asString(raw.factor, 'unknown'),
    delta: asNumber(raw.delta),
    detail: asString(raw.detail),
  };
}

function asFeedbackVerdict(value: unknown): AttentionFeedbackVerdict | null {
  return value === 'false_positive' ||
    value === 'helpful' ||
    value === 'missed_urgent' ||
    value === 'ok_deferred'
    ? value
    : null;
}

function asFeedbackSample(value: unknown): AttentionFeedbackSample | null {
  const raw = asRecord(value);
  const verdict = asFeedbackVerdict(raw.verdict);
  if (!verdict) return null;
  return {
    event_id: asString(raw.event_id),
    verdict,
    note: asString(raw.note),
    at: asString(raw.at),
    channel_key: asString(raw.channel_key),
    sender_id: asString(raw.sender_id),
  };
}

export function normalizeAttentionFeedbackStats(value: unknown): AttentionFeedbackStats {
  const raw = asRecord(value);
  const recent = Array.isArray(raw.recent_samples)
    ? raw.recent_samples.map(asFeedbackSample).filter((item): item is AttentionFeedbackSample => item !== null)
    : [];
  return {
    helpful: asInteger(raw.helpful),
    false_positive: asInteger(raw.false_positive),
    missed_urgent: asInteger(raw.missed_urgent),
    ok_deferred: asInteger(raw.ok_deferred),
    recent_samples: recent,
  };
}

function asDecision(value: unknown): AttentionDecision {
  const raw = asRecord(value);
  return {
    event_id: asString(raw.event_id),
    salience: asNumber(raw.salience),
    route: isAttentionRoute(raw.route) ? raw.route : 'badge',
    reasons: Array.isArray(raw.reasons) ? raw.reasons.map(asAttribution) : [],
    locked_by_l0: asBoolean(raw.locked_by_l0),
  };
}

function asDecisionInput(value: unknown): AttentionDecisionInput {
  const raw = asRecord(value);
  return {
    event_id: asString(raw.event_id),
    owner_id: asString(raw.owner_id),
    channel_key: asString(raw.channel_key),
    channel_label: asString(raw.channel_label),
    speaker_kind: asString(raw.speaker_kind),
    speaker_id: asString(raw.speaker_id),
    speaker_name: asString(raw.speaker_name),
    content: asString(raw.content),
    is_mention: asBoolean(raw.is_mention),
    is_direct: asBoolean(raw.is_direct),
    is_system_alert: asBoolean(raw.is_system_alert),
    unread_count: asInteger(raw.unread_count),
    oldest_unread_age_seconds: asInteger(raw.oldest_unread_age_seconds),
    recent_burst_count: asInteger(raw.recent_burst_count),
  };
}

function asDecisionRecord(value: unknown): AttentionDecisionRecord | null {
  const raw = asRecord(value);
  if (!raw.decision) return null;
  const feedback = asRecord(raw.feedback);
  const verdict = asFeedbackVerdict(feedback.verdict);
  return {
    decision: asDecision(raw.decision),
    input: asDecisionInput(raw.input),
    at: asString(raw.at),
    ...(verdict
      ? {
          feedback: {
            verdict,
            note: asString(feedback.note),
            at: asString(feedback.at),
          },
        }
      : {}),
  };
}

function asRule(value: unknown, index: number): AttentionRule | null {
  const raw = asRecord(value);
  const kind = raw.kind;
  if (kind !== 'keyword' && kind !== 'sender' && kind !== 'channel') return null;
  const pattern = asString(raw.pattern).trim();
  if (!pattern) return null;
  const delta = Number(raw.delta);
  const route = isAttentionRoute(raw.route) ? raw.route : undefined;
  return {
    id: asString(raw.id).trim() || `${kind}:${pattern}:${index}`,
    kind,
    pattern,
    ...(Number.isFinite(delta) ? { delta } : {}),
    ...(route ? { route } : {}),
    ...(raw.enabled === false ? { enabled: false } : {}),
  };
}

export function normalizeAttentionInspection(value: unknown): AttentionInspection {
  const raw = asRecord(value);
  const feedbackStats = normalizeAttentionFeedbackStats(raw.feedback_stats);
  const rules = Array.isArray(raw.rules)
    ? raw.rules.map(asRule).filter((rule): rule is AttentionRule => rule !== null)
    : [];
  const decisions = Array.isArray(raw.recent_decisions)
    ? raw.recent_decisions
        .map(asDecisionRecord)
        .filter((item): item is AttentionDecisionRecord => item !== null)
    : [];
  return {
    owner_id: asString(raw.owner_id, 'main'),
    version: asInteger(raw.version),
    updated_at: asString(raw.updated_at),
    l0_locks: asLockRecord(raw.l0_locks),
    channel_defaults: asModeRecord(raw.channel_defaults),
    sender_weights: asNumberRecord(raw.sender_weights),
    channel_weights: asNumberRecord(raw.channel_weights),
    active_focus: asStringArray(raw.active_focus).map(item => item.trim()).filter(Boolean),
    rules,
    history_versions: Array.isArray(raw.history_versions)
      ? [...new Set(raw.history_versions.map(item => asInteger(item)).filter(item => item > 0))]
          .sort((left, right) => left - right)
      : [],
    feedback_stats: feedbackStats,
    recent_decisions: decisions,
  };
}

export function sortAttentionOwners(owners: readonly AttentionInspection[]): AttentionInspection[] {
  return [...owners].sort((left, right) => {
    if (left.owner_id === 'main') return -1;
    if (right.owner_id === 'main') return 1;
    return left.owner_id.localeCompare(right.owner_id);
  });
}

export function normalizeAttentionSnapshot(value: unknown): AttentionSnapshot {
  const raw = asRecord(value);
  const seen = new Set<string>();
  const owners: AttentionInspection[] = [];
  if (Array.isArray(raw.owners)) {
    for (const owner of raw.owners) {
      const inspection = normalizeAttentionInspection(owner);
      if (!inspection.owner_id || seen.has(inspection.owner_id)) continue;
      seen.add(inspection.owner_id);
      owners.push(inspection);
    }
  }
  return {
    owners: sortAttentionOwners(owners),
    generated_at: asString(raw.generated_at),
  };
}

export function normalizeUnreadChannels(value: unknown): UnreadChannelSummary[] {
  const raw = asRecord(value);
  const source = Array.isArray(raw.channels) ? raw.channels : Array.isArray(value) ? value : [];
  const channels: UnreadChannelSummary[] = [];
  for (const item of source) {
    const entry = asRecord(item);
    const channelKey = asString(entry.channel_key).trim();
    if (!channelKey) continue;
    channels.push({
      channel_key: channelKey,
      channel_label: asString(entry.channel_label) || channelKey,
      unread_count: Math.max(0, asInteger(entry.unread_count)),
      latest_seq: Math.max(0, asInteger(entry.latest_seq)),
      last_read_seq: Math.max(0, asInteger(entry.last_read_seq)),
      mention_count: Math.max(0, asInteger(entry.mention_count)),
      latest_speakers: asStringArray(entry.latest_speakers),
      latest_at: asString(entry.latest_at),
      attention_mode: isAttentionMode(entry.attention_mode) ? entry.attention_mode : 'immediate',
      locked: asBoolean(entry.locked),
    });
  }
  return channels.sort(
    (left, right) =>
      Number(right.locked) - Number(left.locked) ||
      right.unread_count - left.unread_count ||
      left.channel_key.localeCompare(right.channel_key),
  );
}

export function unreadTotal(channels: readonly UnreadChannelSummary[]): number {
  return channels.reduce((total, channel) => total + channel.unread_count, 0);
}

export function buildAttentionChannelRows(
  owner: AttentionInspection,
  channels: readonly UnreadChannelSummary[],
): AttentionChannelRow[] {
  const byKey = new Map(channels.map(channel => [channel.channel_key, channel]));
  const keys = new Set<string>([
    ...Object.keys(owner.channel_defaults),
    ...Object.keys(owner.l0_locks),
    ...channels.map(channel => channel.channel_key),
  ]);
  return [...keys]
    .map(key => {
      const summary = byKey.get(key);
      const lock = owner.l0_locks[key];
      return {
        channel_key: key,
        channel_label: summary?.channel_label || key,
        mode: lock?.mode || summary?.attention_mode || owner.channel_defaults[key] || 'immediate',
        locked: Boolean(lock),
        reason: lock?.reason || '',
        unread_count: summary?.unread_count || 0,
        mention_count: summary?.mention_count || 0,
        latest_seq: summary?.latest_seq || 0,
        last_read_seq: summary?.last_read_seq || 0,
        latest_speakers: summary?.latest_speakers || [],
        latest_at: summary?.latest_at || '',
      } satisfies AttentionChannelRow;
    })
    .sort(
      (left, right) =>
        Number(right.locked) - Number(left.locked) ||
        right.unread_count - left.unread_count ||
        left.channel_key.localeCompare(right.channel_key),
    );
}

export function buildLockRequest(
  channelKey: string,
  mode: AttentionMode | null,
  reason = '',
): { channel_key: string; mode: AttentionMode | null; reason?: string } {
  const channel = channelKey.trim();
  if (!channel) throw new Error('channel_key is required');
  if (mode !== null && !isAttentionMode(mode)) throw new Error('invalid attention mode');
  const trimmedReason = reason.trim();
  return {
    channel_key: channel,
    mode,
    ...(trimmedReason ? { reason: trimmedReason } : {}),
  };
}

export function buildFocusRequest(focus: readonly string[]): { active_focus: string[] } {
  return {
    active_focus: [...new Set(focus.map(item => item.trim()).filter(Boolean))],
  };
}

export function buildChannelModeRequest(
  channelKey: string,
  mode: AttentionMode,
): { channel_key: string; mode: AttentionMode } {
  const channel = channelKey.trim();
  if (!channel) throw new Error('channel_key is required');
  if (!isAttentionMode(mode)) throw new Error('invalid attention mode');
  return { channel_key: channel, mode };
}

export function buildRollbackRequest(version: number): { version: number } {
  if (!Number.isInteger(version) || version < 1) throw new Error('invalid attention version');
  return { version };
}

export function normalizeMaxAutoHops(value: unknown): number {
  const number = Math.trunc(asNumber(value, 4));
  return Math.min(100, Math.max(0, number));
}

function normalizedMember(raw: unknown): RoomMember | null {
  const value = asRecord(raw);
  const id = asString(value.id).trim();
  if (!id) return null;
  const kind = isRoomMemberKind(value.kind) ? value.kind : 'user';
  const mode = isRoomMemberAttentionMode(value.attention_mode)
    ? value.attention_mode
    : kind === 'local_agent'
      ? 'mention_only'
      : kind === 'sprite'
        ? 'mention_or_badge'
        : 'immediate';
  const participant = asString(value.participant_id).trim();
  return {
    id,
    kind,
    display_name: asString(value.display_name).trim() || id,
    attention_mode: mode,
    ...(participant ? { participant_id: participant } : {}),
  };
}

export function normalizeRoom(value: unknown): RoomRecord | null {
  const raw = asRecord(value);
  const id = asString(raw.id).trim();
  if (!id) return null;
  const members = Array.isArray(raw.members)
    ? raw.members.map(normalizedMember).filter((member): member is RoomMember => member !== null)
    : [];
  return {
    id,
    name: asString(raw.name).trim() || id,
    description: asString(raw.description),
    members,
    default_unmentioned_policy:
      raw.default_unmentioned_policy === 'member_modes' ? 'member_modes' : 'main_only',
    max_auto_hops: normalizeMaxAutoHops(raw.max_auto_hops),
    auto_hops_count: Math.max(0, asInteger(raw.auto_hops_count)),
    created_at: asString(raw.created_at),
    updated_at: asString(raw.updated_at),
  };
}

export function normalizeRooms(value: unknown): RoomRecord[] {
  const raw = asRecord(value);
  const source = Array.isArray(raw.rooms) ? raw.rooms : Array.isArray(value) ? value : [];
  return source
    .map(normalizeRoom)
    .filter((room): room is RoomRecord => room !== null)
    .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id));
}

function normalizedMessage(raw: unknown): RoomMessage | null {
  const value = asRecord(raw);
  const channelKey = asString(value.channel_key);
  const content = asString(value.content);
  if (!channelKey && !content) return null;
  return {
    id: asInteger(value.id),
    seq: asInteger(value.seq),
    message_id: asString(value.message_id),
    channel_key: channelKey,
    channel_label: asString(value.channel_label) || channelKey,
    speaker_kind: asString(value.speaker_kind, 'system'),
    speaker_id: asString(value.speaker_id),
    speaker_name: asString(value.speaker_name) || asString(value.speaker_id),
    content,
    mentions: asStringArray(value.mentions),
    attachments: Array.isArray(value.attachments) ? value.attachments : [],
    created_at: asString(value.created_at),
  };
}

export function normalizeRoomMessages(value: unknown): RoomMessage[] {
  const raw = asRecord(value);
  const source = Array.isArray(raw.messages) ? raw.messages : Array.isArray(value) ? value : [];
  return source
    .map(normalizedMessage)
    .filter((message): message is RoomMessage => message !== null)
    .sort((left, right) => left.seq - right.seq || left.id - right.id);
}

export function normalizeRoomPostResult(value: unknown): RoomPostResult {
  const raw = asRecord(value);
  return {
    room: raw.room ? normalizeRoom(raw.room) : null,
    message: raw.message ? normalizedMessage(raw.message) : null,
    mentions: asStringArray(raw.mentions),
    deliveries: Array.isArray(raw.deliveries)
      ? raw.deliveries.map(item => {
          const delivery = asRecord(item);
          return {
            member_id: asString(delivery.member_id),
            owner_id: asString(delivery.owner_id),
            route: isAttentionRoute(delivery.route) ? delivery.route : 'badge',
          };
        })
      : [],
    auto_hops_count: Math.max(0, asInteger(raw.auto_hops_count)),
    loop_breaker: asBoolean(raw.loop_breaker),
  };
}

function dedupeMembers(members: readonly RoomMemberInput[]): RoomMemberInput[] {
  const seen = new Set<string>();
  return members.filter(member => {
    const id = member.id.trim();
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function spriteInput(sprite: SpriteRoomChoice): RoomMemberInput {
  return {
    id: sprite.id.trim(),
    kind: 'sprite',
    display_name: sprite.name.trim() || sprite.id.trim(),
    participant_id: sprite.participant_id || `sprite:${sprite.id.trim()}`,
    attention_mode: sprite.attention_mode || 'mention_or_badge',
  };
}

function existingMemberInput(member: RoomMember): RoomMemberInput {
  return {
    id: member.id,
    kind: member.kind,
    display_name: member.display_name,
    attention_mode: member.attention_mode,
    ...(member.participant_id ? { participant_id: member.participant_id } : {}),
  };
}

export function buildRoomCreateRequest(draft: RoomCreateDraft): RoomCreateRequest {
  const name = draft.name.trim();
  if (!name) throw new Error('room name is required');
  const members: RoomMemberInput[] = [];
  if (draft.user) members.push({ ...draft.user, id: draft.user.id.trim() });
  if (draft.main) {
    members.push({
      id: 'main',
      kind: 'main',
      display_name: draft.main.display_name?.trim() || 'main',
      attention_mode: draft.main.attention_mode || 'immediate',
    });
  }
  for (const sprite of draft.sprites) {
    const id = sprite.id.trim();
    if (!id) continue;
    members.push(spriteInput(sprite));
  }
  return {
    name,
    description: (draft.description || '').trim(),
    members: dedupeMembers(members),
    default_unmentioned_policy: draft.defaultPolicy,
    max_auto_hops: normalizeMaxAutoHops(draft.maxAutoHops),
  };
}

function spriteMemberId(member: RoomMember): string {
  if (member.kind !== 'sprite') return member.id;
  const participant = member.participant_id?.trim() || '';
  return participant.startsWith('sprite:') ? participant.slice('sprite:'.length) : member.id;
}

export function roomMemberSpriteId(member: RoomMember): string | null {
  if (member.kind !== 'sprite') return null;
  return spriteMemberId(member);
}

export function buildRoomUpdateRequest(draft: RoomUpdateDraft): RoomUpdateRequest {
  const name = draft.name.trim();
  if (!name) throw new Error('room name is required');
  const selected = new Set(draft.selectedSpriteIds.map(id => id.trim()).filter(Boolean));
  const catalog = new Map(draft.spriteCatalog.map(sprite => [sprite.id.trim(), sprite]));
  const members: RoomMemberInput[] = [];
  for (const member of draft.existingMembers) {
    if (member.kind === 'user' || member.kind === 'local_agent') {
      members.push(existingMemberInput(member));
      continue;
    }
    if (member.kind === 'main') {
      if (draft.includeMain) members.push(existingMemberInput(member));
      continue;
    }
    if (member.kind === 'sprite' && selected.has(spriteMemberId(member))) {
      members.push(existingMemberInput(member));
    }
  }
  if (draft.includeMain && !members.some(member => member.kind === 'main')) {
    members.push({
      id: 'main',
      kind: 'main',
      display_name: draft.mainDisplayName?.trim() || 'main',
      attention_mode: 'immediate',
    });
  }
  const present = new Set(members.map(member => member.id));
  for (const spriteId of selected) {
    if (present.has(spriteId)) continue;
    const sprite = catalog.get(spriteId);
    if (sprite) {
      members.push(spriteInput(sprite));
      present.add(spriteId);
    }
  }
  return {
    name,
    description: (draft.description || '').trim(),
    members: dedupeMembers(members),
    default_unmentioned_policy: draft.defaultPolicy,
    max_auto_hops: normalizeMaxAutoHops(draft.maxAutoHops),
  };
}

export function roomSenderMember(room: RoomRecord): RoomMember | null {
  return room.members.find(member => member.kind === 'user') || null;
}

export function roomUserMembers(room: RoomRecord): RoomMember[] {
  return room.members.filter(member => member.kind === 'user');
}

export function buildRoomMessageRequest(
  content: string,
  sender: RoomMember | null,
): RoomMessageRequest {
  const text = content.trim();
  if (!text) throw new Error('message content is required');
  if (!sender) throw new Error('room has no user member');
  return {
    content: text,
    sender_id: sender.id,
    sender_name: sender.display_name,
  };
}

export function attentionOwnerPath(ownerId: string, action: 'lock' | 'policy' | 'rollback'): string {
  const owner = ownerId.trim();
  if (!ATTENTION_OWNER_PATTERN.test(owner)) throw new Error('invalid attention owner');
  return `/api/admin/attention/${encodeURIComponent(owner)}/${action}`;
}

export function roomApiPath(roomId = '', suffix = ''): string {
  const base = roomId.trim()
    ? `/api/rooms/${encodeURIComponent(roomId.trim())}`
    : '/api/rooms';
  return suffix ? `${base}/${suffix}` : base;
}

export function weightEntries(record: Record<string, number>): Array<{ key: string; value: number }> {
  return Object.entries(record)
    .map(([key, value]) => ({ key, value }))
    .sort((left, right) => Math.abs(right.value) - Math.abs(left.value) || left.key.localeCompare(right.key));
}

export function formatWeight(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '0.00';
}

export function decisionPreview(content: string, limit = 160): string {
  const compact = content.replace(/\s+/g, ' ').trim();
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
}
