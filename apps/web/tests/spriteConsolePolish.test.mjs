import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'

const styles = await readAdminStyles()
const spriteAdmin = await readFile(new URL('../src/admin/SpriteAdmin.tsx', import.meta.url), 'utf8')

test('keeps a long participant address inside its token', () => {
  assert.match(
    styles,
    /\.sprite-token-address \{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
  )
  assert.match(styles, /\.sprite-token-body \{[^}]*min-width:\s*0;/)
  assert.match(styles, /\.sprite-token-grid \{[^}]*grid-template-columns:\s*1fr;/)
  assert.match(styles, /\.sprite-token \{[^}]*min-width:\s*0;/)
  // The complete address stays reachable when the token truncates it.
  assert.match(spriteAdmin, /title=\{tooltip \|\| participantId\}/)
})

test('splits the participant prefix into a channel badge', () => {
  assert.match(spriteAdmin, /spriteParticipantChannel\(participantId\)/)
  assert.match(spriteAdmin, /spriteParticipantAddress\(participantId\)/)
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-token-channel['"]\)\}/)
})

test('offers copy and compact actions inside participant tokens', () => {
  assert.match(spriteAdmin, /<CopyButton\b/)
  assert.match(spriteAdmin, /<CopyParticipantButton/)
  assert.match(
    styles,
    /\.sprite-token-actions \.ghost\.mini,\s*\.sprite-token-actions \.danger-outline\.mini \{[^}]*min-height:\s*26px;/,
  )
  assert.match(styles, /\.sprite-token-icon \{[^}]*width:\s*26px;[^}]*height:\s*26px;/)
})

test('gives each sprite section a marked header with a count', () => {
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-section-head['"]\)\}/)
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-section-mark['"]\)\}/)
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-section-count['"]\)\}/)
  assert.match(
    styles,
    /\.sprite-section-head \{[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\);/,
  )
})

test('lays the four overview jumps out in pairs instead of 3 + 1', () => {
  assert.match(
    styles,
    /\.sprite-jump-grid \{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/,
  )
  assert.match(
    styles,
    /@media \(max-width: 760px\) \{[\s\S]*?\.sprite-jump-grid \{ grid-template-columns: 1fr; \}/,
  )
})

test('keeps the handover and authorization rows clear on narrow screens', () => {
  assert.match(styles, /\.sprite-empty \{[^}]*border:\s*1px dashed var\(--admin-line\);/)
  assert.match(styles, /\.sprite-detail-head \.row-actions > \* \{[^}]*white-space:\s*nowrap;/)
  assert.match(
    styles,
    /@media \(max-width: 760px\) \{[\s\S]*?\.sprite-transfer-form \{ grid-template-columns: 1fr; \}/,
  )
  assert.match(
    styles,
    /@media \(max-width: 760px\) \{[\s\S]*?\.sprite-authorize-form,\s*\.sprite-picker-row \{ grid-template-columns: 1fr; \}/,
  )
  assert.match(
    styles,
    /@media \(max-width: 520px\) \{[\s\S]*?\.sprite-token \{ display: grid; grid-template-columns: auto minmax\(0, 1fr\);/,
  )
  assert.match(
    styles,
    /@media \(max-width: 980px\) \{[\s\S]*?\.sprite-workbench \{ grid-template-columns: 1fr;/,
  )
  assert.doesNotMatch(
    styles,
    /\.sprite-chip \{[^}]*border-radius:\s*99px;[^}]*padding:\s*4px 6px 4px 10px;/,
  )
})

test('counts each lifecycle state instead of calling every unarchived sprite active', () => {
  assert.match(spriteAdmin, /spriteStatusCounts\(sprites\)/)
  assert.match(
    spriteAdmin,
    /className=\{ac\(['"]sprite-filter['"]\)\}\s*role="group"\s*aria-label=\{t\(['"]sprites\.sprite_status_counts['"]\)\}/,
  )
  assert.match(
    spriteAdmin,
    /className=\{ac\('sprite-filter-chip' \+ \(filter === item\.id \? ' active' : ''\)\)\}/,
  )
  assert.match(
    styles,
    /\.sprite-filter-chip\.active \{[^}]*color: var\(--cw-alias-accent\);[^}]*background: var\(--cw-alias-selected\);/,
  )
})

test('gives the directory presence avatars and a selected row', () => {
  assert.match(spriteAdmin, /sprite-row-avatar \$\{status\}/)
  assert.match(
    spriteAdmin,
    /className=\{\s*ac\(\s*'sprite-row'\s*\+\s*\(selected \? ' active' : ''\)/,
  )
  assert.match(
    styles,
    /\.sprite-row\.active \{[^}]*border-color:[^}]*background: var\(--cw-alias-selected\);/,
  )
})

test('previews the prompt overlay in a card linked to its editor', () => {
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-card sprite-overlay-card['"]\)\}/)
  assert.match(
    spriteAdmin,
    /className=\{ac\(['"]sprite-overlay-code['"]\)\}>\{manifest\.system_prompt_overlay\}/,
  )
  assert.match(styles, /\.sprite-overlay-code \{[^}]*max-height:[^}]*overflow:\s*auto;/)
  assert.match(spriteAdmin, /href=\{identityHref\}\s*>\s*\{t\(['"]common\.edit['"]\)\}/)
  assert.match(spriteAdmin, /manifest\.name_meaning\.trim\(\)/)
})

test('explains sleeping and archived sprites in place', () => {
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-state-strip sleeping['"]\)\}/)
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-state-strip archived['"]\)\}/)
  assert.match(spriteAdmin, /sprites\.archived_changes_to_authorizations_are_saved/)
})

test('lets the caretaker continue a passively sleeping sprite from its strip', () => {
  assert.match(spriteAdmin, /className=\{ac\(['"]primary mini sprite-state-action['"]\)\}/)
  assert.match(spriteAdmin, /spriteApiPath\(manifest\.id, 'resume'\)/)
  assert.match(spriteAdmin, /t\(['"]sprites\.wake_it_for_another_round_without_sending_a['"]\)/)
  assert.match(
    spriteAdmin,
    /t\(resumeBusy \? ['"]common\.continuing['"] : ['"]common\.continue['"]\)/,
  )
  assert.match(styles, /\.sprite-state-strip \.sprite-state-action \{[^}]*margin-left:\s*auto;/)
  assert.match(
    styles,
    /\.sprite-state-strip:has\(\.sprite-state-action\) \{ align-items: center; \}/,
  )
})

test('keeps every sprite header action on the same compact scale', () => {
  assert.match(
    styles,
    /:is\(\.primary, \.ghost, \.danger-outline\)\.mini:not\(:where\(\[data-cw-button\]\)\) \{[^}]*min-height:\s*30px;/,
  )
  assert.match(
    spriteAdmin,
    /className=\{ac\(['"]ghost mini['"]\)\}[^>]*>\s*<Settings2 size=\{14\} \/>\s*\{t\(['"]sprites\.identity_and_prompt['"]\)\}\s*<\/a>/,
  )
  assert.match(
    spriteAdmin,
    /className=\{ac\(archived \? 'primary mini' : 'danger-outline mini'\)\}/,
  )
  assert.match(styles, /\.sprite-detail-head \.row-actions a \{ text-decoration: none; \}/)
})

test('offers the new-sprite action from the page chrome', () => {
  assert.match(spriteAdmin, /actions:\s*\(?\s*<Button variant="primary" onClick=\{beginCreate\}>/)
  assert.match(spriteAdmin, /\{t\(['"]sprites\.new_sprite['"]\)\}/)
  assert.match(spriteAdmin, /usePageChrome\(chrome, \[chrome\]\)/)
})

test('gives an empty sprite page a direct creation path', () => {
  assert.match(spriteAdmin, /className=\{ac\(['"]sprite-onboarding['"]\)\}/)
  assert.match(spriteAdmin, /onClick=\{beginCreate\}/)
  assert.match(styles, /\.sprite-onboarding-mark \{[^}]*border-radius:\s*var\(--cw-radius-lg\);/)
})
