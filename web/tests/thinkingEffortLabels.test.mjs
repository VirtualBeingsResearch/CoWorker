import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const providerSettings = await readFile(new URL('../src/admin/providerSettings.ts', import.meta.url), 'utf8');
const catalog = await readFile(new URL('../src/i18n/catalog.ts', import.meta.url), 'utf8');

// The API keeps provider-native enum values; the menu must not show them raw.
const labels = [
  ["''", 'Provider 默认', 'Provider default'],
  ['none', '关闭思考', 'Thinking off'],
  ['minimal', '极低', 'Very low'],
  ['low', '低', 'Low'],
  ['medium', '中', 'Medium'],
  ['high', '高', 'High'],
  ['xhigh', '极高', 'Very high'],
  ['max', '最高', 'Maximum'],
];

test('thinking effort options read as a localized scale instead of raw enums', () => {
  assert.match(providerSettings, /label: t\(THINKING_EFFORT_LABELS\[level\] \|\| level\)/);
  for (const [value, label] of labels) {
    assert.match(providerSettings, new RegExp(`^\\s*${value}: '${label}',`, 'm'));
  }
});

test('every thinking effort label has its English catalog entry', () => {
  for (const [, label, english] of labels) {
    assert.match(catalog, new RegExp(`^  '${label}': '${english}',`, 'm'), label);
  }
});
