import { useId, type ReactNode, type RefObject } from 'react'
import { IconButton, Modal, type ModalProps } from '../primitives/index.js'
import { Close } from '../icons/index.js'
import css from './Dialog.module.css'

export type DialogSize = 'sm' | 'md' | 'lg'

export type DialogProps = {
  title: ReactNode
  eyebrow?: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  /** `sm`: 26rem, `md`: 36rem (default), `lg`: 56rem. */
  size?: DialogSize
  /** Provided values render a close icon button in the header corner. */
  closeLabel?: string
  /** Locks Escape, the backdrop and the close button while announcing busy state. */
  busy?: boolean
  /** Defaults to true; pass false when unsaved form state must not be lost. */
  dismissOnBackdrop?: boolean
  initialFocus?: RefObject<HTMLElement | null>
  onDismiss: () => void
  className?: string
  /** Replaces the scrolling body class for layouts that own their own scroll container. */
  bodyClassName?: string
  dialogProps?: Omit<
    ModalProps,
    'children' | 'onDismiss' | 'initialFocus' | 'dismissOnBackdrop' | 'dismissible' | 'className'
  >
}

/** A titled surface on the Modal primitive: fixed header, scrolling body, fixed footer. */
export function Dialog({
  title,
  eyebrow,
  description,
  children,
  footer,
  size = 'md',
  closeLabel,
  busy,
  dismissOnBackdrop = true,
  initialFocus,
  onDismiss,
  className,
  bodyClassName,
  dialogProps,
}: DialogProps) {
  const titleId = useId()
  const descriptionId = useId()
  const locked = Boolean(busy)
  function dismiss() {
    if (!locked) onDismiss()
  }
  return (
    <Modal
      {...dialogProps}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      aria-busy={busy || undefined}
      data-cw-dialog-size={size}
      initialFocus={initialFocus}
      dismissible={!locked}
      dismissOnBackdrop={dismissOnBackdrop}
      onDismiss={dismiss}
      className={[css.dialog, className].filter(Boolean).join(' ')}
    >
      <header className={css.header}>
        <div className={css.copy}>
          {eyebrow && <span className={css.eyebrow}>{eyebrow}</span>}
          <h2 id={titleId} className={css.title}>
            {title}
          </h2>
          {description && (
            <p id={descriptionId} className={css.description}>
              {description}
            </p>
          )}
        </div>
        {closeLabel && (
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={closeLabel}
            disabled={busy}
            onClick={dismiss}
          >
            <Close />
          </IconButton>
        )}
      </header>
      <div className={[css.body, bodyClassName].filter(Boolean).join(' ')}>{children}</div>
      {footer && <footer className={css.footer}>{footer}</footer>}
    </Modal>
  )
}
