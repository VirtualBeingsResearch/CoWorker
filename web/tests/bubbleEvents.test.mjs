import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bubbleRecordKey,
  bubbleTokenTotal,
  mergeBubbleEvent,
  mergeBubbleSnapshot,
  parseBubbleLifecycleEvent,
  parseBubbleSnapshot,
  splitSseBuffer,
} from '../src/admin/bubbleEvents.ts';

const snapshot = {
  bubbles: [
    { id: 'bbl_1', status: 'running', activity: 'thinking' },
    { id: 'bbl_2', status: 'waiting', activity: 'waiting' },
  ],
};

const lifecycle = {
  kind: 'activity',
  ts: '2026-11-30T12:00:00.000Z',
  scope: 'bubbles',
  bubble: { id: 'bbl_1', status: 'running', activity: 'tool:read_file' },
  detail: { source: 'test' },
};

test('splits SSE frames across arbitrary chunk boundaries', () => {
  const text =
    ': keepalive\n\n' +
    `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n` +
    `event: bubble\ndata: ${JSON.stringify(lifecycle)}\n\n` +
    'event: snapshot\ndata: {"bubbles":[]}\n\n';
  let buffer = '';
  const frames = [];
  for (const chunk of text.split('')) {
    buffer += chunk;
    const result = splitSseBuffer(buffer);
    frames.push(...result.frames);
    buffer = result.rest;
  }
  assert.equal(buffer, '');
  assert.equal(frames.length, 3);
  assert.deepEqual(parseBubbleSnapshot(frames[0]), snapshot.bubbles);
  assert.deepEqual(parseBubbleLifecycleEvent(frames[1]), lifecycle);
  assert.deepEqual(parseBubbleSnapshot(frames[2]), []);
});

test('drops malformed or unknown SSE payloads instead of breaking the stream', () => {
  assert.equal(parseBubbleLifecycleEvent({ event: 'bubble', data: '{' }), null);
  assert.equal(
    parseBubbleLifecycleEvent({ event: 'bubble', data: '{"kind":"unknown","scope":"bubbles","bubble":{}}' }),
    null,
  );
  assert.equal(parseBubbleSnapshot({ event: 'snapshot', data: '{"bubbles":null}' }), null);
  assert.equal(parseBubbleSnapshot({ event: 'bubble', data: '{"bubbles":[]}' }), null);
});

test('merges snapshots and live events without losing history or topology', () => {
  let records = [{ id: 'bbl_1', status: 'running', activity: 'idle' }];
  records = mergeBubbleSnapshot(
    records,
    [
      { id: 'bbl_1', status: 'waiting', activity: 'waiting' },
      {
        id: 'bbl_2',
        status: 'running',
        activity: 'thinking',
        parent_id: 'bbl_1',
        root_id: 'bbl_1',
        depth: 2,
        token_usage: { input_tokens: 7, output_tokens: 5, cached_tokens: 2 },
      },
      { id: 'bbl_3', status: 'done', activity: 'idle' },
    ],
    'bubbles',
  );

  const first = records.find(record => record.id === 'bbl_1');
  assert.equal(first.status, 'waiting');
  assert.equal(first.activity, 'waiting');
  const child = records.find(record => record.id === 'bbl_2');
  assert.equal(child.parent_id, 'bbl_1');
  assert.equal(child.depth, 2);
  assert.equal(bubbleTokenTotal(child), 12);
  assert.equal(bubbleTokenTotal({}), 0);

  records = mergeBubbleEvent(
    records,
    {
      kind: 'activity',
      ts: '2026-11-30T12:00:01.000Z',
      scope: 'bubbles',
      bubble: { id: 'bbl_1', status: 'running', activity: 'tool:read_file' },
    },
    'bubbles',
  );
  assert.equal(records.find(record => record.id === 'bbl_1').activity, 'tool:read_file');

  // Events from another scope do not mutate the current list.
  const same = mergeBubbleEvent(
    records,
    {
      kind: 'done',
      ts: '2026-11-30T12:00:02.000Z',
      scope: 'subconscious',
      bubble: { id: 'bbl_1', status: 'done' },
    },
    'bubbles',
  );
  assert.equal(same, records);

  records = mergeBubbleEvent(
    records,
    {
      kind: 'done',
      ts: '2026-11-30T12:00:03.000Z',
      scope: 'bubbles',
      bubble: { id: 'bbl_4', status: 'done' },
    },
    'bubbles',
  );
  assert.equal(records.at(-1).id, 'bbl_4');
});

test('addresses subconscious records by their bubble_id_mode log id', () => {
  assert.equal(bubbleRecordKey({ id: 'bbl_1', mode: 'explore' }, 'subconscious'), 'bbl_1_explore');
  assert.equal(bubbleRecordKey({ id: 'bbl_1', mode: 'explore' }, 'bubbles'), 'bbl_1');
  assert.equal(bubbleRecordKey({}, 'bubbles'), '');
  assert.equal(bubbleRecordKey({ id: 'bbl_1', log_id: 'bbl_1_explore', mode: 'explore' }, 'subconscious'), 'bbl_1_explore');

  const merged = mergeBubbleEvent(
    [],
    {
      kind: 'spawned',
      ts: '2026-11-30T12:00:00.000Z',
      scope: 'subconscious',
      bubble: { id: 'bbl_9', mode: 'explore', status: 'running', activity: 'thinking' },
    },
    'subconscious',
  );
  assert.equal(merged[0].log_id, 'bbl_9_explore');
});
