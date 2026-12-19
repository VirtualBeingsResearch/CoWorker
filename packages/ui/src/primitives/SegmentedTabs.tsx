import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import css from './SegmentedTabs.module.css'

type SegmentTab<Value extends string> = {
  value: Value
  label: ReactNode
  disabled?: boolean
  props?: Record<`data-${string}`, string | boolean | undefined>
}

function tabId(tabsId: string, value: string) {
  return `${tabsId}-tab-${value}`
}

function panelId(tabsId: string, value: string) {
  return `${tabsId}-panel-${value}`
}

/** A labeled tablist with one Tab stop and page-controlled selection. Caller classes
    merge with zero-specificity defaults; the selected button also carries an `active`
    class for page CSS. */
export function SegmentedTabs<Value extends string>({
  tabsId,
  options,
  value,
  onChange,
  label,
  activation = 'automatic',
  className,
}: {
  tabsId: string
  options: readonly SegmentTab<Value>[]
  value: NoInfer<Value>
  onChange: (value: NoInfer<Value>) => void
  label: string
  activation?: 'automatic' | 'manual'
  className?: string
}) {
  const list = useRef<HTMLDivElement>(null)
  const { guards: guardComposition } = useCompositionGuard(list)
  const [focused, setFocused] = useState<Value>()
  const enabled = options.filter((option) => !option.disabled)
  // Keep a Tab stop and a readable selection even when every option is disabled.
  const entry =
    enabled.find((option) => option.value === (focused ?? value)) ?? enabled[0] ?? options[0]

  function activate(next: Value) {
    if (next !== value) onChange(next)
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, current: Value) {
    if (guardComposition(event.nativeEvent)) {
      if (event.key === 'Enter' || event.key === ' ') event.preventDefault()
      return
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const index = enabled.findIndex((option) => option.value === current)
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl'
    let next: number
    switch (event.key) {
      case 'Home':
        next = 0
        break
      case 'End':
        next = enabled.length - 1
        break
      default: {
        const step = (event.key === 'ArrowRight') !== rtl ? 1 : -1
        next = (index + step + enabled.length) % enabled.length
      }
    }
    const option = enabled[next]
    if (!option) return
    event.preventDefault()
    event.currentTarget.ownerDocument.getElementById(tabId(tabsId, option.value))?.focus()
    if (activation === 'automatic') activate(option.value)
  }

  return (
    <div
      ref={list}
      className={[css.tabs, className].filter(Boolean).join(' ')}
      role="tablist"
      aria-label={label}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined)
      }}
    >
      {options.map((option) => (
        <button
          {...option.props}
          key={option.value}
          type="button"
          role="tab"
          id={tabId(tabsId, option.value)}
          aria-controls={panelId(tabsId, option.value)}
          aria-selected={option.value === value}
          tabIndex={option === entry ? 0 : -1}
          className={option.value === value ? `${css.tab} active` : css.tab}
          disabled={option.disabled}
          onFocus={() => setFocused(option.value)}
          onClick={(event) => {
            event.currentTarget.focus()
            activate(option.value)
          }}
          onKeyDown={(event) => navigate(event, option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

/** Keep the panel ID in the DOM while unmounting the inactive panel's content. */
export function SegmentedTabPanel({
  tabsId,
  value,
  active,
  focusable,
  className,
  children,
}: {
  tabsId: string
  value: string
  active: boolean
  focusable?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <div
      role="tabpanel"
      id={panelId(tabsId, value)}
      aria-labelledby={tabId(tabsId, value)}
      hidden={!active}
      tabIndex={active && focusable ? 0 : undefined}
      className={className ? `${css.panel} ${className}` : css.panel}
    >
      {active && children}
    </div>
  )
}
