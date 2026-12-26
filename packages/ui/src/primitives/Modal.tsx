import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type RefObject } from 'react'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { focusWithoutRing } from '../hooks/focus.js'
import css from './Modal.module.css'

export type ModalProps = Omit<
  ComponentPropsWithoutRef<'dialog'>,
  'open' | 'onCancel' | 'onClose'
> & {
  onDismiss: () => void
  initialFocus?: RefObject<HTMLElement | null>
  dismissOnBackdrop?: boolean
  /** `false` locks Escape and backdrop clicks, e.g. while a request is in flight. */
  dismissible?: boolean
}

/** Mount to open. The native top layer handles focus containment and restoration. */
export function Modal({
  onDismiss,
  initialFocus,
  dismissOnBackdrop,
  dismissible = true,
  className,
  onPointerDown,
  ...props
}: ModalProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { guardsCancel } = useCompositionGuard(dialog)
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    const target = initialFocus?.current
    if (target) {
      // Pointer-originated focus should not paint a ring; keyboard navigation still does.
      if (target.matches('input, textarea, select')) target.focus({ preventScroll: true })
      else focusWithoutRing(target, { preventScroll: true })
    }
    return () => element.close()
    // Mount-to-open contract: refs are stable, and a fresh ref object must not
    // close and reopen the dialog mid-session.
  }, [])

  return (
    <dialog
      {...props}
      ref={dialog}
      data-cw-modal
      className={[css.modal, className].filter(Boolean).join(' ')}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        if (!dismissible || !dismissOnBackdrop) return
        if (event.defaultPrevented || event.button !== 0 || event.target !== event.currentTarget)
          return
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < left ||
          event.clientX > right ||
          event.clientY < top ||
          event.clientY > bottom
        )
          onDismiss()
      }}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        if (dismissible && !guardsCancel()) onDismiss()
      }}
    />
  )
}
