import { useEffect, useLayoutEffect, useMemo, useRef, useState, type AriaAttributes } from 'react'
import { MenuSurface } from './MenuSurface.js'
import { usePortalContainer } from '../hooks/portal.js'
import { useActiveOptionScroll } from '../hooks/activeOptionScroll.js'
import { useAnchoredPopup } from '../hooks/anchoredPopup.js'
import positionCss from '../hooks/anchoredPopup.module.css'
import { filterEditableComboboxOptions, type EditableComboboxOption } from './comboboxOptions.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Input } from './FormControl.js'
import { ANCHORED_MENU_MIN_WIDTH } from './selectMenu.js'
import css from './EditableCombobox.module.css'

export type EditableComboboxProps = Pick<
  AriaAttributes,
  'aria-label' | 'aria-labelledby' | 'aria-describedby' | 'aria-invalid'
> & {
  id: string
  value: string
  options: readonly EditableComboboxOption[]
  onChange: (value: string) => void
  placeholder?: string
  emptyMessage: string
  toggleLabel: string
  maxLength?: number
  normalize?: (value: string) => string
  name?: string
  required?: boolean
  disabled?: boolean
}

export function EditableCombobox({
  id,
  value,
  options,
  onChange,
  placeholder,
  emptyMessage,
  toggleLabel,
  maxLength,
  normalize,
  name,
  required,
  disabled,
  ...inputAria
}: EditableComboboxProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState<string | null>(null)
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // `normalize` rewrites the committed value; the caret follows once React applies it.
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return
    const input = inputRef.current
    const caret = pendingCaret.current
    pendingCaret.current = null
    if (input) input.setSelectionRange(caret, caret)
  })
  const { guards: guardComposition } = useCompositionGuard(inputRef)
  const menuRef = useRef<HTMLDivElement>(null)
  // Hovering must not scroll the menu under the pointer.
  const revealActiveRef = useRef(true)
  const listboxId = `${id}-options`
  const target = usePortalContainer(open ? rootRef.current : null)
  const showing = open && !disabled && target !== null
  const visibleOptions = useMemo(
    () => filterEditableComboboxOptions(options, query),
    [options, query],
  )
  const highlighted = visibleOptions[highlightedIndex]
  const activeId = showing && highlighted ? `${id}-option-${highlightedIndex}` : undefined

  function closeMenu() {
    setOpen(false)
    setQuery(null)
    setHighlightedIndex(-1)
  }

  function openAll() {
    const selectedIndex = options.findIndex((option) => option.value === value)
    revealActiveRef.current = true
    setQuery(null)
    setHighlightedIndex(selectedIndex)
    setOpen(true)
  }

  function choose(next: string) {
    onChange(next)
    inputRef.current?.focus({ preventScroll: true })
    closeMenu()
  }

  function moveHighlight(direction: 1 | -1) {
    if (!visibleOptions.length) {
      setHighlightedIndex(-1)
      return
    }
    revealActiveRef.current = true
    setHighlightedIndex((current) => {
      if (current < 0 || current >= visibleOptions.length) {
        return direction > 0 ? 0 : visibleOptions.length - 1
      }
      return (current + direction + visibleOptions.length) % visibleOptions.length
    })
  }

  useEffect(() => {
    if (disabled && open) closeMenu()
  }, [disabled, open])

  useEffect(() => {
    if (!showing) return
    const doc = rootRef.current?.ownerDocument
    function onPointerDown(event: PointerEvent) {
      const path = event.composedPath()
      if (rootRef.current && path.includes(rootRef.current)) return
      if (menuRef.current && path.includes(menuRef.current)) return
      closeMenu()
    }
    doc?.addEventListener('pointerdown', onPointerDown)
    return () => doc?.removeEventListener('pointerdown', onPointerDown)
  }, [showing])

  const popupContainer = showing ? target : null
  useAnchoredPopup({
    container: popupContainer,
    anchorRef: rootRef,
    surfaceRef: menuRef,
    content: visibleOptions,
    minMenuWidth: ANCHORED_MENU_MIN_WIDTH,
  })
  useActiveOptionScroll({
    container: popupContainer,
    listRef: menuRef,
    revealRef: revealActiveRef,
    activeId,
    content: visibleOptions,
  })

  return (
    <>
      <div
        className={css.root}
        data-cw-editable-combobox
        data-cw-open={showing || undefined}
        ref={rootRef}
      >
        <Input
          {...inputAria}
          id={id}
          ref={inputRef}
          className={css.input}
          role="combobox"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={showing}
          aria-controls={showing ? listboxId : undefined}
          aria-activedescendant={activeId}
          autoComplete="off"
          spellCheck={false}
          maxLength={maxLength}
          value={value}
          placeholder={placeholder}
          name={name}
          required={required}
          disabled={disabled}
          onFocus={() => {
            if (!open) openAll()
          }}
          onClick={() => {
            if (!open) openAll()
          }}
          onChange={(event) => {
            const raw = event.currentTarget.value
            const next = normalize ? normalize(raw) : raw
            if (next !== raw) {
              // Trimming edges must not yank the caret to the end mid-typing.
              const shift = raw.length - next.length
              pendingCaret.current = Math.max(
                0,
                Math.min((event.currentTarget.selectionStart ?? raw.length) - shift, next.length),
              )
            }
            onChange(next)
            setQuery(next)
            setHighlightedIndex(-1)
            setOpen(true)
          }}
          onKeyDown={(event) => {
            if (guardComposition(event.nativeEvent)) return
            const { key } = event
            if (key === 'ArrowDown' || key === 'ArrowUp') {
              event.preventDefault()
              if (!open) openAll()
              else moveHighlight(key === 'ArrowDown' ? 1 : -1)
            } else if (key === 'Enter' && open) {
              if (highlighted) {
                event.preventDefault()
                choose(highlighted.value)
              } else {
                closeMenu()
              }
            } else if (key === 'Escape' && open) {
              event.preventDefault()
              event.stopPropagation()
              closeMenu()
            } else if (key === 'Tab') {
              closeMenu()
            }
          }}
        />
        <button
          type="button"
          className={css.toggle}
          aria-label={toggleLabel}
          aria-haspopup="listbox"
          aria-expanded={showing}
          aria-controls={showing ? listboxId : undefined}
          disabled={disabled}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            if (open) closeMenu()
            else openAll()
            inputRef.current?.focus({ preventScroll: true })
          }}
        >
          <svg
            aria-hidden="true"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      {showing && (
        <MenuSurface
          container={target}
          className={`${css.listbox} ${positionCss.anchored}`}
          id={listboxId}
          role="listbox"
          aria-labelledby={inputAria['aria-labelledby']}
          aria-label={inputAria['aria-label'] ?? toggleLabel}
          ref={menuRef}
          data-cw-scroll="overlay"
        >
          {visibleOptions.length ? (
            visibleOptions.map((option, index) => (
              <div
                id={`${id}-option-${index}`}
                className={css.option}
                data-cw-active={index === highlightedIndex || undefined}
                role="option"
                aria-selected={option.value === value}
                key={option.value}
                onPointerEnter={(event) => {
                  if (event.pointerType !== 'mouse') return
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
                <span className={css.optionEnd}>
                  {option.detail && <em>{option.detail}</em>}
                  {option.value === value && (
                    <svg
                      aria-hidden="true"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="m5 12 4 4L19 6" />
                    </svg>
                  )}
                </span>
              </div>
            ))
          ) : (
            <div className={css.empty} role="status">
              {emptyMessage}
            </div>
          )}
        </MenuSurface>
      )}
    </>
  )
}
