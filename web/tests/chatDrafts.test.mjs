import assert from 'node:assert/strict';
import test from 'node:test';

import {
  chatDraftStorageKey,
  loadChatDrafts,
  saveChatDrafts,
  setTargetDraft,
} from '../src/lib/chatDrafts.ts';
import {
  composerDocumentFromText,
  composerDocumentToText,
  emptyComposerDocument,
} from '../../packages/ui/src/patterns/composerDocument.ts';

function memoryStorage() {
  const data = new Map();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
  };
}

test('isolates and persists drafts per clientId and target including inline sprite tokens', () => {
  const storage = memoryStorage();
  assert.equal(chatDraftStorageKey('abc'), 'coworker-web-chat-drafts:abc');

  const spriteDoc = {
    segments: [
      { type: 'text', text: '问下 ' },
      { type: 'token', kind: 'mention', id: 'spr_atlas', label: '@Atlas', text: '@Atlas' },
      { type: 'text', text: ' 进度' },
    ],
  };

  let drafts = {};
  drafts = setTargetDraft(drafts, 'main', spriteDoc);
  drafts = setTargetDraft(drafts, 'sprite:spr_atlas', composerDocumentFromText('只发给 Atlas'));
  saveChatDrafts('abc', drafts, storage);

  const loaded = loadChatDrafts('abc', storage);
  assert.deepEqual(loaded.main, spriteDoc);
  assert.equal(composerDocumentToText(loaded['sprite:spr_atlas']), '只发给 Atlas');
  assert.deepEqual(loadChatDrafts('other-client', storage), {});

  // Clearing a target removes it cleanly from persisted state.
  drafts = setTargetDraft(drafts, 'main', emptyComposerDocument());
  saveChatDrafts('abc', drafts, storage);
  const afterClear = loadChatDrafts('abc', storage);
  assert.equal(afterClear.main, undefined);
  assert.equal(composerDocumentToText(afterClear['sprite:spr_atlas']), '只发给 Atlas');
});

test('handles corrupt storage payloads without throwing', () => {
  const storage = memoryStorage();
  storage.setItem(chatDraftStorageKey('broken'), '{not valid json');
  assert.deepEqual(loadChatDrafts('broken', storage), {});
});
