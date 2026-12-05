import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  ATTENTION_MODE_LABEL,
  ATTENTION_ROUTE_LABEL,
  ATTENTION_RULE_KIND_LABEL,
  FEEDBACK_VERDICT_LABEL,
  ROOM_MEMBER_KIND_LABEL,
  ROOM_POLICY_LABEL,
  SPEAKER_KIND_LABEL,
  attentionOwnerPath,
  buildAttentionChannelRows,
  buildChannelModeRequest,
  buildFocusRequest,
  buildLockRequest,
  buildRollbackRequest,
  buildRoomCreateRequest,
  buildRoomUpdateRequest,
  focusDraftState,
  normalizeAttentionSnapshot,
  normalizeRoomMessages,
  normalizeRooms,
  normalizeUnreadChannels,
  roomApiPath,
  roomMemberSpriteId,
  unreadTotal,
  withFocusDraft,
} from '../src/admin/attention/model.ts';

const catalogSource = await readFile(new URL('../src/i18n/catalog.ts', import.meta.url), 'utf8');
const catalogKeys = new Set(
  [...catalogSource.matchAll(/^\s*'((?:[^'\\]|\\.)*)'\s*:/gm)].map(match => match[1]),
);

test('normalizes owners, locks, weights, rules, feedback, and decisions', () => {
  const snapshot = normalizeAttentionSnapshot({
    generated_at: '2026-04-01T10:00:00.000Z',
    owners: [
      {
        owner_id: 'sprite:spr_atlas',
        version: '3',
        active_focus: [' release '],
        feedback_stats: { helpful: '2', false_positive: 1, missed_urgent: 0, ok_deferred: 4 },
      },
      {
        owner_id: 'main',
        version: 7,
        updated_at: '2026-04-01T09:00:00.000Z',
        l0_locks: {
          'wecom:group:release': { mode: 'digest', reason: ' ship window ' },
          invalid: { mode: 'nope', reason: 'ignored' },
        },
        channel_defaults: { 'wecom:group:release': 'immediate', bad: 'nope' },
        sender_weights: { alice: '0.45', bob: 'oops' },
        channel_weights: { 'wecom:group:release': -0.2 },
        active_focus: [' release ', '', 'regression'],
        rules: [
          { id: 'rule-1', kind: 'keyword', pattern: ' deploy ', delta: 0.2, route: 'immediate' },
          { id: 'rule-2', kind: 'sender', pattern: 'alice', enabled: false },
          { id: 'invalid', kind: 'unknown', pattern: 'x' },
        ],
        history_versions: [1, 2, 2, '3'],
        feedback_stats: {
          helpful: 4,
          false_positive: 2,
          missed_urgent: 1,
          ok_deferred: 3,
          recent_samples: [{ event_id: 'e1', verdict: 'helpful', at: '2026-04-01T09:00:00.000Z' }],
        },
        recent_decisions: [
          {
            at: '2026-04-01T09:30:00.000Z',
            decision: {
              event_id: 'e1',
              salience: 0.82,
              route: 'immediate',
              locked_by_l0: true,
              reasons: [{ factor: 'mention', delta: 0.5, detail: '@main' }],
            },
            input: {
              event_id: 'e1',
              channel_key: 'wecom:group:release',
              channel_label: 'Release room',
              speaker_name: 'Alice',
              content: 'deploy now',
              unread_count: 3,
            },
          },
        ],
      },
    ],
  });

  assert.equal(snapshot.generated_at, '2026-04-01T10:00:00.000Z');
  assert.deepEqual(snapshot.owners.map(owner => owner.owner_id), ['main', 'sprite:spr_atlas']);
  const main = snapshot.owners[0];
  assert.equal(main.version, 7);
  assert.deepEqual(main.l0_locks, { 'wecom:group:release': { mode: 'digest', reason: 'ship window' } });
  assert.deepEqual(main.channel_defaults, { 'wecom:group:release': 'immediate' });
  assert.deepEqual(main.sender_weights, { alice: 0.45 });
  assert.deepEqual(main.channel_weights, { 'wecom:group:release': -0.2 });
  assert.deepEqual(main.active_focus, ['release', 'regression']);
  assert.equal(main.rules.length, 2);
  assert.equal(main.rules[0].route, 'immediate');
  assert.equal(main.rules[1].enabled, false);
  assert.deepEqual(main.history_versions, [1, 2, 3]);
  assert.equal(main.feedback_stats.helpful, 4);
  assert.equal(main.recent_decisions[0].decision.salience, 0.82);
  assert.equal(main.recent_decisions[0].decision.locked_by_l0, true);
  assert.deepEqual(main.recent_decisions[0].decision.reasons, [
    { factor: 'mention', delta: 0.5, detail: '@main' },
  ]);
  assert.equal(snapshot.owners[1].feedback_stats.false_positive, 1);
});

test('builds channel rows from locks, defaults, and unread summaries', () => {
  const owner = normalizeAttentionSnapshot({
    owners: [{
      owner_id: 'main',
      channel_defaults: { 'wecom:quiet': 'badge' },
      l0_locks: { 'wecom:release': { mode: 'immediate', reason: 'ship' } },
    }],
  }).owners[0];
  const channels = normalizeUnreadChannels({
    channels: [
      { channel_key: 'wecom:release', channel_label: 'Release', unread_count: 2, locked: true, attention_mode: 'immediate' },
      { channel_key: 'wecom:quiet', channel_label: 'Quiet', unread_count: 5, attention_mode: 'badge' },
      { channel_key: 'wecom:new', unread_count: 1, attention_mode: 'digest' },
    ],
  });
  assert.equal(unreadTotal(channels), 8);
  const rows = buildAttentionChannelRows(owner, channels);
  assert.deepEqual(rows.map(row => row.channel_key), ['wecom:release', 'wecom:quiet', 'wecom:new']);
  assert.equal(rows[0].locked, true);
  assert.equal(rows[0].reason, 'ship');
  assert.equal(rows[1].mode, 'badge');
  assert.equal(rows[2].mode, 'digest');
  assert.equal(rows[0].latest_seq, 0);
  assert.equal(rows[0].last_read_seq, 0);
});

test('constructs attention lock, focus, mode, rollback, and path requests', () => {
  assert.deepEqual(buildLockRequest(' wecom:group:release ', 'digest', ' ship window '), {
    channel_key: 'wecom:group:release',
    mode: 'digest',
    reason: 'ship window',
  });
  assert.deepEqual(buildLockRequest('wecom:group:release', null), {
    channel_key: 'wecom:group:release',
    mode: null,
  });
  assert.throws(() => buildLockRequest('', 'badge'));
  assert.deepEqual(buildFocusRequest([' release ', '', 'release', 'regression']), {
    active_focus: ['release', 'regression'],
  });
  assert.deepEqual(buildChannelModeRequest(' wecom:quiet ', 'badge'), {
    channel_key: 'wecom:quiet',
    mode: 'badge',
  });
  assert.deepEqual(buildRollbackRequest(4), { version: 4 });
  assert.throws(() => buildRollbackRequest(0));
  assert.equal(
    attentionOwnerPath('sprite:spr_atlas', 'lock'),
    '/api/admin/attention/sprite%3Aspr_atlas/lock',
  );
  assert.equal(roomApiPath(), '/api/rooms');
  assert.equal(roomApiPath('release room', 'messages'), '/api/rooms/release%20room/messages');
});

test('normalizes rooms, messages, and member modes', () => {
  const rooms = normalizeRooms({
    rooms: [
      {
        id: 'release',
        name: 'Release room',
        members: [
          { id: 'alice', kind: 'user', display_name: 'Alice' },
          { id: 'main', kind: 'main', attention_mode: 'immediate' },
          { id: 'spr_atlas', kind: 'sprite', display_name: 'Atlas', participant_id: 'sprite:spr_atlas', attention_mode: 'mention_only' },
          { id: 'local', kind: 'local_agent', display_name: 'Local' },
        ],
        default_unmentioned_policy: 'member_modes',
        max_auto_hops: 150,
        auto_hops_count: 2,
        created_at: '2026-04-01T00:00:00.000Z',
      },
      { id: '' },
    ],
  });
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].max_auto_hops, 100);
  assert.equal(rooms[0].members[2].attention_mode, 'mention_only');
  assert.equal(rooms[0].members[3].attention_mode, 'mention_only');
  assert.equal(roomMemberSpriteId(rooms[0].members[2]), 'spr_atlas');

  const messages = normalizeRoomMessages({
    messages: [
      { id: 2, seq: 2, channel_key: 'room:release', content: 'second', speaker_kind: 'sprite', mentions: ['main'] },
      { id: 1, seq: 1, channel_key: 'room:release', content: 'first', speaker_kind: 'user' },
    ],
  });
  assert.deepEqual(messages.map(message => message.content), ['first', 'second']);
  assert.deepEqual(messages[1].mentions, ['main']);
});

test('builds room creation and update requests with stable member identity', () => {
  const create = buildRoomCreateRequest({
    name: ' Release room ',
    description: ' shared work ',
    user: { id: 'caretaker', kind: 'user', display_name: 'Caretaker' },
    main: { display_name: 'Coworker' },
    sprites: [
      { id: 'spr_atlas', name: 'Atlas' },
      { id: 'spr_atlas', name: 'Duplicate Atlas' },
      { id: 'spr_bolt', name: 'Bolt' },
    ],
    defaultPolicy: 'member_modes',
    maxAutoHops: 150,
  });
  assert.equal(create.name, 'Release room');
  assert.equal(create.description, 'shared work');
  assert.equal(create.max_auto_hops, 100);
  assert.equal(create.default_unmentioned_policy, 'member_modes');
  assert.deepEqual(create.members.map(member => member.id), ['caretaker', 'main', 'spr_atlas', 'spr_bolt']);
  assert.deepEqual(create.members[2], {
    id: 'spr_atlas',
    kind: 'sprite',
    display_name: 'Atlas',
    participant_id: 'sprite:spr_atlas',
    attention_mode: 'mention_or_badge',
  });

  const update = buildRoomUpdateRequest({
    name: 'Release room',
    description: '',
    existingMembers: [
      { id: 'caretaker', kind: 'user', display_name: 'Caretaker', attention_mode: 'immediate' },
      { id: 'main', kind: 'main', display_name: 'Coworker', attention_mode: 'immediate' },
      { id: 'spr_atlas', kind: 'sprite', display_name: 'Atlas', participant_id: 'sprite:spr_atlas', attention_mode: 'digest' },
      { id: 'spr_old', kind: 'sprite', display_name: 'Old', attention_mode: 'mention_or_badge' },
      { id: 'local', kind: 'local_agent', display_name: 'Local', attention_mode: 'mention_only' },
    ],
    spriteCatalog: [
      { id: 'spr_atlas', name: 'Atlas' },
      { id: 'spr_bolt', name: 'Bolt' },
    ],
    selectedSpriteIds: ['spr_atlas', 'spr_bolt'],
    includeMain: false,
    defaultPolicy: 'main_only',
    maxAutoHops: -5,
  });
  assert.deepEqual(update.members.map(member => member.id), ['caretaker', 'spr_atlas', 'local', 'spr_bolt']);
  assert.equal(update.members.find(member => member.id === 'spr_atlas')?.attention_mode, 'digest');
  assert.equal(update.max_auto_hops, 0);
  assert.equal(update.default_unmentioned_policy, 'main_only');
});

test('keeps the care-station room transcript read-only', async () => {
  const page = await readFile(
    new URL('../src/admin/attention/AttentionRoomsPage.tsx', import.meta.url),
    'utf8',
  );
  // The console observes rooms; members speak from their own seat.
  assert.doesNotMatch(page, /postRoomMessage|room-send|发送消息|照看消息/);
  assert.match(page, /room-readonly/);
  assert.match(page, /fetchRoomMessages/);
});

test('treats a typed focus as an unsaved edit and never duplicates an entry', () => {
  assert.deepEqual(withFocusDraft([], '  回归测试 '), ['回归测试']);
  assert.deepEqual(withFocusDraft(['回归测试'], '回归测试'), ['回归测试']);
  assert.deepEqual(withFocusDraft(['发布检查'], ''), ['发布检查']);

  // Nothing typed, nothing changed: the save button stays idle.
  assert.deepEqual(focusDraftState([], [], ''), { next: [], duplicate: false, canSave: false });

  // Text that was never "added" is still saved, so it cannot be lost.
  assert.deepEqual(focusDraftState([], [], '线上告警复盘'), {
    next: ['线上告警复盘'],
    duplicate: false,
    canSave: true,
  });

  // Typing an entry that already exists asks for no change.
  const duplicate = focusDraftState(['发布检查'], ['发布检查'], '发布检查');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.canSave, false);

  // Removing an entry is a change even with an empty draft.
  assert.equal(focusDraftState([], ['发布检查'], '').canSave, true);
});

test('catalogs every attention and room label', () => {
  const labels = [
    ...Object.values(ATTENTION_MODE_LABEL),
    ...Object.values(ATTENTION_ROUTE_LABEL),
    ...Object.values(ATTENTION_RULE_KIND_LABEL),
    ...Object.values(FEEDBACK_VERDICT_LABEL),
    ...Object.values(ROOM_MEMBER_KIND_LABEL),
    ...Object.values(ROOM_POLICY_LABEL),
    ...Object.values(SPEAKER_KIND_LABEL),
    '主线',
    '精灵',
  ];
  assert.deepEqual([...new Set(labels)].filter(label => !catalogKeys.has(label)), []);
});

test('removes desktop release routes and wires the attention navigation entry', async () => {
  const adminApp = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(adminApp, /DesktopReleases|DesktopUpdateSettings|\/api\/desktop-updates|id: 'releases'|section === 'releases'/);
  assert.match(adminApp, /AttentionRoomsPage/);
  assert.match(adminApp, /id: 'attention', label: '注意力与群聊'/);
  assert.match(adminApp, /section === 'attention' && <AttentionRoomsPage/);
  assert.match(adminApp, /sections: \['identity', 'sprites', 'people', 'attention'\]/);
  assert.match(adminApp, /BOOTSTRAP_CONFIG_HIDDEN_GROUPS = new Set\(\['desktop_updates'\]\)/);
});

test('attention page reads authenticated snapshot, mailbox, and room endpoints', async () => {
  const page = await readFile(
    new URL('../src/admin/attention/AttentionRoomsPage.tsx', import.meta.url),
    'utf8',
  );
  const api = await readFile(new URL('../src/admin/attention/api.ts', import.meta.url), 'utf8');
  assert.match(api, /\/api\/attention\/snapshot/);
  assert.match(api, /\/api\/mailbox\/unread/);
  assert.match(api, /roomApiPath\(/);
  assert.match(page, /fetchCommunicationToken/);
  assert.match(page, /buildAttentionChannelRows/);
  assert.match(page, /setAttentionLock/);
  assert.match(page, /rollbackAttentionPolicy/);
});
