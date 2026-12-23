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
import { observeOutsideDismiss } from '../hooks/outsideDismiss.js'
import { useAnchoredPopup } from '../hooks/anchoredPopup.js'
import positionCss from '../hooks/anchoredPopup.module.css'
import { Button, type ButtonProps } from './Button.js'
import { MenuSurface } from './MenuSurface.js'
import { ANCHORED_MENU_MIN_WIDTH } from './selectMenu.js'
import css from './Menu.module.css'

type Edge = 'first' | 'last'

export type MenuHandle = { focus: (edge?: Edge) => void }

type MenuProps = Omit<ComponentPropsWithoutRef<'div'>, 'onKeyDown' | 'role'> & {
  initialFocus?: Edge | false
  onDismiss: (reason: 'escape' | 'tab' | 'outside') => void
  /** Portal target. A floating menu also needs `anchor` for placement. */
  container?: HTMLElement
  /** Trigger the floating menu aligns to and escapes clipping with. */
  anchor?: HTMLElement | null
  /** Width floor for a floating menu; long labels get room without wrapping. */
  minWidth?: number
  /** Height cap for a floating menu. The available viewport space still wins. */
  maxHeight?: number
}

function menuRows(menu: HTMLDivElement) {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[data-cw-menu-row]')).filter(
    (row) =>
      row.closest('[role="menu"]') === menu &&
      !row.closest('[hidden]') &&
      row.getAttribute('aria-disabled') !== 'true',
  )
}

const TAB_STOPS =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'

/** Tab follows the trigger's place in the page, not the portal's DOM position. */
function tabStopAfter(anchor: HTMLElement, menu: HTMLElement | null) {
  const stops = Array.from(anchor.ownerDocument.querySelectorAll<HTMLElement>(TAB_STOPS)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !menu?.contains(element) &&
      !element.closest('[inert], [hidden]') &&
      element.getClientRects().length > 0,
  )
  const current = stops.indexOf(anchor)
  return stops.slice(current < 0 ? stops.length : current + 1).find((element) => element !== anchor)
}

/** An inline action menu; pass `container` + `anchor` to float it beside a trigger
    and escape clipped layouts. The caller owns the trigger, mount point, and focus
    after dismissal: restore trigger focus for 'escape'; after 'tab' the browser has
    already moved focus, so do not steal it back. A pointer press or focus move
    outside the menu and its anchor dismisses with 'outside', which like 'tab'
    must not grab focus back. */
export const Menu = forwardRef<MenuHandle, MenuProps>(function Menu(
  {
    initialFocus = 'first',
    onDismiss,
    className,
    container,
    anchor,
    minWidth,
    maxHeight,
    ...props
  },
  ref,
) {
  const menu = useRef<HTMLDivElement>(null)
  const anchorRef = useRef<HTMLElement | null>(null)
  anchorRef.current = anchor ?? null
  const { guards: guardComposition } = useCompositionGuard(menu)
  const tabDismissal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const floating = Boolean(container && anchor)
  useAnchoredPopup({
    container: floating ? (container ?? null) : null,
    anchorRef,
    surfaceRef: menu,
    content: props.children,
    minMenuWidth: minWidth ?? ANCHORED_MENU_MIN_WIDTH,
    maxHeight,
  })
  const focus = useCallback((edge: Edge = 'first') => {
    if (!menu.current) return
    const rows = menuRows(menu.current)
    rows[edge === 'first' ? 0 : rows.length - 1]?.focus()
  }, [])
  useImperativeHandle(ref, () => ({ focus }), [focus])
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  useEffect(() => {
    const owner = menu.current?.ownerDocument
    if (!owner) return
    const observer = observeOutsideDismiss(owner, {
      surfaces: () => [menu.current, anchorRef.current],
      onDismiss: () => onDismissRef.current('outside'),
    })
    return observer.dispose
  }, [])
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
      if (floating && !event.shiftKey) {
        const next = tabStopAfter(anchorRef.current ?? event.currentTarget, menu.current)
        if (next) {
          event.preventDefault()
          onDismiss('tab')
          next.focus()
        }
        return
      }
      if (floating) {
        event.preventDefault()
        onDismiss('tab')
        anchorRef.current?.focus()
        return
      }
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
      container={container}
      className={[floating ? positionCss.anchored : undefined, css.rows, className]
        .filter(Boolean)
        .join(' ')}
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
