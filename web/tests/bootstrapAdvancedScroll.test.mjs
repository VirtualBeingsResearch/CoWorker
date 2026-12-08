import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readAdminStyles } from './helpers/readAdminStyles.mjs';

const styles = await readAdminStyles();
const adminApp = await readFile(new URL('../src/admin/AdminBootstrap.tsx', import.meta.url), 'utf8');

test('keeps oversized advanced initialization groups inside a real scroll container', () => {
  assert.match(
    styles,
    /\.bootstrap-advanced-scroll\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\);[^}]*overflow:\s*hidden;/,
  );
  assert.match(styles, /\.bootstrap-advanced-dialog \.bootstrap-config-workbench\s*\{[^}]*min-height:\s*0;/);
  assert.match(
    styles,
    /\.bootstrap-advanced-dialog \.bootstrap-config-panel\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/,
  );
  assert.match(adminApp, /panelRef\.current\?\.scrollTo\(\{ top: 0, behavior: 'auto' \}\)/);
  assert.match(adminApp, /className="bootstrap-config-panel" ref=\{panelRef\}/);
});

test('uses the Telegram and WeCom settings panels during advanced initialization', () => {
  assert.match(
    adminApp,
    /BOOTSTRAP_CONFIG_GROUP_ORDER = \[[^\]]*'telegram'[^\]]*\]/,
  );
  assert.match(
    adminApp,
    /\['channel_access', 'telegram', 'wecom'\]\.includes\(group\)/,
  );
  assert.match(
    adminApp,
    /<CustomSettingsPanel value=\{value\[group\] \|\| \{\}\}[^\n]*secretInputs=\{secretInputs\}[^\n]*setSecretInputs=\{setSecretInputs\}[^\n]*secretStatus=\{secretStatus\}/,
  );
});
