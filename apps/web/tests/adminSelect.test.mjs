import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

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
} from '../src/admin/selectMenu.ts'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const selectComponent = await read('../src/admin/Select.tsx')
const editableComboboxComponent = await read('../src/admin/EditableCombobox.tsx')
const adminCss = await read('../src/admin/admin.css')
const adminRoot = fileURLToPath(new URL('../src/admin', import.meta.url))

async function adminSources(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) files.push(...(await adminSources(path)))
    else if (/\.tsx$/.test(entry.name)) files.push({ path, source: await readFile(path, 'utf8') })
  }
  return files
}

test('the admin console renders choices with the themed select only', async () => {
  for (const { path, source } of await adminSources(adminRoot)) {
    assert.doesNotMatch(source, /<select[\s>]/, `${path} still renders a native select`)
    assert.doesNotMatch(source, /<opt(ion|group)[\s>]/, `${path} still renders native options`)
  }
})

test('every themed select is given its choices as data', async () => {
  for (const { path, source } of await adminSources(adminRoot)) {
    const rendered = [...source.matchAll(/<Select\s/g)].length
    const withOptions = [...source.matchAll(/<Select\b(?:(?!\/>)[\s\S])*?\boptions=\{/g)].length
    assert.equal(withOptions, rendered, `${path} renders a <Select> without options`)
  }
})

test('selects outside a label carry an accessible name', async () => {
  const adminApp = await read('../src/admin/AdminApp.tsx')
  for (const label of [
    '方向',
    '状态',
    '把重复人物并入当前人物',
    '筛选事件类型',
    '筛选审计结果',
    '切换管理页面',
  ]) {
    assert.ok(
      adminApp.includes(`<Select aria-label={t('${label}')}`) ||
        adminApp.includes(`aria-label={t('${label}')}`),
      `missing aria-label: ${label}`,
    )
  }
})

test('the themed select follows the select-only combobox pattern', () => {
  assert.match(selectComponent, /role="combobox"/)
  assert.match(selectComponent, /aria-haspopup="listbox"/)
  assert.match(selectComponent, /aria-expanded=\{open\}/)
  assert.match(selectComponent, /aria-controls=\{open \? listboxId : undefined\}/)
  assert.match(selectComponent, /aria-activedescendant=\{\s*open && activeIndex >= 0/)
  assert.match(selectComponent, /role="listbox"/)
  assert.match(selectComponent, /role="group"/)
  assert.match(selectComponent, /role="option"/)
  assert.match(selectComponent, /aria-selected=\{index === selectedIndex\}/)
})

test('the control renders nothing but its own markup', () => {
  // Inside JSX children a `//` line is text, not a comment: it would show up next to every select
  // and leak into the accessible name of the <label> that wraps it.
  const markup = selectComponent.slice(selectComponent.indexOf('return <>'))
  assert.doesNotMatch(markup, /^\s*\/\//m)
})

test('the menu escapes clipped containers and stays above dialogs', () => {
  assert.match(selectComponent, /createPortal\(/)
  assert.match(selectComponent, /document\.body/)
  assert.match(selectComponent, /addEventListener\('scroll', place, true\)/)
  assert.match(selectComponent, /resolveSelectMenuPlacement\(/)
  assert.match(adminCss, /\.select-listbox \{ position: fixed; z-index: 200;/)
})

test('the editable combobox popup also portals out of clipped containers', () => {
  assert.match(editableComboboxComponent, /createPortal\(/)
  assert.match(editableComboboxComponent, /document\.body/)
  assert.match(editableComboboxComponent, /menuRef\.current\?\.contains\(target\)/)
  assert.match(editableComboboxComponent, /addEventListener\('scroll', onScroll, true\)/)
  assert.match(editableComboboxComponent, /resolveSelectMenuPlacement\(/)
  assert.match(editableComboboxComponent, /resolveSelectMenuLeft\(/)
  assert.match(adminCss, /\.editable-combobox-listbox \{ position: fixed; z-index: 200;/)
})

test('the menu shares the combobox popup surface and highlight', () => {
  assert.match(
    adminCss,
    /\.editable-combobox-listbox,\s*\.select-listbox \{[^}]*border-radius: 11px;[^}]*box-shadow: 0 18px 42px/,
  )
  assert.match(
    adminCss,
    /\.editable-combobox-listbox li\.active,\s*\.select-option\.active \{[^}]*var\(--admin-vital\) 10%, white/,
  )
  assert.match(
    adminCss,
    /\.editable-combobox-listbox li\.selected,\s*\.select-option\.selected \{ font-weight: 750; \}/,
  )
  // Long participant addresses wrap instead of being clipped at the popup edge.
  assert.match(adminCss, /\.editable-combobox-listbox b \{[^}]*overflow-wrap: anywhere;/)
})

test('the closed control keeps the field look and reserves the widest option', () => {
  assert.match(adminCss, /\.tiny-input,\s*\.select-input \{/)
  // Scoped above ".field input"-style rules so the chevron keeps its gutter in every context.
  assert.match(
    adminCss,
    /\.select > \.select-input \{ width: 0; min-width: 100%; padding-right: 38px; \}/,
  )
  assert.match(
    adminCss,
    /\.select\.open > \.select-input,\s*\.select-input:focus-visible \{ border-color: var\(--admin-vital\)/,
  )
  assert.match(adminCss, /\.select-sizer \{[^}]*visibility: hidden/)
  assert.match(selectComponent, /className="select-sizer"/)
  // The caller's class lands on the root next to the open-state class.
  assert.match(selectComponent, /className=\{`select\$\{open \? ' open' : ''\}/)
  assert.match(selectComponent, /\$\{className \? ` \$\{className\}` : ''\}/)
})

test('native select styling was moved onto the themed control', async () => {
  for (const context of [
    'workspace-picker',
    'audit-filters',
    'traffic-filters',
    'row-actions',
    'field',
    'inline-form',
    'log-filters',
  ]) {
    assert.doesNotMatch(
      adminCss,
      new RegExp(`\\.${context} select\\b`),
      `.${context} still styles a native select`,
    )
  }
  const adminApp = await read('../src/admin/AdminApp.tsx')
  assert.doesNotMatch(adminApp, /renderProviderTypeOptions/)
  assert.doesNotMatch(
    adminCss,
    /background-image: url\("data:image\/svg\+xml,%3Csvg xmlns='http:\/\/www\.w3\.org\/2000\/svg' width='12' height='12'/,
  )
})

test('the menu is operable from the keyboard', () => {
  for (const key of [
    "'ArrowDown'",
    "'ArrowUp'",
    "'Enter'",
    "'Escape'",
    "'Home'",
    "'End'",
    "'Tab'",
  ]) {
    assert.match(selectComponent, new RegExp(`key === ${key}`), `missing handler for ${key}`)
  }
  assert.match(selectComponent, /key === 'Enter' \|\| key === ' '/)
  // Enter must not submit a surrounding form, and closing the menu must not close the dialog behind it.
  assert.match(
    selectComponent,
    /key === 'Enter' \|\| key === ' '\) \{\s*(?:\/\/[^\n]*\n\s*)?event\.preventDefault\(\)/,
  )
  assert.match(
    selectComponent,
    /key === 'Escape' && open\) \{\s*(?:\/\/[^\n]*\n\s*)?event\.preventDefault\(\)\s*;?\s*event\.stopPropagation\(\)/,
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
