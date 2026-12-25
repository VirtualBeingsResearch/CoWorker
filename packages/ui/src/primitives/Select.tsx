import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type AriaAttributes,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react'
import { usePortalContainer } from '../hooks/portal.js'
import { useActiveOptionScroll } from '../hooks/activeOptionScroll.js'
import { useAnchoredPopup } from '../hooks/anchoredPopup.js'
import positionCss from '../hooks/anchoredPopup.module.css'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { MenuSurface } from './MenuSurface.js'
import css from './Select.module.css'
import {
  ANCHORED_MENU_MIN_WIDTH,
  appendSelectTypeahead,
  findSelectTypeaheadIndex,
  flattenSelectEntries,
  isSelectOptionGroup,
  moveSelectIndex,
  SELECT_SEARCH_MIN_WIDTH,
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
  leadingIcon?: ReactNode
} & { [key: `data-${string}`]: string | number | boolean | undefined }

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
  leadingIcon,
  'aria-label': label,
  'aria-labelledby': labelledBy,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
  ...data
}: SelectProps) {
  const listboxId = useId()
  const validationId = `${listboxId}-validation`
  const root = useRef<HTMLSpanElement>(null)
  const trigger = useRef<HTMLInputElement | null>(null)
  const { guards: guardComposition } = useCompositionGuard(trigger)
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

  const close = useCallback((restoreFocus = false) => {
    liveOpen.current = false
    setOpen(false)
    setQuery('')
    setActiveValue(undefined)
    typed.current = { query: '', at: 0 }
    if (restoreFocus) trigger.current?.focus()
  }, [])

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
    if (guardComposition(event.nativeEvent) || event.ctrlKey || event.metaKey || event.altKey)
      return
    const { key } = event
    if (key === 'Tab' && open) {
      // Start tab navigation from the field's position, including if search was focused in a portal.
      close(filter)
      return
    }
    if (key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      // In search mode the first Escape clears the query; the second closes.
      if (filter && query) {
        setQuery('')
        const next = enabledChoices[0]?.value
        if (next !== undefined) setActiveValue(next)
        return
      }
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
    // Type-ahead works on the trigger even for searchable selects; the search
    // input filters through its own onChange instead.
    if (!filter && key.length === 1) {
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

  const popupContainer = open ? target : null
  useAnchoredPopup({
    container: popupContainer,
    anchorRef: root,
    surfaceRef: popup,
    listRef: listbox,
    minMenuWidth: search ? SELECT_SEARCH_MIN_WIDTH : ANCHORED_MENU_MIN_WIDTH,
    content: visibleChoices.length,
    onAnchorClipped: close,
  })

  useLayoutEffect(() => {
    if (popupContainer && popup.current?.hasAttribute('data-cw-positioned')) {
      searchInput.current?.focus({ preventScroll: true })
    }
  }, [popupContainer])

  useActiveOptionScroll({
    container: popupContainer,
    listRef: listbox,
    revealRef: revealActive,
    activeId,
    content: visibleChoices.length,
  })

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
        data-value={option.value}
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
        {...data}
        className={[css.root, className].filter(Boolean).join(' ')}
        data-cw-select
        data-cw-value={selected}
        data-cw-open={open || undefined}
        data-cw-leading-icon={Boolean(leadingIcon) || undefined}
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
        {leadingIcon && (
          <span className={css.leadingIcon} aria-hidden="true">
            {leadingIcon}
          </span>
        )}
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
          className={positionCss.anchored}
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
