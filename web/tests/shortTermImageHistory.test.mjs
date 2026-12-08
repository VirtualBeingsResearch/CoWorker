import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readAdminStyles } from './helpers/readAdminStyles.mjs';

const adminApp = await readFile(new URL('../src/admin/AdminMemoryPage.tsx', import.meta.url), 'utf8');
const adminCss = await readAdminStyles();

test('short-term history loads protected image previews only for open messages', () => {
  assert.match(adminApp, /function MemoryImagePreview/);
  assert.match(adminApp, /Authorization: `Bearer \$\{readAdminToken\(\)\}`/);
  assert.match(adminApp, /open && <MemoryImageGallery content=\{message\.content\}/);
  assert.match(adminApp, /open && <MemoryImageGallery content=\{call\.result\}/);
  assert.match(adminCss, /\.memory-image-preview img/);
});
