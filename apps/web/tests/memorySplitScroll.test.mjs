import assert from 'node:assert/strict'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'

const adminCss = await readAdminStyles()

test('memory center split keeps both columns viewport-bound with internal scrollbars', () => {
  // The full-bleed memory section is exactly one viewport tall and the split
  // flex-fills whatever the context band actually measures, so a long spine
  // list can neither stretch the page nor drag the stream column along.
  assert.match(
    adminCss,
    /\.hub-memory \{[^}]*height: calc\(100dvh - var\(--hub-topbar-height\) - var\(--hub-tabbar-height\)\)[^}]*\}/,
  )
  assert.match(adminCss, /\.hub-memory-split \{[^}]*flex: 1 1 auto[^}]*\}/)
  // The rail grid item must opt out of its content min-size, or the grid row
  // blows out and stretches the stream column to match the spine height.
  assert.match(adminCss, /\.hub-memory-rail \{[^}]*min-height: 0;[^}]*\}/)
  // Spine cards use overflow: hidden, so their auto grid rows collapse to zero
  // and get stretched into the viewport instead of overflowing into a scrollbar.
  assert.match(adminCss, /\.hub-tree \{[^}]*grid-auto-rows: max-content[^}]*\}/)
  assert.match(adminCss, /\.hub-pin-list \{[^}]*grid-auto-rows: max-content[^}]*\}/)
  // The rail body scrolls inside the bounded rail; the tab bar keeps its size.
  assert.match(
    adminCss,
    /\.hub-memory-rail > \.hub-tree,\s*\.hub-memory-rail > \.hub-pins > \.hub-pin-list \{[^}]*overflow-y: auto[^}]*\}/,
  )
  assert.match(adminCss, /\.admin-shell \.tabbar\.hub-memory-switch \{ flex: none;/)
  // The stream list fills the fixed-height column instead of a magic max-height.
  assert.match(adminCss, /\.hub-memory-stream \.hub-message-list \{ flex: 1 1 auto;/)
  assert.doesNotMatch(adminCss, /\.hub-memory-stream \.hub-message-list \{[^}]*max-height/)
  // The phone fold returns to normal page scrolling.
  assert.match(
    adminCss,
    /\.hub-memory \{ margin: -16px -14px -32px; height: auto; min-height: 0; \}/,
  )
  assert.match(
    adminCss,
    /\.hub-memory-split \{ grid-template-columns: minmax\(0, 1fr\); flex: 0 0 auto; min-height: 0; \}/,
  )
  // The folded lists size to their content and the page itself is the touch
  // scroller, so the desktop internal-scroller treatment (overflow-y: auto +
  // contain) must unwind there or it swallows touch panning aimed at the page.
  assert.match(
    adminCss,
    /\.hub-memory-rail > \.hub-tree,\s*\.hub-memory-rail > \.hub-pins > \.hub-pin-list,\s*\.hub-memory-stream \.hub-message-list \{ overflow: visible; overscroll-behavior: auto; \}/,
  )
  // The mobile bottom rail scrolls horizontally without painting a scrollbar.
  assert.match(
    adminCss,
    /scrollbar-width: none;\s*\}\s*\.admin-sidebar nav\.workspace-nav::-webkit-scrollbar \{ display: none; \}/,
  )
  // The wrapped phone topbar is taller than the 56px design constant, so the
  // tab row cannot stick below it without being covered halfway.
  assert.match(adminCss, /@media \(max-width: 820px\) \{[^@]*?\.admin-tabbar \{ position: static;/)
})
