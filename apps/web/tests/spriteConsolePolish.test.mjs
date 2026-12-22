import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const styles = await readFile(new URL('../src/admin/admin.css', import.meta.url), 'utf8')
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
  assert.match(spriteAdmin, /className="sprite-token-channel"/)
})

test('offers copy and compact actions inside participant tokens', () => {
  assert.match(spriteAdmin, /navigator\.clipboard\.writeText\(participantId\)/)
  assert.match(spriteAdmin, /<CopyParticipantButton/)
  assert.match(
    styles,
    /\.sprite-token-actions \.ghost\.mini,\s*\.sprite-token-actions \.danger-outline\.mini \{[^}]*min-height:\s*26px;/,
  )
  assert.match(styles, /\.sprite-token-icon \{[^}]*width:\s*26px;[^}]*height:\s*26px;/)
})

test('gives each sprite section a marked header with a count', () => {
  assert.match(spriteAdmin, /className="sprite-section-head"/)
  assert.match(spriteAdmin, /className="sprite-section-mark"/)
  assert.match(spriteAdmin, /className="sprite-section-count"/)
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
    /@media \(max-width: 1000px\) \{[\s\S]*?\.sprites-panel \.people-workbench \{ grid-template-columns: 1fr; \}/,
  )
  assert.doesNotMatch(
    styles,
    /\.sprite-chip \{[^}]*border-radius:\s*99px;[^}]*padding:\s*4px 6px 4px 10px;/,
  )
})

test('counts each lifecycle state instead of calling every unarchived sprite active', () => {
  assert.match(spriteAdmin, /spriteStatusCounts\(sprites\)/)
  assert.match(spriteAdmin, /className="sprite-status-counts"/)
  assert.match(spriteAdmin, /role="group" aria-label=\{t\('精灵状态统计'\)\}/)
  assert.match(styles, /\.sprite-status-counts \.active i \{ background: var\(--admin-vital\); \}/)
})

test('gives the directory presence avatars and a selected row', () => {
  assert.match(spriteAdmin, /sprite-row-avatar \$\{status\}/)
  assert.match(spriteAdmin, /person-row sprite-row'\s*\+\s*\(selected \? ' active'/)
  assert.match(
    styles,
    /\.sprite-row\.active \{[^}]*box-shadow:\s*inset 3px 0 0 var\(--admin-vital\);/,
  )
})

test('clamps a long overlay and links to its editor', () => {
  assert.match(
    spriteAdmin,
    /className="sprite-overlay-preview" title=\{manifest\.system_prompt_overlay\}/,
  )
  assert.match(styles, /\.sprite-overlay-preview \{[^}]*-webkit-line-clamp:\s*4;/)
  assert.match(spriteAdmin, /className="sprite-fact-link"/)
  assert.match(spriteAdmin, /manifest\.name_meaning\.trim\(\)/)
})

test('explains sleeping and archived sprites in place', () => {
  assert.match(spriteAdmin, /className="sprite-state-strip sleeping"/)
  assert.match(spriteAdmin, /className="sprite-state-strip archived"/)
  assert.match(spriteAdmin, /已归档：授权会保存，唤醒后才生效。/)
})

test('lets the caretaker continue a passively sleeping sprite from its strip', () => {
  assert.match(spriteAdmin, /className="primary mini sprite-state-action"/)
  assert.match(spriteAdmin, /spriteApiPath\(manifest\.id, 'resume'\)/)
  assert.match(spriteAdmin, /t\('不用发消息，直接唤醒它开始新一轮'\)/)
  assert.match(spriteAdmin, /t\(resumeBusy \? '正在继续…' : '继续运行'\)/)
  assert.match(styles, /\.sprite-state-strip \.sprite-state-action \{[^}]*margin-left:\s*auto;/)
  assert.match(
    styles,
    /\.sprite-state-strip:has\(\.sprite-state-action\) \{ align-items: center; \}/,
  )
})

test('keeps every sprite header action on the same compact scale', () => {
  assert.match(
    styles,
    /\.primary\.mini,\s*\.ghost\.mini,\s*\.danger-outline\.mini \{[^}]*min-height:\s*30px;/,
  )
  assert.match(
    spriteAdmin,
    /className="ghost mini"[\s\S]*?<Settings2 size=\{14\} \/>\s*\{t\('身份与提示词'\)\}\s*<\/a>/,
  )
  assert.match(spriteAdmin, /className=\{archived \? 'primary mini' : 'danger-outline mini'\}/)
  assert.match(styles, /\.sprite-detail-head \.row-actions a \{ text-decoration: none; \}/)
})

test('gives the new-sprite action room above and below', () => {
  assert.match(
    styles,
    /\.sprite-add-btn \{ width: 100%; justify-content: center; margin: 8px 0 10px; \}/,
  )
})

test('gives an empty sprite page a direct creation path', () => {
  assert.match(spriteAdmin, /className="sprite-onboarding"/)
  assert.match(spriteAdmin, /onClick=\{beginCreate\}/)
  assert.match(styles, /\.sprite-onboarding-mark \{[^}]*border-radius:\s*16px;/)
})
