import { describe, expect, it } from 'vitest'
import {
  ANCHORED_MENU_MIN_WIDTH,
  appendSelectTypeahead,
  findSelectTypeaheadIndex,
  flattenSelectEntries,
  isSelectOptionGroup,
  moveSelectIndex,
  resolveSelectMenuLeft,
  resolveSelectMenuPlacement,
  resolveSelectMenuWidth,
  SELECT_MENU_MARGIN,
} from '../src/primitives/selectMenu.js'
import { filterEditableComboboxOptions } from '../src/primitives/comboboxOptions.js'

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
  { value: 'd', label: 'Delta', disabled: true },
  { value: 'g', label: '  gamma ' },
]

describe('select menu rules', () => {
  it('keeps the highlight inside the option range without wrapping', () => {
    expect(moveSelectIndex(-1, 3, 1)).toBe(0)
    expect(moveSelectIndex(0, 3, -1)).toBe(0)
    expect(moveSelectIndex(1, 3, 1)).toBe(2)
    expect(moveSelectIndex(2, 3, 1)).toBe(2)
    expect(moveSelectIndex(2, 3, -1)).toBe(1)
    expect(moveSelectIndex(0, 0, 1)).toBe(-1)
  })

  it('accumulates quick keys, cycles one repeated key, and restarts after a pause', () => {
    expect(appendSelectTypeahead('', 'a', 0)).toBe('a')
    expect(appendSelectTypeahead('a', 'l', 100)).toBe('al')
    expect(appendSelectTypeahead('a', 'a', 100)).toBe('a')
    expect(appendSelectTypeahead('a', 'l', 501)).toBe('l')
  })

  it('finds the next matching option forwards with wrap-around, skipping disabled rows', () => {
    expect(findSelectTypeaheadIndex(options, 'a', -1)).toBe(0)
    expect(findSelectTypeaheadIndex(options, 'a', 0)).toBe(0)
    expect(findSelectTypeaheadIndex(options, 'g', -1)).toBe(3)
    expect(findSelectTypeaheadIndex(options, 'd', -1)).toBe(-1)
    expect(findSelectTypeaheadIndex(options, 'al', -1)).toBe(0)
    expect(findSelectTypeaheadIndex(options, '', 0)).toBe(-1)
  })

  it('places the menu below with room, and flips above only when that side is taller', () => {
    expect(
      resolveSelectMenuPlacement({
        anchorTop: 100,
        anchorBottom: 136,
        menuHeight: 120,
        viewportHeight: 600,
      }),
    ).toEqual({
      opensUpward: false,
      maxHeight: 450,
      top: 142,
    })
    const above = resolveSelectMenuPlacement({
      anchorTop: 500,
      anchorBottom: 536,
      menuHeight: 120,
      viewportHeight: 600,
    })
    expect(above.opensUpward).toBe(true)
    expect(above.top).toBe(500 - 6 - 120)
    expect(above.maxHeight).toBe(486)
  })

  it('clamps the menu inside the viewport margins on both axes', () => {
    expect(resolveSelectMenuLeft({ anchorLeft: 40, menuWidth: 200, viewportWidth: 800 })).toBe(40)
    expect(resolveSelectMenuLeft({ anchorLeft: 700, menuWidth: 200, viewportWidth: 800 })).toBe(592)
    expect(resolveSelectMenuLeft({ anchorLeft: 2, menuWidth: 200, viewportWidth: 800 })).toBe(8)
  })

  it('follows the anchor width, caps at the viewport margin, and honors the search minimum', () => {
    expect(resolveSelectMenuWidth({ anchorWidth: 90, viewportWidth: 800 })).toBe(90)
    expect(resolveSelectMenuWidth({ anchorWidth: 1200, viewportWidth: 800 })).toBe(
      800 - SELECT_MENU_MARGIN * 2,
    )
    expect(resolveSelectMenuWidth({ anchorWidth: 90, viewportWidth: 800, minWidth: 224 })).toBe(224)
    expect(resolveSelectMenuWidth({ anchorWidth: 400, viewportWidth: 800, minWidth: 224 })).toBe(
      400,
    )
    expect(resolveSelectMenuWidth({ anchorWidth: 90, viewportWidth: 200, minWidth: 224 })).toBe(
      200 - SELECT_MENU_MARGIN * 2,
    )
    expect(resolveSelectMenuWidth({ anchorWidth: 0, viewportWidth: 800 })).toBe(0)
  })

  it('grows narrow anchors past the shared anchored-menu floor', () => {
    // The floor mirrors what Select and floating Menu pass as minMenuWidth.
    expect(ANCHORED_MENU_MIN_WIDTH).toBeGreaterThan(SELECT_MENU_MARGIN)
    expect(
      resolveSelectMenuWidth({
        anchorWidth: 76,
        viewportWidth: 800,
        minWidth: ANCHORED_MENU_MIN_WIDTH,
      }),
    ).toBe(ANCHORED_MENU_MIN_WIDTH)
    expect(
      resolveSelectMenuWidth({
        anchorWidth: 400,
        viewportWidth: 800,
        minWidth: ANCHORED_MENU_MIN_WIDTH,
      }),
    ).toBe(400)
  })

  it('flattens groups in menu order and detects group entries', () => {
    const entries = [
      { value: 'one', label: 'One' },
      {
        label: 'Pair',
        options: [
          { value: 'two', label: 'Two' },
          { value: 'three', label: 'Three' },
        ],
      },
    ]
    expect(isSelectOptionGroup(entries[1]!)).toBe(true)
    expect(flattenSelectEntries(entries).map((option) => option.value)).toEqual([
      'one',
      'two',
      'three',
    ])
  })
})

describe('editable combobox filtering', () => {
  const models = [
    { value: 'demo-model-large' },
    { value: 'demo-model-small', label: 'Small' },
    { value: 'legacy-model', detail: 'Legacy' },
  ]

  it('matches value, label, and detail case-insensitively on trimmed needles', () => {
    expect(filterEditableComboboxOptions(models, null)).toBe(models)
    expect(filterEditableComboboxOptions(models, '')).toBe(models)
    expect(filterEditableComboboxOptions(models, '  demo  ').map((option) => option.value)).toEqual(
      ['demo-model-large', 'demo-model-small'],
    )
    expect(filterEditableComboboxOptions(models, 'SMALL').map((option) => option.value)).toEqual([
      'demo-model-small',
    ])
    expect(filterEditableComboboxOptions(models, 'legacy').map((option) => option.value)).toEqual([
      'legacy-model',
    ])
  })
})
