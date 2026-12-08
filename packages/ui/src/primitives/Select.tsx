import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type AriaAttributes,
  type KeyboardEvent,
  type Ref,
} from 'react'
import { usePortalContainer } from '../hooks/portal.js'
import { MenuSurface } from './MenuSurface.js'
import css from './Select.module.css'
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
} from './selectMenu.js'

export type SelectProps = Pick<
  AriaAttributes,
  'aria-label' | 'aria-labelledby' | 'aria-describedby' | 'aria-invalid'
> & {
  options: readonly SelectEntry[]
  value?: string | undefined
  defaultValue?: string | undefined
  onChange?: (value: string) => void
  name?: string | undefined
  required?: boolean | undefined
  disabled?: boolean | undefined
  id?: string | undefined
  className?: string | undefined
  triggerRef?: Ref<HTMLInputElement> | undefined
  search?: { label: string; emptyMessage: string } | undefined
}

type Placement = { left: number; top: number; width: number; maxHeight: number }

export function Select({
  options,
  value,
  defaultValue,
  onChange,
  name,
  required,
  disabled,
  id,
  className,
  triggerRef,
  search,
  'aria-label': label,
  'aria-labelledby': labelledBy,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
}: SelectProps) {
  const listboxId = useId()
  const validationId = `${listboxId}-validation`
  const root = useRef<HTMLSpanElement>(null)
  const trigger = useRef<HTMLInputElement | null>(null)
  const formControl = useRef<HTMLInputElement>(null)
  const listbox = useRef<HTMLUListElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const liveOpen = useRef(false)
  const handledMousePress = useRef(false)
  const setTrigger = useCallback(
    (element: HTMLInputElement | null) => {
      trigger.current = element
      if (typeof triggerRef === 'function') triggerRef(element)
      else if (triggerRef) (triggerRef as { current: HTMLInputElement | null }).current = element
    },
    [triggerRef],
  )
  const typed = useRef({ query: '', at: 0 })
  const revealActive = useRef(true)
  const [internalValue, setInternalValue] = useState(defaultValue)
  const [open, setOpen] = useState(false)
  const [activeValue, setActiveValue] = useState<string>()
  const [query, setQuery] = useState('')
  const [validationMessage, setValidationMessage] = useState('')
  const [placement, setPlacement] = useState<Placement>()
  const target = usePortalContainer(open ? trigger.current : null)
  const choices = flattenSelectEntries(options)
  const selected = value ?? internalValue ?? choices.find((option) => !option.disabled)?.value ?? ''
  const selectedLabel = choices.find((option) => option.value === selected)?.label ?? selected
  const needle = query.trim().toLocaleLowerCase()
  const isVisible = (option: SelectOption) => option.label.toLocaleLowerCase().includes(needle)
  const visibleChoices = choices.filter(isVisible)
  const enabledChoices = visibleChoices.filter((option) => !option.disabled)
  const firstValue = enabledChoices.some((option) => option.value === selected)
    ? selected
    : enabledChoices[0]?.value
  const highlighted = enabledChoices.some((option) => option.value === activeValue)
    ? activeValue
    : firstValue
  const activeIndex = visibleChoices.findIndex((option) => option.value === highlighted)
  const activeId = activeIndex < 0 ? undefined : `${listboxId}-${activeIndex}`

  function show(next = firstValue, reveal = true) {
    if (disabled || (!choices.length && !search)) return
    revealActive.current = reveal
    liveOpen.current = true
    setActiveValue(next)
    setOpen(true)
  }

  function close(restoreFocus = false) {
    liveOpen.current = false
    setOpen(false)
    setQuery('')
    setActiveValue(undefined)
    setPlacement(undefined)
    typed.current = { query: '', at: 0 }
    if (restoreFocus) trigger.current?.focus()
  }

  function choose(option: SelectOption | undefined) {
    if (!liveOpen.current || disabled || !option || option.disabled) return
    close(true)
    if (option.value) setValidationMessage('')
    if (option.value !== selected) {
      if (value === undefined) setInternalValue(option.value)
      onChange?.(option.value)
    }
  }

  function handleKey(event: KeyboardEvent<HTMLInputElement>, filter = false) {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    const { key } = event
    if (key === 'Tab' && open) {
      // Start tab navigation from the field's position, including if search was focused in a portal.
      close(filter)
      return
    }
    if (key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      const index = enabledChoices.findIndex((option) => option.value === highlighted)
      const next = moveSelectIndex(index, enabledChoices.length, key === 'ArrowDown' ? 1 : -1)
      show(open ? enabledChoices[next]?.value : firstValue)
      return
    }
    if (open && !filter && (key === 'Home' || key === 'End')) {
      event.preventDefault()
      show((key === 'Home' ? enabledChoices[0] : enabledChoices[enabledChoices.length - 1])?.value)
      return
    }
    if (key === 'Enter' || (!filter && key === ' ')) {
      event.preventDefault()
      if (open) choose(visibleChoices[activeIndex])
      else show()
      return
    }
    if (!filter && key.length === 1 && !search) {
      const now = Date.now()
      const nextQuery = appendSelectTypeahead(typed.current.query, key, now - typed.current.at)
      typed.current = { query: nextQuery, at: now }
      const index = findSelectTypeaheadIndex(
        choices,
        nextQuery,
        open ? activeIndex : choices.findIndex((option) => option.value === selected),
      )
      const match = choices[index]
      if (match) {
        event.preventDefault()
        show(match.value)
      }
    }
  }

  useEffect(() => {
    const form = formControl.current?.form ?? trigger.current?.form
    if (!form) return
    const reset = (event: Event) => {
      queueMicrotask(() => {
        if (event.defaultPrevented) return
        setInternalValue(defaultValue)
        setValidationMessage('')
        close()
      })
    }
    form.addEventListener('reset', reset)
    return () => form.removeEventListener('reset', reset)
  }, [defaultValue, name, required])

  useEffect(() => {
    if (!disabled || !open) return
    close()
  }, [disabled, open])

  useEffect(() => {
    const owner = trigger.current?.ownerDocument
    if (!open || !owner) return
    const outside = (event: PointerEvent | FocusEvent) => {
      const path = event.composedPath()
      if (
        (root.current && path.includes(root.current)) ||
        (popup.current && path.includes(popup.current))
      )
        return
      close()
    }
    owner.addEventListener('pointerdown', outside)
    owner.addEventListener('focusin', outside)
    return () => {
      owner.removeEventListener('pointerdown', outside)
      owner.removeEventListener('focusin', outside)
    }
  }, [open])

  useLayoutEffect(() => {
    const anchor = root.current
    const surface = popup.current
    const window = anchor?.ownerDocument.defaultView
    if (!open || !anchor || !surface || !window || !target) return
    const viewport = window.visualViewport
    function place() {
      if (!anchor || !surface || !window) return
      const bounds = anchor.getBoundingClientRect()
      const offsetLeft = viewport?.offsetLeft ?? 0
      const offsetTop = viewport?.offsetTop ?? 0
      const width = viewport?.width ?? window.innerWidth
      const height = viewport?.height ?? window.innerHeight
      const existing = surface.getBoundingClientRect()
      const list = listbox.current
      const chrome = list ? Math.max(0, existing.height - list.clientHeight) : 0
      const menuHeight = Math.min(
        chrome + (list?.scrollHeight ?? 0),
        Math.max(80, Math.min(340, height * 0.55)),
      )
      const vertical = resolveSelectMenuPlacement({
        anchorTop: bounds.top - offsetTop,
        anchorBottom: bounds.bottom - offsetTop,
        menuHeight,
        viewportHeight: height,
      })
      const menuWidth = Math.max(0, Math.min(bounds.width, width - SELECT_MENU_MARGIN * 2))
      const next = {
        left:
          offsetLeft +
          resolveSelectMenuLeft({
            anchorLeft: bounds.left - offsetLeft,
            menuWidth,
            viewportWidth: width,
          }),
        top: offsetTop + vertical.top,
        width: menuWidth,
        maxHeight: Math.min(vertical.maxHeight, menuHeight),
      }
      setPlacement((previous) =>
        previous &&
        previous.left === next.left &&
        previous.top === next.top &&
        previous.width === next.width &&
        previous.maxHeight === next.maxHeight
          ? previous
          : next,
      )
    }
    place()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined
    const visibility =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => {
            if (entries.some((entry) => !entry.isIntersecting)) close()
          })
        : undefined
    visibility?.observe(anchor)
    observer?.observe(anchor)
    observer?.observe(surface)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    return () => {
      visibility?.disconnect()
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
    }
  }, [open, target, visibleChoices.length])

  const positioned = placement !== undefined
  useLayoutEffect(() => {
    if (open && positioned) searchInput.current?.focus({ preventScroll: true })
  }, [open, positioned, target])

  useEffect(() => {
    const list = listbox.current
    const option = activeId ? list?.ownerDocument.getElementById(activeId) : null
    if (!open || !positioned || !list || !option || !revealActive.current) return
    const outer = list.getBoundingClientRect()
    const inner = option.getBoundingClientRect()
    if (inner.top < outer.top) list.scrollTop += inner.top - outer.top
    else if (inner.bottom > outer.bottom) list.scrollTop += inner.bottom - outer.bottom
  }, [activeId, open, positioned])

  let index = -1
  function renderOption(option: SelectOption) {
    if (!isVisible(option)) return null
    index++
    const current = option.value === selected
    return (
      <li
        key={option.value}
        id={`${listboxId}-${index}`}
        className={css.option}
        role="option"
        aria-selected={current}
        aria-disabled={option.disabled || undefined}
        data-cw-active={option.value === highlighted || undefined}
        onPointerMove={(event) => {
          if (!option.disabled && event.pointerType === 'mouse') show(option.value, false)
        }}
        onPointerDown={(event) => {
          if (event.pointerType === 'mouse') event.preventDefault()
        }}
        onPointerUp={(event) => {
          if (event.button === 0 && event.pointerType === 'mouse') choose(option)
        }}
        onClick={() => choose(option)}
      >
        <span>{option.label}</span>
        {current && (
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path
              d="m3.5 8 3 3 6-6"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </li>
    )
  }

  return (
    <>
      <span
        ref={root}
        className={[css.root, className].filter(Boolean).join(' ')}
        data-cw-select
        data-cw-open={open || undefined}
      >
        <input
          ref={setTrigger}
          id={id}
          data-cw-select-trigger
          className={css.trigger}
          type="text"
          readOnly
          inputMode="none"
          disabled={disabled}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={open && !search ? activeId : undefined}
          aria-label={label}
          aria-labelledby={labelledBy}
          aria-describedby={
            [describedBy, validationMessage ? validationId : ''].filter(Boolean).join(' ') ||
            undefined
          }
          aria-required={required || undefined}
          aria-invalid={validationMessage ? true : invalid}
          autoComplete="off"
          value={selectedLabel}
          onClick={(event) => {
            if (handledMousePress.current && event.detail > 0) return
            if (liveOpen.current) close()
            else show()
          }}
          onPointerDown={(event) => {
            // Mouse release over a row also selects it when the press began on the trigger.
            handledMousePress.current = event.button === 0 && event.pointerType === 'mouse'
            if (!handledMousePress.current) return
            event.preventDefault()
            if (liveOpen.current) close()
            else {
              trigger.current?.focus()
              show()
            }
          }}
          onKeyDown={(event) => handleKey(event)}
        />
        <svg
          className={css.chevron}
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
        >
          <path
            d="m4 6 4 4 4-4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className={css.sizer} aria-hidden="true">
          <span>{selectedLabel}</span>
          {choices.map((choice) => (
            <span key={choice.value}>{choice.label}</span>
          ))}
        </span>
        {(name || required) && (
          <input
            ref={formControl}
            className={css.formControl}
            tabIndex={-1}
            aria-hidden="true"
            type={required ? 'text' : 'hidden'}
            name={name}
            value={selected}
            required={required}
            disabled={disabled}
            onChange={() => {}}
            onInvalid={(event) => {
              event.preventDefault()
              setValidationMessage(event.currentTarget.validationMessage)
              trigger.current?.focus()
            }}
          />
        )}
      </span>
      {validationMessage && (
        <span id={validationId} className={css.validation} role="alert">
          {validationMessage}
        </span>
      )}
      {open && target && (
        <MenuSurface
          container={target}
          ref={popup}
          data-cw-select-popup
          style={{
            left: placement?.left,
            top: placement?.top,
            width: placement?.width,
            maxHeight: placement?.maxHeight,
            visibility: positioned ? 'visible' : 'hidden',
          }}
        >
          {search && (
            <input
              ref={searchInput}
              className={css.search}
              type="search"
              role="combobox"
              aria-label={search.label}
              aria-expanded="true"
              aria-controls={listboxId}
              aria-activedescendant={activeId}
              placeholder={search.label}
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value)
                setActiveValue(undefined)
                revealActive.current = true
              }}
              onKeyDown={(event) => handleKey(event, true)}
            />
          )}
          <ul
            ref={listbox}
            id={listboxId}
            role="listbox"
            aria-label={label}
            aria-labelledby={labelledBy}
            className={css.list}
            data-cw-scroll="overlay"
          >
            {options.map((entry, group) => {
              if (!isSelectOptionGroup(entry)) return renderOption(entry)
              if (!entry.options.some(isVisible)) return null
              const heading = `${listboxId}-group-${group}`
              return (
                <li key={heading} role="group" aria-labelledby={heading}>
                  <span id={heading} className={css.heading}>
                    {entry.label}
                  </span>
                  <ul role="presentation" className={css.group}>
                    {entry.options.map(renderOption)}
                  </ul>
                </li>
              )
            })}
          </ul>
          {search && !visibleChoices.length && (
            <div className={css.empty} role="status">
              {search.emptyMessage}
            </div>
          )}
        </MenuSurface>
      )}
    </>
  )
}
