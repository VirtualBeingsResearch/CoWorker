import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import { filterEditableComboboxOptions, type EditableComboboxOption } from './comboboxOptions'
import { resolveSelectMenuLeft, resolveSelectMenuPlacement, SELECT_MENU_MARGIN } from './selectMenu'

type EditableComboboxProps = {
  id: string
  value: string
  options: EditableComboboxOption[]
  onChange: (value: string) => void
  placeholder?: string
  emptyMessage: string
  toggleLabel: string
  maxLength?: number
  normalize?: (value: string) => string
}

type MenuPosition = { left: number; top: number; width: number; maxHeight: number; placed: boolean }

/** The open popup matches Select's viewport cap so long lists scroll inside the viewport. */
const MENU_MAX_HEIGHT = 340
const MENU_MAX_VIEWPORT_SHARE = 0.4
const UNPLACED_MENU: MenuPosition = { left: 0, top: 0, width: 0, maxHeight: 0, placed: false }

export function EditableCombobox({
  id,
  value,
  options,
  onChange,
  placeholder,
  emptyMessage,
  toggleLabel,
  maxLength,
  normalize = (next) => next,
}: EditableComboboxProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState<string | null>(null)
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const [menu, setMenu] = useState<MenuPosition>(UNPLACED_MENU)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLUListElement | null>(null)
  const optionRefs = useRef<Array<HTMLLIElement | null>>([])
  // Hovering must not scroll the menu under the pointer; keys and opening still reveal the active option.
  const revealActiveRef = useRef(true)
  const listboxId = `${id}-options`
  const visibleOptions = useMemo(
    () => filterEditableComboboxOptions(options, query),
    [options, query],
  )
  const highlightedId = highlightedIndex >= 0 ? `${id}-option-${highlightedIndex}` : undefined

  const closeMenu = () => {
    setOpen(false)
    setQuery(null)
    setHighlightedIndex(-1)
    setMenu(UNPLACED_MENU)
  }
  const openAll = () => {
    const selectedIndex = options.findIndex((option) => option.value === value)
    revealActiveRef.current = true
    setQuery(null)
    setHighlightedIndex(selectedIndex)
    setOpen(true)
  }
  const choose = (next: string) => {
    onChange(next)
    closeMenu()
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }
  const moveHighlight = (direction: 1 | -1) => {
    if (!visibleOptions.length) {
      setHighlightedIndex(-1)
      return
    }
    revealActiveRef.current = true
    setHighlightedIndex((current) =>
      current < 0
        ? direction > 0
          ? 0
          : visibleOptions.length - 1
        : (current + direction + visibleOptions.length) % visibleOptions.length,
    )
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
      const viewportWidth = window.innerWidth
      const width = Math.max(0, Math.min(anchor.width, viewportWidth - SELECT_MENU_MARGIN * 2))
      // Measure wrapped option heights at the popup's target width before choosing above or below.
      menuElement.style.width = `${width}px`
      const frame = menuElement.offsetHeight - menuElement.clientHeight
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
      const next: MenuPosition = {
        left: resolveSelectMenuLeft({ anchorLeft: anchor.left, menuWidth: width, viewportWidth }),
        top: placement.top,
        width,
        maxHeight: Math.min(placement.maxHeight, heightCap),
        placed: true,
      }
      setMenu((current) =>
        current.placed &&
        current.left === next.left &&
        current.top === next.top &&
        current.width === next.width &&
        current.maxHeight === next.maxHeight
          ? current
          : next,
      )
    }
    const onScroll = (event: Event) => {
      if (event.target === menuElement) return
      place()
    }
    place()
    // Scroll arrives without bubbling, so capture it to follow every scrolling ancestor.
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onScroll, true)
    const observer = new ResizeObserver(place)
    observer.observe(root)
    observer.observe(menuElement)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
      observer.disconnect()
    }
  }, [open, visibleOptions])

  useEffect(() => {
    const menuElement = menuRef.current
    const option = optionRefs.current[highlightedIndex]
    if (!open || !menu.placed || !revealActiveRef.current || !menuElement || !option) return
    const menuTop = menuElement.getBoundingClientRect().top + menuElement.clientTop
    const menuStyle = getComputedStyle(menuElement)
    const viewTop = menuTop + parseFloat(menuStyle.paddingTop)
    const viewBottom = menuTop + menuElement.clientHeight - parseFloat(menuStyle.paddingBottom)
    const optionTop = option.getBoundingClientRect().top
    const optionBottom = optionTop + option.offsetHeight
    if (optionTop < viewTop) menuElement.scrollTop -= viewTop - optionTop
    else if (optionBottom > viewBottom) menuElement.scrollTop += optionBottom - viewBottom
  }, [open, menu.placed, highlightedIndex, visibleOptions])

  return (
    <>
      <div className={`editable-combobox${open ? ' open' : ''}`} ref={rootRef}>
        <input
          id={id}
          ref={inputRef}
          role="combobox"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={open ? highlightedId : undefined}
          autoComplete="off"
          spellCheck={false}
          maxLength={maxLength}
          value={value}
          placeholder={placeholder}
          onFocus={() => {
            if (!open) openAll()
          }}
          onClick={() => {
            if (!open) openAll()
          }}
          onChange={(event) => {
            const next = normalize(event.target.value)
            onChange(next)
            setQuery(next)
            setHighlightedIndex(-1)
            setOpen(true)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (!open) openAll()
              else moveHighlight(1)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (!open) openAll()
              else moveHighlight(-1)
            } else if (event.key === 'Enter' && open) {
              if (highlightedIndex >= 0 && visibleOptions[highlightedIndex]) {
                event.preventDefault()
                choose(visibleOptions[highlightedIndex].value)
              } else {
                closeMenu()
              }
            } else if (event.key === 'Escape' && open) {
              event.preventDefault()
              event.stopPropagation()
              closeMenu()
            } else if (event.key === 'Tab') {
              closeMenu()
            }
          }}
        />
        <button
          type="button"
          className="editable-combobox-toggle"
          aria-label={toggleLabel}
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            if (open) closeMenu()
            else openAll()
            inputRef.current?.focus({ preventScroll: true })
          }}
        >
          <ChevronDown size={15} />
        </button>
      </div>
      {/* Portaled to <body> so combobox popups escape clipped workbenches, lists, and dialogs. */}
      {open &&
        createPortal(
          <ul
            className="editable-combobox-listbox"
            id={listboxId}
            role="listbox"
            ref={menuRef}
            style={
              menu.placed
                ? { left: menu.left, top: menu.top, width: menu.width, maxHeight: menu.maxHeight }
                : { left: 0, top: 0, visibility: 'hidden' }
            }
          >
            {visibleOptions.length ? (
              visibleOptions.map((option, index) => (
                <li
                  id={`${id}-option-${index}`}
                  ref={(node) => {
                    optionRefs.current[index] = node
                  }}
                  className={`${index === highlightedIndex ? 'active' : ''}${option.value === value ? ' selected' : ''}`}
                  role="option"
                  aria-selected={option.value === value}
                  key={option.value}
                  onMouseEnter={() => {
                    revealActiveRef.current = false
                    setHighlightedIndex(index)
                  }}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => choose(option.value)}
                >
                  <span>
                    <b>{option.value}</b>
                    {option.label && option.label !== option.value && <small>{option.label}</small>}
                  </span>
                  <span className="editable-combobox-option-end">
                    {option.detail && <em>{option.detail}</em>}
                    {option.value === value && <Check size={14} />}
                  </span>
                </li>
              ))
            ) : (
              <li className="editable-combobox-empty" role="status">
                {emptyMessage}
              </li>
            )}
          </ul>,
          document.body,
        )}
    </>
  )
}
