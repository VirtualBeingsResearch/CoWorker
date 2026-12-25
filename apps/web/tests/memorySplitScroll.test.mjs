import assert from 'node:assert/strict'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'

const adminCss = await readAdminStyles()

test('memory center split keeps both columns viewport-bound with internal scrollbars', () => {
  // The two-column split ends at the viewport bottom instead of growing with
  // the spine list, so neither column pushes the page into a second scrollbar.
  assert.match(adminCss, /\.hub-memory-split \{[^}]*; height: calc\(100dvh/)
  // The rail body (spine tree or pin list) scrolls inside the bounded rail.
  assert.match(
    adminCss,
    /\.hub-memory-rail > \.hub-tree,\s*\.hub-memory-rail > \.hub-pins > \.hub-pin-list \{[^}]*overflow-y: auto[^}]*\}/,
  )
  // The stream list fills the fixed-height column instead of a magic max-height.
  assert.match(adminCss, /\.hub-memory-stream \.hub-message-list \{ flex: 1 1 auto;/)
  assert.doesNotMatch(adminCss, /\.hub-memory-stream \.hub-message-list \{[^}]*max-height/)
  // The phone fold returns to normal page scrolling.
  assert.match(
    adminCss,
    /\.hub-memory-split \{ grid-template-columns: minmax\(0, 1fr\); height: auto; min-height: 0; \}/,
  )
})
