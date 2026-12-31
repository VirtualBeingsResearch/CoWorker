import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'

import {
  appendSelectTypeahead,
  findSelectTypeaheadIndex,
  flattenSelectEntries,
  isSelectOptionGroup,
  moveSelectIndex,
  resolveSelectMenuLeft,
  resolveSelectMenuPlacement,
  SELECT_MENU_GAP,
  SELECT_MENU_MARGIN,
  SELECT_TYPEAHEAD_RESET_MS,
} from '../../../packages/ui/src/primitives/selectMenu.ts'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const selectComponent = await read('../../../packages/ui/src/primitives/Select.tsx')
const selectCss = await read('../../../packages/ui/src/primitives/Select.module.css')
const menuSurface = await read('../../../packages/ui/src/primitives/MenuSurface.tsx')
const menuCss = await read('../../../packages/ui/src/primitives/MenuSurface.module.css')
const editableComboboxComponent = await read(
  '../../../packages/ui/src/primitives/EditableCombobox.tsx',
)
const editableComboboxCss = await read(
  '../../../packages/ui/src/primitives/EditableCombobox.module.css',
)
const anchoredPopup = await read('../../../packages/ui/src/hooks/anchoredPopup.ts')
const activeOptionScroll = await read('../../../packages/ui/src/hooks/activeOptionScroll.ts')
const adminCss = await readAdminStyles()
const webRoot = fileURLToPath(new URL('../src', import.meta.url))

async function webSources(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) files.push(...(await webSources(path)))
    else if (/\.[jt]sx?$/.test(entry.name))
      files.push({ path, source: await readFile(path, 'utf8') })
  }
  return files
}

const sources = await webSources(webRoot)

test('the Web application renders choices with the shared Select', () => {
  let consumers = 0
  for (const { path, source } of sources) {
    assert.doesNotMatch(
      source,
      /<(?:select|option|optgroup)\b/,
      `${path} still renders native select markup`,
    )
    assert.doesNotMatch(
      source,
      /\bfrom\s*['"](?:\.{1,2}\/)+(?:admin\/)?(?:Select(?:\.tsx)?|selectMenu(?:\.ts)?)['"]/,
      `${path} still imports a local Select implementation`,
    )
    if (!/<Select\b/.test(source)) continue
    consumers++
    assert.match(
      source,
      /import\s*\{[^}]*\bSelect\b[^}]*\}\s*from\s*['"]@coworker\/ui\/primitives['"]/,
      `${path} must import Select from the shared package`,
    )
  }
  assert.ok(consumers > 0, 'Web must exercise the shared Select')
})

test('every shared Select is given its choices as data', () => {
  for (const { path, source } of sources) {
    const rendered = [...source.matchAll(/<Select\s/g)].length
    const withOptions = [...source.matchAll(/<Select\b(?:(?!\/>)[\s\S])*?\boptions=\{/g)].length
    assert.equal(withOptions, rendered, `${path} renders a <Select> without options`)
  }
})

test('selects outside a label carry an accessible name', async () => {
  const sections = {
    'AdminAuditPage.tsx': ['audit.direction', 'common.status', 'audit.filter_audit_results'],
    'AdminPeoplePage.tsx': ['people.merge_a_duplicate_into_this_person'],
    'AdminRuntimePage.tsx': ['runtime.filter_event_type'],
  }
  for (const [file, labels] of Object.entries(sections)) {
    const source = await read(`../src/admin/${file}`)
    for (const label of labels) {
      assert.match(
        source,
        new RegExp(
          `<Select\\b[^>]*aria-label=\\{t\\(['"]${label.replaceAll('.', '\\.')}['"]\\)\\}`,
        ),
        `${file} is missing aria-label: ${label}`,
      )
    }
  }
})

test('the shared selector follows the select-only combobox pattern', () => {
  assert.match(selectComponent, /role="combobox"/)
  assert.match(selectComponent, /aria-haspopup="listbox"/)
  assert.match(selectComponent, /aria-expanded=\{/)
  assert.match(selectComponent, /aria-controls=\{/)
  assert.match(selectComponent, /aria-activedescendant=\{/)
  assert.match(selectComponent, /role="listbox"/)
  assert.match(selectComponent, /role="group"/)
  assert.match(selectComponent, /role="option"/)
  assert.match(selectComponent, /aria-selected=\{/)
})

test('the shared popup escapes clipped layouts and reserves space for choice labels', () => {
  assert.match(selectComponent, /usePortalContainer\(/)
  assert.match(selectComponent, /<MenuSurface\s+container=\{target\}/)
  assert.match(menuSurface, /createPortal\(/)
  assert.match(selectComponent, /useAnchoredPopup\(/)
  assert.match(anchoredPopup, /addEventListener\('scroll', \w+, true\)/)
  assert.match(anchoredPopup, /resolveSelectMenuPlacement\(/)
  assert.match(menuCss, /\.surface\[data-cw-menu-surface='floating'\]\s*\{[^}]*position: fixed;/)
  assert.match(selectCss, /\.sizer\s*\{[^}]*visibility: hidden;/)
  assert.match(selectComponent, /className=\{css\.sizer\} aria-hidden="true"/)
  assert.match(selectComponent, /className=\{[^}]*css\.root[^}]*className[^}]*\}\s+data-cw-select/)
})

test('the Web uses the shared EditableCombobox and its portaled popup', () => {
  const consumers = sources.filter(({ source }) => /<EditableCombobox\b/.test(source))
  assert.ok(consumers.length > 0, 'Web must exercise the shared EditableCombobox')
  for (const { path, source } of consumers) {
    assert.match(
      source,
      /import\s*\{[^}]*\bEditableCombobox\b[^}]*\}\s*from\s*['"]@coworker\/ui\/primitives['"]/,
      path,
    )
  }
  assert.match(editableComboboxComponent, /usePortalContainer\(/)
  assert.match(editableComboboxComponent, /<MenuSurface\s+container=\{target\}/)
  assert.match(editableComboboxComponent, /useAnchoredPopup\(/)
  assert.match(anchoredPopup, /resolveSelectMenuLeft\(/)
  assert.doesNotMatch(adminCss, /\.editable-combobox(?:\b|-)/)
})

test('selection controls isolate pixel measurements in dedicated hooks', () => {
  for (const component of [selectComponent, editableComboboxComponent]) {
    assert.match(component, /useActiveOptionScroll\(/)
    assert.doesNotMatch(component, /\b(?:getBoundingClientRect|scrollHeight|scrollTop)\b/)
  }
  assert.match(anchoredPopup, /style\.setProperty\(/)
  assert.match(activeOptionScroll, /list\.scrollTop/)
})

test('the editable combobox retains scrolling, highlighting, and wrapping for long option labels', () => {
  assert.match(editableComboboxCss, /\.listbox\[data-cw-menu-surface\]\s*\{[^}]*overflow-y: auto;/)
  assert.match(editableComboboxCss, /\.option\[data-cw-active\]\s*\{[^}]*background:/)
  assert.match(editableComboboxCss, /\.option\[aria-selected='true'\]\s*\{[^}]*font-weight:/)
  assert.match(editableComboboxCss, /\.option b\s*\{[^}]*overflow-wrap: anywhere;/)
})

test('the admin stylesheet leaves the Select appearance to the shared component', () => {
  assert.doesNotMatch(adminCss, /\.select(?:\b|-)/)
  assert.match(
    adminCss,
    /\.workspace-picker \[data-cw-select\] \{ max-width: min\(180px, 52vw\); \}/,
  )
  assert.match(adminCss, /\.row-actions > \[data-cw-select\] \{ flex: 1; \}/)
  const selectLayoutRules = adminCss.matchAll(
    /[^{}]*\[data-cw-select(?:-trigger)?\][^{}]*\{([^{}]*)\}/g,
  )
  for (const rule of selectLayoutRules) {
    if (rule[0].includes(':not(')) continue
    // Pre-existing borderless inline triggers originally in models-page.css.
    if (rule[0].includes('.hub-model-effort-field') || rule[0].includes('.hub-effort-inline')) {
      continue
    }
    assert.doesNotMatch(
      rule[1],
      /\b(?:background|border(?:-radius)?|box-shadow|color)\s*:/,
      rule[0],
    )
  }
})

test('the shared selector handles keyboard navigation, selection, and dismissal', () => {
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Home', 'End', 'Tab', ' ']) {
    assert.match(selectComponent, new RegExp(`['"]${key}['"]`), `missing handler for ${key}`)
  }
  assert.match(selectComponent, /if \(key === 'Enter'[^\n]*\) \{\s*event\.preventDefault\(\)/)
  assert.match(
    selectComponent,
    /if \(key === 'Escape'[^\n]*\) \{\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)/,
  )
  assert.match(selectComponent, /appendSelectTypeahead\(/)
  assert.match(selectComponent, /findSelectTypeaheadIndex\(/)
})

test('flattens grouped choices in menu order', () => {
  const entries = [
    { value: 'x', label: 'Solo' },
    {
      label: 'Pomes',
      options: [
        { value: 'a', label: 'Apple' },
        { value: 'p', label: 'Pear' },
      ],
    },
    { label: 'Empty', options: [] },
  ]
  assert.deepEqual(
    flattenSelectEntries(entries).map((option) => option.value),
    ['x', 'a', 'p'],
  )
  assert.equal(isSelectOptionGroup(entries[0]), false)
  assert.equal(isSelectOptionGroup(entries[1]), true)
  assert.equal(isSelectOptionGroup({ value: 'x', label: 'Solo', options: undefined }), false)
})

test('arrow keys move the highlight one step and stop at the ends', () => {
  assert.equal(moveSelectIndex(-1, 3, 1), 0)
  assert.equal(moveSelectIndex(-1, 3, -1), 2)
  assert.equal(moveSelectIndex(1, 3, 1), 2)
  assert.equal(moveSelectIndex(2, 3, 1), 2)
  assert.equal(moveSelectIndex(0, 3, -1), 0)
  assert.equal(moveSelectIndex(0, 0, 1), -1)
})

test('type-ahead accumulates quick keystrokes and cycles on a repeated key', () => {
  assert.equal(appendSelectTypeahead('', 'c', 0), 'c')
  assert.equal(appendSelectTypeahead('c', 'h', 120), 'ch')
  assert.equal(appendSelectTypeahead('ch', 'o', SELECT_TYPEAHEAD_RESET_MS), 'cho')
  assert.equal(appendSelectTypeahead('ch', 'o', SELECT_TYPEAHEAD_RESET_MS + 1), 'o')
  // Pressing the same letter again keeps one character, so it advances to the next match.
  assert.equal(appendSelectTypeahead('b', 'b', 100), 'b')
  // A repeated letter inside a longer query is still appended.
  assert.equal(appendSelectTypeahead('ab', 'b', 100), 'abb')
})

test('type-ahead finds the next matching option, wrapping around once', () => {
  const options = [
    { value: 'a', label: 'Apple' },
    { value: 'b', label: 'Banana' },
    { value: 'c', label: 'Cherry' },
    { value: 'd', label: 'avocado' },
    { value: 'e', label: 'Blueberry' },
  ]
  assert.equal(findSelectTypeaheadIndex(options, 'c', -1), 2)
  assert.equal(findSelectTypeaheadIndex(options, 'a', -1), 0)
  assert.equal(findSelectTypeaheadIndex(options, 'a', 0), 3)
  assert.equal(findSelectTypeaheadIndex(options, 'a', 3), 0)
  assert.equal(findSelectTypeaheadIndex(options, 'b', -1), 1)
  assert.equal(findSelectTypeaheadIndex(options, 'b', 1), 4)
  assert.equal(findSelectTypeaheadIndex(options, 'bl', 1), 4)
  assert.equal(findSelectTypeaheadIndex(options, 'z', -1), -1)
  assert.equal(findSelectTypeaheadIndex(options, '', 0), -1)
  assert.equal(findSelectTypeaheadIndex([], 'a', -1), -1)
})

test('the menu opens below the anchor when it fits', () => {
  assert.deepEqual(
    resolveSelectMenuPlacement({
      anchorTop: 100,
      anchorBottom: 142,
      menuHeight: 200,
      viewportHeight: 800,
    }),
    {
      opensUpward: false,
      top: 142 + SELECT_MENU_GAP,
      maxHeight: 800 - 142 - SELECT_MENU_GAP - SELECT_MENU_MARGIN,
    },
  )
})

test('the menu flips above the anchor when only that side has room', () => {
  assert.deepEqual(
    resolveSelectMenuPlacement({
      anchorTop: 700,
      anchorBottom: 742,
      menuHeight: 200,
      viewportHeight: 800,
    }),
    {
      opensUpward: true,
      top: 700 - SELECT_MENU_GAP - 200,
      maxHeight: 700 - SELECT_MENU_GAP - SELECT_MENU_MARGIN,
    },
  )
})

test('the menu takes the taller side and scrolls when neither side fits', () => {
  assert.deepEqual(
    resolveSelectMenuPlacement({
      anchorTop: 400,
      anchorBottom: 402,
      menuHeight: 900,
      viewportHeight: 800,
    }),
    { opensUpward: true, top: 400 - SELECT_MENU_GAP - 386, maxHeight: 386 },
  )
  assert.deepEqual(
    resolveSelectMenuPlacement({
      anchorTop: 398,
      anchorBottom: 400,
      menuHeight: 900,
      viewportHeight: 800,
    }),
    {
      opensUpward: false,
      top: 400 + SELECT_MENU_GAP,
      maxHeight: 800 - 400 - SELECT_MENU_GAP - SELECT_MENU_MARGIN,
    },
  )
})

test('the menu stays inside the viewport when the anchor sits at its edge', () => {
  const bottom = resolveSelectMenuPlacement({
    anchorTop: 780,
    anchorBottom: 790,
    menuHeight: 120,
    viewportHeight: 800,
  })
  assert.equal(bottom.opensUpward, true)
  assert.equal(bottom.top, 780 - SELECT_MENU_GAP - 120)
  assert.ok(bottom.top >= SELECT_MENU_MARGIN)
})

test('the menu follows the anchor and shifts left before leaving the viewport', () => {
  assert.equal(resolveSelectMenuLeft({ anchorLeft: 300, menuWidth: 200, viewportWidth: 1200 }), 300)
  assert.equal(
    resolveSelectMenuLeft({ anchorLeft: 1050, menuWidth: 200, viewportWidth: 1200 }),
    1200 - SELECT_MENU_MARGIN - 200,
  )
  assert.equal(
    resolveSelectMenuLeft({ anchorLeft: 2, menuWidth: 200, viewportWidth: 1200 }),
    SELECT_MENU_MARGIN,
  )
})
