import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CHAT_OPTIMISTIC_WINDOW_MS,
  SPRITE_BUBBLE_STATUS_LABEL,
  SPRITE_ERROR_TEXT,
  SPRITE_LOG_TYPE_LABEL,
  SPRITE_MESSAGE_ROLE_LABEL,
  SPRITE_PROMPT_VARIABLE_DESCRIPTIONS,
  SPRITE_TABS,
  SPRITE_TASK_STATUS_LABEL,
  mergeDirectChatMessages,
  normalizeDirectChatMessages,
  sortSprites,
  spriteActiveCount,
  spriteApiPath,
  spriteChatCanSend,
  spriteChatCursor,
  spriteChatThinking,
  spriteIsPromotable,
  spriteMatchesQuery,
  spriteMessageText,
  spriteModelLabel,
  spriteParticipantGrant,
  spriteStatus,
  spriteStatusLabel,
} from '../src/admin/sprites.ts';

const manifest = {
  id: 'spr_atlas',
  name: 'Atlas',
  name_meaning: 'holds the sky',
  role: 'Keeps records',
  status: 'active',
  system_prompt_overlay: '',
  prompt_template: '',
  bound_participants: [],
  provider: '',
  model: '',
  thinking_effort: null,
  palaces: [],
  workspace_path: '/workspace/demo',
  authorized_participants: [],
  promoted_from_bubble_id: null,
  allow_tick: false,
  enable_periodic_subconscious: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  archived_at: null,
};

function runtime(overrides = {}) {
  return {
    status: 'active',
    loaded: true,
    sleeping: false,
    active_bubbles: 0,
    task_count: 0,
    alarm_count: 0,
    short_term_messages: 0,
    memory_tree_nodes: 0,
    cycle_count: 0,
    current_provider: 'mock',
    current_model: 'm1',
    direct_message_count: 0,
    ...overrides,
  };
}

test('maps manifest and runtime state to one status', () => {
  assert.equal(spriteStatus({ manifest, runtime: runtime() }), 'active');
  assert.equal(
    spriteStatus({ manifest, runtime: runtime({ status: 'sleeping', sleeping: true }) }),
    'sleeping',
  );
  assert.equal(
    spriteStatus({
      manifest: { ...manifest, status: 'archived', archived_at: '2026-01-02T00:00:00.000Z' },
      runtime: runtime({ status: 'archived', loaded: false, sleeping: false }),
    }),
    'archived',
  );
  assert.equal(spriteStatusLabel('active'), '活跃');
  assert.equal(spriteStatusLabel('sleeping'), '休眠');
  assert.equal(spriteStatusLabel('archived'), '已归档');
});

test('shows the effective model and inherited fallback', () => {
  assert.equal(spriteModelLabel({ manifest, runtime: runtime() }), 'mock/m1');
  assert.equal(
    spriteModelLabel({
      manifest: { ...manifest, provider: 'anthropic', model: 'claude-demo' },
      runtime: runtime({ current_provider: '', current_model: '' }),
    }),
    'anthropic/claude-demo',
  );
  assert.equal(
    spriteModelLabel({
      manifest: { ...manifest, provider: '', model: '' },
      runtime: runtime({ current_provider: '', current_model: '' }),
    }),
    '—',
  );
});

test('offers promotion only for ordinary non-terminal bubbles', () => {
  assert.equal(spriteIsPromotable({ status: 'running' }), true);
  assert.equal(spriteIsPromotable({ status: 'done' }), true);
  assert.equal(spriteIsPromotable({ status: 'cancelled' }), false);
  assert.equal(spriteIsPromotable({ status: 'promoted', promoted_sprite_id: 'spr_x' }), false);
  assert.equal(spriteIsPromotable({ status: 'done', promoted_sprite_id: 'spr_x' }), false);
  assert.equal(spriteIsPromotable({ status: 'done', mode: 'explore' }), false);
});

test('deduplicates and chronologically merges direct-chat pages', () => {
  const older = {
    id: 'dmsg_1',
    role: 'caretaker',
    participant_id: 'admin:direct',
    content: 'hello',
    timestamp: '2026-01-01T00:00:00.000Z',
    conversation_id: null,
    attachments: [],
  };
  const newer = {
    ...older,
    id: 'dmsg_2',
    role: 'sprite',
    participant_id: 'sprite:spr_atlas',
    content: 'hi',
    timestamp: '2026-01-01T00:00:05.000Z',
  };
  assert.deepEqual(mergeDirectChatMessages([newer], [older]), [older, newer]);
  assert.deepEqual(mergeDirectChatMessages([older], [older, newer]), [older, newer]);
  assert.deepEqual(mergeDirectChatMessages([], []), []);
});

test('normalizes and rejects malformed direct-chat payloads', () => {
  const normalized = normalizeDirectChatMessages([
    {
      id: 'dmsg_1',
      role: 'caretaker',
      participant_id: 'admin:direct',
      content: 'hello',
      timestamp: '2026-01-01T00:00:00.000Z',
      conversation_id: null,
      attachments: [],
    },
    { id: 'bad', role: 'system', content: 'ignore me' },
    { id: 'bad2', role: 'sprite' },
    null,
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].content, 'hello');
  assert.deepEqual(normalizeDirectChatMessages(undefined), []);
});

test('encodes sprite ids and refuses archived chat sends', () => {
  assert.equal(spriteApiPath('spr_atlas'), '/api/admin/sprites/spr_atlas');
  assert.equal(
    spriteApiPath('spr_atlas', '/messages?limit=5'),
    '/api/admin/sprites/spr_atlas/messages?limit=5',
  );
  assert.match(spriteApiPath('spr a/b'), /spr%20a%2Fb/);
  assert.equal(spriteChatCanSend('active'), true);
  assert.equal(spriteChatCanSend('sleeping'), true);
  assert.equal(spriteChatCanSend('archived'), false);
});

test('validates external participants without accepting host control addresses', () => {
  assert.equal(spriteParticipantGrant('  wecom:group:proj1 '), 'wecom:group:proj1');
  assert.equal(spriteParticipantGrant('wecom:group:*'), 'wecom:group:*');
  assert.equal(spriteParticipantGrant('openai:control'), null);
  assert.equal(spriteParticipantGrant('Weixin:Control'), null);
  assert.equal(spriteParticipantGrant('   '), null);
});

test('counts non-archived sprites and flattens message content', () => {
  const items = [
    { manifest, runtime: runtime() },
    { manifest: { ...manifest, id: 'spr_sleep' }, runtime: runtime({ status: 'sleeping', sleeping: true }) },
    { manifest: { ...manifest, id: 'spr_old', status: 'archived' }, runtime: runtime({ status: 'archived' }) },
  ];
  assert.equal(spriteActiveCount(items), 2);
  assert.equal(spriteMessageText('plain'), 'plain');
  assert.equal(spriteMessageText([{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]), 'one\ntwo');
  assert.equal(spriteMessageText({ ok: true }), '{"ok":true}');
  assert.equal(spriteMessageText(null), '');
});

test('orders the directory active, sleeping, archived, newest change first', () => {
  const items = [
    { manifest: { ...manifest, id: 'spr_archived', status: 'archived', updated_at: '2026-03-01T00:00:00.000Z' }, runtime: runtime({ status: 'archived' }) },
    { manifest: { ...manifest, id: 'spr_older', updated_at: '2026-01-01T00:00:00.000Z' }, runtime: runtime() },
    { manifest: { ...manifest, id: 'spr_newer', updated_at: '2026-02-01T00:00:00.000Z' }, runtime: runtime() },
    { manifest: { ...manifest, id: 'spr_sleep', updated_at: '2026-04-01T00:00:00.000Z' }, runtime: runtime({ status: 'sleeping', sleeping: true }) },
  ];
  assert.deepEqual(
    sortSprites(items).map(item => item.manifest.id),
    ['spr_newer', 'spr_older', 'spr_sleep', 'spr_archived'],
  );
  // The input is not reordered in place.
  assert.equal(items[0].manifest.id, 'spr_archived');
});

test('searches a sprite by its name, meaning, or role', () => {
  const item = { manifest, runtime: runtime() };
  assert.equal(spriteMatchesQuery(item, ''), true);
  assert.equal(spriteMatchesQuery(item, 'atl'), true);
  assert.equal(spriteMatchesQuery(item, 'SKY'), true);
  assert.equal(spriteMatchesQuery(item, 'records'), true);
  assert.equal(spriteMatchesQuery(item, 'nothing'), false);
});

test('shows a sprite thinking while it is in a turn or has not answered yet', () => {
  const caretaker = {
    id: 'dmsg_1',
    role: 'caretaker',
    participant_id: 'admin:direct',
    content: 'hello',
    timestamp: '2026-01-01T00:00:00.000Z',
    conversation_id: null,
    attachments: [],
  };
  const reply = { ...caretaker, id: 'dmsg_2', role: 'sprite', participant_id: 'sprite:spr_atlas', content: 'hi' };
  const justAfter = Date.parse('2026-01-01T00:00:10.000Z');
  // The runtime is the authority while a turn runs.
  assert.equal(spriteChatThinking([reply], true, justAfter), true);
  assert.equal(spriteChatThinking([], true, justAfter), true);
  // A caretaker turn not yet answered reads as thinking for a while, then gives up.
  assert.equal(spriteChatThinking([reply, caretaker], false, justAfter), true);
  assert.equal(spriteChatThinking([reply, caretaker], false, justAfter + CHAT_OPTIMISTIC_WINDOW_MS), false);
  assert.equal(spriteChatThinking([caretaker, reply], false, justAfter), false);
  assert.equal(spriteChatThinking([], false, justAfter), false);
  // The cursor for the next poll is the newest message held.
  assert.equal(spriteChatCursor([caretaker, reply]), 'dmsg_2');
  assert.equal(spriteChatCursor([]), null);
});

test('names every sprite tab and the status of every task, bubble, role, and log', () => {
  assert.deepEqual([...SPRITE_TABS], ['chat', 'overview', 'memory', 'tasks', 'bubbles', 'logs']);
  for (const status of ['pending', 'in_progress', 'completed', 'cancelled']) {
    assert.ok(SPRITE_TASK_STATUS_LABEL[status], `task status ${status}`);
  }
  for (const role of ['system', 'user', 'assistant', 'tool']) {
    assert.ok(SPRITE_MESSAGE_ROLE_LABEL[role], `message role ${role}`);
  }
  for (const status of ['running', 'waiting', 'done', 'error', 'cancelled', 'timeout', 'interrupted', 'promoted']) {
    assert.ok(SPRITE_BUBBLE_STATUS_LABEL[status], `bubble status ${status}`);
  }
  for (const type of ['message_in', 'thinking_start', 'llm_response', 'tool_call', 'tool_result', 'system_prompt', 'memory_compression']) {
    assert.ok(SPRITE_LOG_TYPE_LABEL[type], `log type ${type}`);
  }
  // Every template variable the server offers has a description.
  for (const variable of ['OVERLAY', 'IDENTITY', 'PARTNERSHIP', 'GUIDELINES', 'AUTHORIZATION', 'THINKING', 'ENVIRONMENT', 'LANGUAGE_POLICY', 'CHANNELS', 'SKILLS', 'PALACES']) {
    assert.ok(SPRITE_PROMPT_VARIABLE_DESCRIPTIONS[variable], `variable ${variable}`);
  }
});

test('words every refusal the server names by code', () => {
  for (const code of [
    'sprite.name_required', 'sprite.name_too_long', 'sprite.name_taken', 'sprite.name_is_host', 'sprite.name_reserved',
    'sprite.prompt_template_invalid', 'sprite.transfer_participant_required', 'sprite.transfer_forbidden_address',
    'sprite.transfer_archived', 'sprite.transfer_bubble_owns', 'sprite.transfer_other_sprite', 'sprite.max_active',
    'sprite.provider_unknown', 'sprite.not_found', 'sprite.already_exists', 'sprite.messaging.archived', 'sprite.messaging.not_loaded',
    'api.admin.sprite_capacity', 'api.admin.sprite_archived', 'api.admin.sprite_authorize_control',
  ]) {
    assert.ok(SPRITE_ERROR_TEXT[code], `code ${code}`);
  }
  // The parameters the server sends are the ones the wording interpolates.
  assert.match(SPRITE_ERROR_TEXT['sprite.name_taken'], /\{\{name\}\}/);
  assert.match(SPRITE_ERROR_TEXT['sprite.name_taken'], /\{\{names\}\}/);
  assert.match(SPRITE_ERROR_TEXT['sprite.transfer_bubble_owns'], /\{\{bubble\}\}/);
});
