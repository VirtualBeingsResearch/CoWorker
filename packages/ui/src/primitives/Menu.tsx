import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  type ComponentPropsWithoutRef,
  type KeyboardEvent,
} from 'react'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Button, type ButtonProps } from './Button.js'
import { MenuSurface } from './MenuSurface.js'
import css from './Menu.module.css'

type Edge = 'first' | 'last'

export type MenuHandle = { focus: (edge?: Edge) => void }

type MenuProps = Omit<ComponentPropsWithoutRef<'div'>, 'onKeyDown' | 'role'> & {
  initialFocus?: Edge | false
  onDismiss: (reason: 'escape' | 'tab') => void
}

function menuRows(menu: HTMLDivElement) {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[data-cw-menu-row]')).filter(
    (row) => row.closest('[role="menu"]') === menu && !row.closest('[hidden]'),
  )
}

/** An inline action menu. The caller owns its trigger, mount point, and focus after dismissal. */
export const Menu = forwardRef<MenuHandle, MenuProps>(function Menu(
  { initialFocus = 'first', onDismiss, className, ...props },
  ref,
) {
  const menu = useRef<HTMLDivElement>(null)
  const { guards: guardComposition } = useCompositionGuard(menu)
  const tabDismissal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const focus = useCallback((edge: Edge = 'first') => {
    if (!menu.current) return
    const rows = menuRows(menu.current)
    rows[edge === 'first' ? 0 : rows.length - 1]?.focus()
  }, [])
  useImperativeHandle(ref, () => ({ focus }), [focus])
  useEffect(() => {
    if (initialFocus) focus(initialFocus)
  }, [focus, initialFocus])
  useEffect(() => () => clearTimeout(tabDismissal.current), [])

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || guardComposition(event.nativeEvent)) return
    const rows = menuRows(event.currentTarget)
    const index = rows.findIndex((row) => row === event.currentTarget.ownerDocument.activeElement)
    if (index === -1) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onDismiss('escape')
      return
    }
    if (event.key === 'Tab') {
      // Keep the menu row in the document until the browser moves focus.
      clearTimeout(tabDismissal.current)
      tabDismissal.current = setTimeout(() => onDismiss('tab'), 0)
      return
    }
    const next =
      event.key === 'ArrowDown'
        ? (index + 1) % rows.length
        : event.key === 'ArrowUp'
          ? (index + rows.length - 1) % rows.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? rows.length - 1
              : -1
    if (next !== -1) {
      event.preventDefault()
      rows[next]?.focus()
    }
  }

  return (
    <MenuSurface
      {...props}
      className={[css.rows, className].filter(Boolean).join(' ')}
      ref={menu}
      role="menu"
      onKeyDown={onKeyDown}
    />
  )
})

export function MenuGroup({ className, ...props }: Omit<ComponentPropsWithoutRef<'div'>, 'role'>) {
  return <div {...props} className={[css.rows, className].filter(Boolean).join(' ')} role="group" />
}

type MenuRowProps = Omit<
  ButtonProps,
  'role' | 'tabIndex' | 'type' | 'aria-disabled' | 'size' | 'variant'
>

export const MenuRow = forwardRef<HTMLButtonElement, MenuRowProps>(function MenuRow(
  { className, disabled, onClick, ...props },
  ref,
) {
  return (
    <Button
      {...props}
      ref={ref}
      variant="ghost"
      size="sm"
      className={[css.row, className].filter(Boolean).join(' ')}
      role="menuitem"
      tabIndex={-1}
      aria-disabled={disabled || undefined}
      data-cw-menu-row
      onClick={(event) => {
        if (disabled) event.preventDefault()
        else onClick?.(event)
      }}
    />
  )
})
