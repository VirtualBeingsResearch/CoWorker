import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const styles = await readFile(new URL('../src/admin/admin.css', import.meta.url), 'utf8');
const spriteAdmin = await readFile(new URL('../src/admin/SpriteAdmin.tsx', import.meta.url), 'utf8');

test('keeps a long participant address inside its token', () => {
  assert.match(
    styles,
    /\.sprite-token-address \{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
  );
  assert.match(styles, /\.sprite-token-body \{[^}]*min-width:\s*0;/);
  assert.match(styles, /\.sprite-token-grid \{[^}]*grid-template-columns:\s*1fr;/);
  assert.match(styles, /\.sprite-token \{[^}]*min-width:\s*0;/);
  // The complete address stays reachable when the token truncates it.
  assert.match(spriteAdmin, /title=\{tooltip \|\| participantId\}/);
});

test('splits the participant prefix into a channel badge', () => {
  assert.match(spriteAdmin, /spriteParticipantChannel\(participantId\)/);
  assert.match(spriteAdmin, /spriteParticipantAddress\(participantId\)/);
  assert.match(spriteAdmin, /className="sprite-token-channel"/);
});

test('offers copy and compact actions inside participant tokens', () => {
  assert.match(spriteAdmin, /navigator\.clipboard\.writeText\(participantId\)/);
  assert.match(spriteAdmin, /<CopyParticipantButton/);
  assert.match(
    styles,
    /\.sprite-token-actions \.ghost\.mini,\s*\.sprite-token-actions \.danger-outline\.mini \{[^}]*min-height:\s*26px;/,
  );
  assert.match(styles, /\.sprite-token-icon \{[^}]*width:\s*26px;[^}]*height:\s*26px;/);
});

test('gives each sprite section a marked header with a count', () => {
  assert.match(spriteAdmin, /className="sprite-section-head"/);
  assert.match(spriteAdmin, /className="sprite-section-mark"/);
  assert.match(spriteAdmin, /className="sprite-section-count"/);
  assert.match(styles, /\.sprite-section-head \{[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\);/);
});

test('lays the four overview jumps out in pairs instead of 3 + 1', () => {
  assert.match(
    styles,
    /\.sprite-jump-grid \{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/,
  );
  assert.match(styles, /@media \(max-width: 760px\) \{[\s\S]*?\.sprite-jump-grid \{ grid-template-columns: 1fr; \}/);
});

test('keeps the handover and authorization rows clear on narrow screens', () => {
  assert.match(styles, /\.sprite-empty \{[^}]*border:\s*1px dashed var\(--admin-line\);/);
  assert.match(styles, /\.sprite-detail-head \.row-actions > \* \{[^}]*white-space:\s*nowrap;/);
  assert.match(styles, /@media \(max-width: 760px\) \{[\s\S]*?\.sprite-transfer-form \{ grid-template-columns: 1fr; \}/);
  assert.match(styles, /@media \(max-width: 760px\) \{[\s\S]*?\.sprite-authorize-form,\s*\.sprite-picker-row \{ grid-template-columns: 1fr; \}/);
  assert.match(styles, /@media \(max-width: 520px\) \{[\s\S]*?\.sprite-token \{ display: grid; grid-template-columns: auto minmax\(0, 1fr\);/);
  assert.match(styles, /@media \(max-width: 1000px\) \{[\s\S]*?\.sprites-panel \.people-workbench \{ grid-template-columns: 1fr; \}/);
  assert.doesNotMatch(styles, /\.sprite-chip \{[^}]*border-radius:\s*99px;[^}]*padding:\s*4px 6px 4px 10px;/);
});
