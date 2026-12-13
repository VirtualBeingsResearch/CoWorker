import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = name => readFile(new URL(`../src/admin/${name}.tsx`, import.meta.url), 'utf8');

test('first-run form retains a submit button and non-submitting catalog discovery', async () => {
  const bootstrap = await read('AdminBootstrap');
  assert.match(bootstrap, /<form\s+className="bootstrap-form"\s+onKeyDown=\{[^\n]*guardComposition\(event\.nativeEvent\)[^\n]*\}\s+onSubmit=\{submit\}/);
  assert.match(bootstrap, /<Button\b[^>]*\btype="submit"[^>]*disabled=\{submitting\b/);
  assert.match(bootstrap, /<Button\b[^>]*\btype="button"[^>]*\bonClick=\{\(\) => void discoverModels\(\)\}/);
});

test('pinned memory creation retains required fields and native form submission', async () => {
  const memory = await read('AdminMemoryPage');
  const pinForm = memory.match(/<form className="hub-pin-form" onSubmit=\{addPin\}>([\s\S]*?)<\/form>/)?.[1];
  assert.ok(pinForm);
  assert.match(pinForm, /<Input\s+required\b/);
  assert.match(pinForm, /<Textarea\s+required\b/);
  assert.match(pinForm, /<Button\b[^>]*\btype="submit"[^>]*disabled=\{pinSaving\}/);
});
