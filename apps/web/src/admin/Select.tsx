import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import {
  appendSelectTypeahead,
  findSelectTypeaheadIndex,
  flattenSelectEntries,
  isSelectOptionGroup,
  moveSelectIndex,
  resolveSelectMenuLeft,
  resolveSelectMenuPlacement,
  SELECT_MENU_MARGIN,
  type SelectEntry,
  type SelectOption,
} from './selectMenu'

type SelectProps = {
  value: string
  /** Offered choices in menu order. A group renders its options under a heading. */
  options: SelectEntry[]
  onChange: (value: string) => void
  /** Accessible name, for a select that is not wrapped in a <label>. */
  'aria-label'?: string
  className?: string
}

type MenuPosition = {
  left: number
  top: number
  minWidth: number
  maxHeight: number
  placed: boolean
}

/** The open menu never grows past this height, or past this share of the viewport. */
const MENU_MAX_HEIGHT = 340
const MENU_MAX_VIEWPORT_SHARE = 0.4
const UNPLACED_MENU: MenuPosition = { left: 0, top: 0, minWidth: 0, maxHeight: 0, placed: false }

/**
 * Themed single-choice select for the console. The closed control is a
 * read-only text input so it keeps the shared field styling and native
 * <label> association, while the menu is rendered in a portal: many selects
 * live inside clipped lists, sticky bars, and dialogs that would cut an
 * in-place menu off.
 */
export function Select({
  value,
  options,
  onChange,
  'aria-label': ariaLabel,
  className = '',
}: SelectProps) {
  const [open, setOpen] = useState(false)
  const [activeValue, setActiveValue] = useState<string | null>(null)
  const [menu, setMenu] = useState<MenuPosition>(UNPLACED_MENU)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLUListElement | null>(null)
  const optionRefs = useRef<Array<HTMLLIElement | null>>([])
  const typedRef = useRef({ query: '', at: 0 })
  // Hovering must not scroll the menu under the pointer; keys and opening still reveal the active option.
  const revealActiveRef = useRef(true)
  const listboxId = useId()

  const flatOptions = flattenSelectEntries(options)
  const selectedIndex = flatOptions.findIndex((option) => option.value === value)
  const activeIndex =
    activeValue === null ? -1 : flatOptions.findIndex((option) => option.value === activeValue)
  // A value that is not offered any more (a removed provider, say) is still readable.
  const selectedLabel = selectedIndex >= 0 ? flatOptions[selectedIndex].label : value
  const selectedOrFirst = selectedIndex >= 0 ? selectedIndex : 0

  const closeMenu = () => {
    setOpen(false)
    setActiveValue(null)
  }
  const openMenu = (index: number) => {
    const option = flatOptions[index]
    if (!option) return
    revealActiveRef.current = true
    setOpen(true)
    setActiveValue(option.value)
  }
  const choose = (next: string) => {
    if (next !== value) onChange(next)
    closeMenu()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const key = event.key
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openMenu(selectedOrFirst)
      else openMenu(moveSelectIndex(activeIndex, flatOptions.length, key === 'ArrowDown' ? 1 : -1))
    } else if ((key === 'Home' || key === 'End') && open) {
      event.preventDefault()
      openMenu(key === 'Home' ? 0 : flatOptions.length - 1)
    } else if (key === 'Enter' || key === ' ') {
      // Enter must not submit a surrounding form, and Space must not scroll the page.
      event.preventDefault()
      if (open && activeIndex >= 0) choose(flatOptions[activeIndex].value)
      else openMenu(selectedOrFirst)
    } else if (key === 'Escape' && open) {
      // The menu is the topmost layer: closing it must not also close the dialog behind it.
      event.preventDefault()
      event.stopPropagation()
      closeMenu()
    } else if (key === 'Tab') {
      closeMenu()
    } else if (key.length === 1) {
      const now = Date.now()
      const query = appendSelectTypeahead(typedRef.current.query, key, now - typedRef.current.at)
      typedRef.current = { query, at: now }
      const index = findSelectTypeaheadIndex(flatOptions, query, open ? activeIndex : selectedIndex)
      if (index >= 0) {
        event.preventDefault()
        openMenu(index)
      }
    }
  }

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (
        target instanceof Node &&
        (rootRef.current?.contains(target) || menuRef.current?.contains(target))
      )
        return
      closeMenu()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  useLayoutEffect(() => {
    const root = rootRef.current
    const menuElement = menuRef.current
    if (!open || !root || !menuElement) return
    const place = () => {
      const anchor = root.getBoundingClientRect()
      const frame = menuElement.offsetHeight - menuElement.clientHeight
      const viewportWidth = window.innerWidth
      const heightCap = Math.min(
        MENU_MAX_HEIGHT,
        Math.round(window.innerHeight * MENU_MAX_VIEWPORT_SHARE),
      )
      const placement = resolveSelectMenuPlacement({
        anchorTop: anchor.top,
        anchorBottom: anchor.bottom,
        menuHeight: Math.min(menuElement.scrollHeight + frame, heightCap),
        viewportHeight: window.innerHeight,
      })
      const menuWidth = Math.min(
        Math.max(menuElement.getBoundingClientRect().width, anchor.width),
        viewportWidth - SELECT_MENU_MARGIN * 2,
      )
      const next: MenuPosition = {
        left: resolveSelectMenuLeft({ anchorLeft: anchor.left, menuWidth, viewportWidth }),
        top: placement.top,
        minWidth: anchor.width,
        maxHeight: Math.min(placement.maxHeight, heightCap),
        placed: true,
      }
      setMenu((current) =>
        current.placed &&
        current.left === next.left &&
        current.top === next.top &&
        current.minWidth === next.minWidth &&
        current.maxHeight === next.maxHeight
          ? current
          : next,
      )
    }
    place()
    // Scroll arrives without bubbling, so capture it to follow every scrolling ancestor.
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    const observer = new ResizeObserver(place)
    observer.observe(root)
    observer.observe(menuElement)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      observer.disconnect()
    }
  }, [open])

  useEffect(() => {
    const menuElement = menuRef.current
    const option = optionRefs.current[activeIndex]
    if (!open || !menu.placed || !revealActiveRef.current || !menuElement || !option) return
    const menuTop = menuElement.getBoundingClientRect().top + menuElement.clientTop
    const menuStyle = getComputedStyle(menuElement)
    const viewTop = menuTop + parseFloat(menuStyle.paddingTop)
    const viewBottom = menuTop + menuElement.clientHeight - parseFloat(menuStyle.paddingBottom)
    const optionTop = option.getBoundingClientRect().top
    const optionBottom = optionTop + option.offsetHeight
    if (optionTop < viewTop) menuElement.scrollTop -= viewTop - optionTop
    else if (optionBottom > viewBottom) menuElement.scrollTop += optionBottom - viewBottom
  }, [open, menu.placed, activeIndex])

  let optionIndex = -1
  // Releasing over an option also picks it, so press-drag-release works as in a native menu.
  const renderOption = (option: SelectOption) => {
    const index = ++optionIndex
    return (
      <li
        key={index}
        id={`${listboxId}-${index}`}
        ref={(node) => {
          optionRefs.current[index] = node
        }}
        className={`select-option${index === activeIndex ? ' active' : ''}${index === selectedIndex ? ' selected' : ''}`}
        role="option"
        aria-selected={index === selectedIndex}
        onPointerMove={() => {
          revealActiveRef.current = false
          setActiveValue(option.value)
        }}
        onPointerUp={(event) => {
          if (event.button === 0) choose(option.value)
        }}
        onClick={() => choose(option.value)}
      >
        <span>{option.label}</span>
        {index === selectedIndex && <Check size={14} aria-hidden="true" />}
      </li>
    )
  }

  return (
    <>
      <div
        className={`select${open ? ' open' : ''}${className ? ` ${className}` : ''}`}
        ref={rootRef}
      >
        <input
          className="select-input"
          type="text"
          readOnly
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={
            open && activeIndex >= 0 ? `${listboxId}-${activeIndex}` : undefined
          }
          aria-label={ariaLabel}
          autoComplete="off"
          spellCheck={false}
          value={selectedLabel}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            if (open) closeMenu()
            else openMenu(selectedOrFirst)
          }}
          onBlur={closeMenu}
          onKeyDown={handleKeyDown}
        />
        <span className="select-chevron" aria-hidden="true">
          <ChevronDown size={12} strokeWidth={2.4} />
        </span>
        {/* Stacks every label in the same cell so the control reserves the widest option, as a native select does. */}
        <span className="select-sizer" aria-hidden="true">
          {flatOptions.map((option, index) => (
            <span key={index}>{option.label}</span>
          ))}
        </span>
      </div>
      {/* Pointer presses inside the menu never move focus, so it stays on the combobox input. */}
      {open &&
        createPortal(
          <ul
            className="select-listbox"
            id={listboxId}
            role="listbox"
            ref={menuRef}
            style={{
              left: menu.left,
              top: menu.top,
              minWidth: menu.minWidth,
              maxHeight: menu.maxHeight,
              visibility: menu.placed ? 'visible' : 'hidden',
            }}
            onPointerDown={(event) => event.preventDefault()}
          >
            {options.map((entry, entryIndex) =>
              !isSelectOptionGroup(entry) ? (
                renderOption(entry)
              ) : (
                <li
                  className="select-group"
                  role="group"
                  aria-labelledby={`${listboxId}-group-${entryIndex}`}
                  key={`group-${entryIndex}`}
                >
                  <span className="select-group-label" id={`${listboxId}-group-${entryIndex}`}>
                    {entry.label}
                  </span>
                  <ul className="select-group-options" role="presentation">
                    {entry.options.map(renderOption)}
                  </ul>
                </li>
              ),
            )}
          </ul>,
          document.body,
        )}
    </>
  )
}
