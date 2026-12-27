import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { usePortalContainer, PortalProvider } from '../hooks/portal.js'
import { useAnchoredPopup } from '../hooks/anchoredPopup.js'
import { observeOutsideDismiss } from '../hooks/outsideDismiss.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import positionCss from '../hooks/anchoredPopup.module.css'
import css from './Popover.module.css'

export type PopoverTriggerProps = {
  ref: (element: HTMLElement | null) => void
  onClick: () => void
  'aria-expanded': boolean
  'aria-haspopup': 'dialog'
  'aria-controls': string | undefined
}

export type PopoverProps = {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Interactive panel content; the render-prop form receives a close callback. */
  content: ReactNode | ((helpers: { close: () => void }) => ReactNode)
  /** Names the dialog role for assistive technology. */
  label: string
  minWidth?: number
  maxHeight?: number
  className?: string
  children: (trigger: PopoverTriggerProps) => ReactNode
}

/**
 * An interactive anchored panel: forms, pickers, small editors. Read-only
 * previews belong in HoverCard and single actions in Menu. Portals inside the
 * panel mount into the panel itself, so nested floating surfaces stay inside
 * the outside-dismiss surface without leaving the fixed positioning context.
 */
export function Popover({
  open: controlledOpen,
  defaultOpen,
  onOpenChange,
  content,
  label,
  minWidth,
  maxHeight,
  className,
  children,
}: PopoverProps) {
  const id = useId()
  const anchor = useRef<HTMLElement | null>(null)
  const surface = useRef<HTMLDivElement>(null)
  // State mirrors the surface element so nested floating surfaces can portal
  // into it from the first paint after it exists.
  const [surfaceEl, setSurfaceEl] = useState<HTMLDivElement | null>(null)
  const focusInside = useRef(false)
  const outsideDismiss = useRef(false)
  const { guards: guardComposition } = useCompositionGuard(anchor)
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen ?? false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange],
  )
  const close = useCallback(() => setOpen(false), [setOpen])
  const setAnchor = useCallback((element: HTMLElement | null) => {
    anchor.current = element
  }, [])
  const attachSurface = useCallback((element: HTMLDivElement | null) => {
    surface.current = element
    setSurfaceEl(element)
  }, [])

  // The portal container only resolves while open; the anchor keeps its own reference.
  const container = usePortalContainer(open ? anchor.current : null)
  useAnchoredPopup({
    container,
    anchorRef: anchor,
    surfaceRef: surface,
    minMenuWidth: minWidth,
    maxHeight,
    // Open state participates in the content identity: opening must trigger a
    // placement pass even when the caller passed a stable content render prop.
    content: open ? content : null,
  })

  useEffect(() => {
    if (!open) return
    const document = anchor.current?.ownerDocument
    if (!document) return
    outsideDismiss.current = false
    const dismiss = observeOutsideDismiss(document, {
      surfaces: () => [anchor.current, surface.current],
      onDismiss: () => {
        outsideDismiss.current = true
        close()
      },
    })
    return () => dismiss.dispose()
  }, [open, close])

  // Track whether focus lives inside the panel so Escape or programmatic close
  // hands it back to the trigger without stealing focus from an outside click.
  useEffect(() => {
    if (!open) return
    const document = anchor.current?.ownerDocument
    if (!document) return
    function onFocusIn(event: FocusEvent) {
      focusInside.current = surface.current?.contains(event.target as Node | null) ?? false
    }
    document.addEventListener('focusin', onFocusIn, true)
    return () => {
      document.removeEventListener('focusin', onFocusIn, true)
      const trigger = anchor.current
      if (
        !outsideDismiss.current &&
        focusInside.current &&
        trigger?.isConnected &&
        !trigger.matches(':focus')
      )
        trigger.focus({ preventScroll: true })
      focusInside.current = false
      outsideDismiss.current = false
    }
  }, [open])

  // Escape closes only this panel: preventing the default keeps an outer
  // dialog's cancel handler out of the path, IME composition is untouched, and
  // an open modal dialog nested inside the panel keeps ownership of Escape.
  useEffect(() => {
    if (!open) return
    const document = anchor.current?.ownerDocument
    if (!document) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || guardComposition(event)) return
      if (surface.current?.querySelector('dialog[open]')) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, close, guardComposition])

  const panel =
    open && container ? (
      <PortalProvider container={surfaceEl}>
        <div
          ref={attachSurface}
          id={id}
          role="dialog"
          aria-label={label}
          className={[positionCss.anchored, css.panel, className].filter(Boolean).join(' ')}
        >
          {typeof content === 'function' ? content({ close }) : content}
        </div>
      </PortalProvider>
    ) : null

  return (
    <>
      {children({
        ref: setAnchor,
        onClick: () => setOpen(!open),
        'aria-expanded': open,
        'aria-haspopup': 'dialog',
        'aria-controls': open && container ? id : undefined,
      })}
      {panel && container && createPortal(panel, container)}
    </>
  )
}
