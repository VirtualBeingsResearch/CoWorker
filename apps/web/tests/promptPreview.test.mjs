import assert from 'node:assert/strict';
import test from 'node:test';

import { renderPromptPreview } from '../src/admin/promptPreview.ts';

const sections = [
  {
    name: 'OVERLAY',
    variable: 'OVERLAY',
    content_variable: 'OVERLAY_CONTENT',
    full_text: 'Stay focused on API latency.',
    content: 'Stay focused on API latency.',
    available: true,
  },
  {
    name: 'IDENTITY',
    variable: 'IDENTITY',
    content_variable: 'IDENTITY_CONTENT',
    full_text: '[IDENTITY]\nYou are Atlas.',
    content: 'You are Atlas.',
    available: true,
  },
  {
    name: 'THINKING',
    variable: 'THINKING',
    content_variable: 'THINKING_CONTENT',
    full_text: '',
    content: '',
    available: false,
  },
  {
    name: 'GUIDELINES',
    variable: 'GUIDELINES',
    content_variable: 'GUIDELINES_CONTENT',
    full_text: '[GUIDELINES]\nCall a tool.',
    content: 'Call a tool.',
    available: true,
  },
];

test('renders whole sections, body-only sections, escaped tokens, and omits unavailable sections', () => {
  const result = renderPromptPreview(
    '{{OVERLAY}}\n\n{{IDENTITY_CONTENT}}\n\n{{THINKING}}\n\n{{GUIDELINES}}\n\nLiteral \\{{IDENTITY}}',
    sections,
    { defaultTemplate: '{{OVERLAY}}\n\n{{IDENTITY}}\n\n{{GUIDELINES}}' },
  );
  assert.deepEqual(result.issues, []);
  assert.equal(result.usedDefault, false);
  assert.equal(
    result.text,
    'Stay focused on API latency.\n\nYou are Atlas.\n\n[GUIDELINES]\nCall a tool.\n\nLiteral {{IDENTITY}}',
  );
  assert.equal(result.lines, 8);
  assert.equal(result.characters, result.text.length);
});

test('falls back to default template when draft is blank and fallbackToDefault is enabled', () => {
  const result = renderPromptPreview('   ', sections, {
    defaultTemplate: '{{OVERLAY}}\n\n{{IDENTITY}}',
    fallbackToDefault: true,
    mandatoryVariables: ['IDENTITY', 'GUIDELINES'],
  });
  assert.equal(result.usedDefault, true);
  assert.deepEqual(result.issues, []);
  assert.equal(result.text, 'Stay focused on API latency.\n\n[IDENTITY]\nYou are Atlas.');
});

test('reports unknown, standalone, duplicate, conflicting, and missing mandatory variables', () => {
  const result = renderPromptPreview(
    'Prefix {{IDENTITY}}\n{{IDENTITY}}\n{{IDENTITY_CONTENT}}\n{{NO_SUCH_VAR}}',
    sections,
    {
      defaultTemplate: '{{IDENTITY}}\n\n{{GUIDELINES}}',
      mandatoryVariables: ['IDENTITY', 'GUIDELINES'],
    },
  );
  const codes = result.issues.map(issue => issue.code);
  assert.ok(codes.includes('standalone_variable'));
  assert.ok(codes.includes('duplicate_variable'));
  assert.ok(codes.includes('conflicting_variable'));
  assert.ok(codes.includes('unknown_variable'));
  assert.ok(codes.includes('missing_mandatory'));
});
