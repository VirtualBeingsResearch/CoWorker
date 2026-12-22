import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAIN_CHAT_TARGET,
  chatHistoryKey,
  clearUnreadCount,
  nextUnreadCount,
  parseInitialChatTarget,
  parseSpriteChatTarget,
  routeInboundChatTarget,
  spriteChatTarget,
  totalUnreadCount,
  unreadBadgeText,
} from '../src/lib/chatTargets.ts';

test('builds and parses canonical sprite chat targets', () => {
  assert.equal(MAIN_CHAT_TARGET, 'main');
  assert.equal(spriteChatTarget('spr_atlas'), 'sprite:spr_atlas');
  assert.equal(spriteChatTarget('  spr_atlas  '), 'sprite:spr_atlas');
  assert.equal(parseSpriteChatTarget('sprite:spr_atlas'), 'spr_atlas');
  assert.equal(parseSpriteChatTarget(' sprite:spr_atlas '), 'spr_atlas');
  assert.equal(parseSpriteChatTarget('main'), null);
  assert.equal(parseSpriteChatTarget('sprite:'), null);
  assert.equal(parseSpriteChatTarget('sprite:custom-id'), 'custom-id');
  assert.equal(parseSpriteChatTarget(undefined), null);
  assert.equal(parseSpriteChatTarget(42), null);
});

test('parses ?chat= deep links and falls back to the main line', () => {
  assert.equal(parseInitialChatTarget('?chat=sprite:spr_atlas'), 'sprite:spr_atlas');
  assert.equal(parseInitialChatTarget('?foo=1&chat=main'), 'main');
  assert.equal(parseInitialChatTarget('?chat=main'), 'main');
  assert.equal(parseInitialChatTarget('?chat=unknown'), 'main');
  assert.equal(parseInitialChatTarget('?chat=sprite:'), 'main');
  assert.equal(parseInitialChatTarget(''), 'main');
});

test('keeps the main-line history key stable and namespaces sprite threads', () => {
  assert.equal(chatHistoryKey('abc123', MAIN_CHAT_TARGET), 'coworker-web-chat-history:abc123');
  assert.equal(
    chatHistoryKey('abc123', 'sprite:spr_atlas'),
    'coworker-web-chat-history:abc123:sprite:spr_atlas',
  );
  assert.notEqual(
    chatHistoryKey('abc123', 'sprite:spr_a'),
    chatHistoryKey('abc123', 'sprite:spr_b'),
  );
});

test('routes only by top-level conversation_id and reads top-level actor fields', () => {
  assert.deepEqual(routeInboundChatTarget(null), {
    target: MAIN_CHAT_TARGET,
    actor: '',
    actorName: '',
    conversationId: null,
  });
  assert.deepEqual(
    routeInboundChatTarget({
      conversation_id: 'sprite:spr_atlas',
      actor: 'sprite:spr_atlas',
      actor_name: 'Atlas',
      extra: { sprite: { kind: 'direct' } },
    }),
    {
      target: 'sprite:spr_atlas',
      actor: 'sprite:spr_atlas',
      actorName: 'Atlas',
      conversationId: 'sprite:spr_atlas',
    },
  );
  // A handoff event's extra never moves a main-thread message to a sprite.
  assert.equal(
    routeInboundChatTarget({
      conversation_id: 'wecom:single:alice',
      extra: { sprite: { kind: 'handoff', phase: 'start' } },
    }).target,
    MAIN_CHAT_TARGET,
  );
  assert.equal(
    routeInboundChatTarget({ conversation_id: null, actor: 'main', actor_name: 'Aster' }).actorName,
    'Aster',
  );
});

test('counts unread messages per target and caps the launcher badge', () => {
  let counts = {};
  counts = nextUnreadCount(counts, MAIN_CHAT_TARGET, false);
  counts = nextUnreadCount(counts, 'sprite:spr_atlas', false);
  counts = nextUnreadCount(counts, 'sprite:spr_atlas', false);
  assert.deepEqual(counts, { main: 1, 'sprite:spr_atlas': 2 });
  assert.equal(totalUnreadCount(counts), 3);
  // The visible thread never accumulates unread.
  counts = nextUnreadCount(counts, 'sprite:spr_atlas', true);
  assert.equal(counts['sprite:spr_atlas'], 0);
  counts = clearUnreadCount(counts, MAIN_CHAT_TARGET);
  assert.equal(counts.main, 0);
  assert.equal(totalUnreadCount({ a: 0, b: 0 }), 0);
  assert.equal(totalUnreadCount({ a: 120, b: 90 }), 99);
  assert.equal(unreadBadgeText(0), '0');
  assert.equal(unreadBadgeText(9), '9');
  assert.equal(unreadBadgeText(99), '99+');
  assert.equal(unreadBadgeText(120), '99+');
});
