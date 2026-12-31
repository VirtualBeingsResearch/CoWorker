import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import css from './Tabs.module.css'

export type TabOption<Value extends string> = {
  value: Value
  label: ReactNode
  count?: ReactNode
  icon?: ReactNode
  disabled?: boolean
}

function tabId(tabsId: string, value: string) {
  return `${tabsId}-tab-${value}`
}

function panelId(tabsId: string, value: string) {
  return `${tabsId}-panel-${value}`
}

/** An underline-styled tablist with one Tab stop and arrow navigation,
    mirroring SegmentedTabs interaction. Pair with `TabPanel`. */
export type TabsProps<Value extends string> = {
  /** Omit for an internal id; pass a stable id when pairing with TabPanel. */
  tabsId?: string
  options: readonly TabOption<Value>[]
  value: NoInfer<Value>
  onChange: (value: NoInfer<Value>) => void
  label: string
  variant?: 'underline' | 'compact'
  activation?: 'automatic' | 'manual'
  className?: string
}

export function Tabs<Value extends string>({
  tabsId,
  options,
  value,
  onChange,
  label,
  variant = 'underline',
  activation = 'automatic',
  className,
}: TabsProps<Value>) {
  const generatedId = useId()
  const listId = tabsId ?? generatedId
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
    event.currentTarget.ownerDocument.getElementById(tabId(listId, option.value))?.focus()
    if (activation === 'automatic') activate(option.value)
  }

  return (
    <div
      ref={list}
      className={[css.tabs, className].filter(Boolean).join(' ')}
      role="tablist"
      aria-label={label}
      data-cw-tabs={variant}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined)
      }}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="tab"
          id={tabId(listId, option.value)}
          aria-controls={tabsId ? panelId(tabsId, option.value) : undefined}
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
          {option.icon && (
            <span className={css.icon} aria-hidden="true">
              {option.icon}
            </span>
          )}
          <span className={css.label}>{option.label}</span>
          {option.count !== undefined && option.count !== null && (
            <span className={css.count}>{option.count}</span>
          )}
        </button>
      ))}
    </div>
  )
}

/** Keep the panel ID in the DOM while unmounting the inactive panel's content. */
export type TabPanelProps = {
  /** Must match the `tabsId` passed to `Tabs`; internal ids cannot span components. */
  tabsId: string
  value: string
  active: boolean
  focusable?: boolean
  className?: string
  children: ReactNode
}

export function TabPanel({ tabsId, value, active, focusable, className, children }: TabPanelProps) {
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
