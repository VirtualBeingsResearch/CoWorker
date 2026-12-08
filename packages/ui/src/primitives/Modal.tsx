import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type RefObject } from 'react'
import css from './Modal.module.css'

type ModalProps = Omit<ComponentPropsWithoutRef<'dialog'>, 'open' | 'onCancel' | 'onClose'> & {
  onDismiss: () => void
  initialFocus?: RefObject<HTMLElement | null>
  dismissOnBackdrop?: boolean
}

/** Mount to open. The native top layer handles focus containment and restoration. */
export function Modal({
  onDismiss,
  initialFocus,
  dismissOnBackdrop,
  className,
  onPointerDown,
  ...props
}: ModalProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    initialFocus?.current?.focus({ preventScroll: true })
    return () => element.close()
  }, [initialFocus])

  return (
    <dialog
      {...props}
      ref={dialog}
      data-cw-modal
      className={[css.modal, className].filter(Boolean).join(' ')}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        if (
          !dismissOnBackdrop ||
          event.defaultPrevented ||
          event.button !== 0 ||
          event.target !== event.currentTarget
        )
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
        event.preventDefault()
        onDismiss()
      }}
    />
  )
}
