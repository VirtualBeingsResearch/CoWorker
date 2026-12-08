import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readAdminStyles } from './helpers/readAdminStyles.mjs';

import { bootstrapTimezoneAdvice } from '../src/admin/bootstrapTimezone.ts';

const adminApp = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8');
const bootstrap = await readFile(new URL('../src/admin/AdminBootstrap.tsx', import.meta.url), 'utf8');
const adminCss = await readAdminStyles();
const adminI18n = await readFile(new URL('../src/i18n/catalog.ts', import.meta.url), 'utf8');

test('recommends TZ without creating a runtime timezone setting', () => {
  assert.deepEqual(bootstrapTimezoneAdvice('Asia/Shanghai'), {
    available: true,
    detectedTimezone: 'Asia/Shanghai',
    recommendation: 'TZ=Asia/Shanghai',
  });
});

test('does not recommend an environment override when detection is unavailable', () => {
  assert.deepEqual(bootstrapTimezoneAdvice(''), {
    available: false,
    detectedTimezone: '',
    recommendation: '',
  });
});

test('keeps browser timezone detection outside bootstrap configuration', () => {
  assert.match(bootstrap, /configurationBaseline\] = useState<Json>\(\(\) => structuredClone\(configurationDefaults\)\)/);
  assert.match(bootstrap, /data\.server_timezone/);
  assert.match(adminApp, /setServerTimezone\(result\.server_timezone\)/);
  assert.doesNotMatch(bootstrap, /changeConfiguration\('i18n', 'timezone'/);
  assert.doesNotMatch(bootstrap, /configuration\.i18n\?\.timezone/);
});

test('labels the API dialect selector as provider type', () => {
  assert.match(bootstrap, /\{t\('供应商类型'\)\}/);
  assert.doesNotMatch(bootstrap, /\{t\('服务类型'\)\}/);
  assert.match(adminI18n, /'供应商类型': 'Provider type'/);
});

test('renders name examples as non-interactive illustrations', () => {
  assert.match(bootstrap, /nameExamples\.map\(example => <span/);
  assert.doesNotMatch(bootstrap, /nameExamples\.map\(example => <button/);
});

test('keeps the timezone recommendation visible when translated text wraps', () => {
  assert.match(bootstrap, /<span><span>\{t\('仅提醒 · 建议'\)\}<\/span><code>\{timezoneAdvice\.recommendation\}<\/code><\/span>/);
  assert.match(adminCss, /\.bootstrap-timezone-guidance > span \{[^}]*flex-wrap: wrap;/);
  assert.match(adminCss, /\.bootstrap-timezone-guidance code \{[^}]*white-space: nowrap;/);
  assert.doesNotMatch(adminCss, /\.bootstrap-timezone-guidance > span \{[^}]*text-overflow: ellipsis;/);
});

test('keeps the translated active-mode recommendation readable', () => {
  assert.match(adminCss, /\.bootstrap-mode-inline > span b \{[^}]*text-wrap: balance;[^}]*white-space: normal;/);
  assert.doesNotMatch(adminCss, /\.bootstrap-mode-inline > span b \{[^}]*text-overflow: ellipsis;/);
});

test('keeps the translated runtime-timezone heading on one compact line', () => {
  assert.match(bootstrap, /className="bootstrap-runtime-label"/);
  assert.match(adminCss, /\.bootstrap-runtime-default \.bootstrap-runtime-label \{ white-space: nowrap; \}/);
  assert.match(adminI18n, /'由系统环境决定': 'System-managed'/);
});
