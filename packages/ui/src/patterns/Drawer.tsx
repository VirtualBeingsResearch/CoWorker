import { useId, type ReactNode, type RefObject } from 'react'
import { IconButton, Modal } from '../primitives/index.js'
import { Close } from '../icons/index.js'
import { InspectorHeader } from './InspectorHeader.js'
import css from './Drawer.module.css'

export type DrawerSide = 'end' | 'start'
export type DrawerSize = 'sm' | 'md' | 'lg'

export type DrawerProps = {
  title: ReactNode
  eyebrow?: ReactNode
  description?: ReactNode
  closeLabel: string
  children: ReactNode
  footer?: ReactNode
  /** `end` hugs the inline end (right in LTR); `start` mirrors it. */
  side?: DrawerSide
  /** `sm`: 24rem, `md`: 36rem (default), `lg`: 46rem. */
  size?: DrawerSize
  /** Locks Escape, the backdrop and the close button while announcing busy state. */
  busy?: boolean
  /** Defaults to true; pass false when unsaved form state must not be lost. */
  dismissOnBackdrop?: boolean
  initialFocus?: RefObject<HTMLElement | null>
  onDismiss: () => void
  className?: string
  /** Replaces the scrolling body class for layouts that own their own scroll container. */
  bodyClassName?: string
}

/** A full-height side panel on the Modal primitive. Native top layer stacking
    keeps nested Select, Menu and Tooltip surfaces inside the drawer. */
export function Drawer({
  title,
  eyebrow,
  description,
  closeLabel,
  children,
  footer,
  side = 'end',
  size = 'md',
  busy,
  dismissOnBackdrop = true,
  initialFocus,
  onDismiss,
  className,
  bodyClassName,
}: DrawerProps) {
  const titleId = useId()
  const descriptionId = useId()
  const locked = Boolean(busy)
  function dismiss() {
    if (!locked) onDismiss()
  }
  return (
    <Modal
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      aria-busy={busy || undefined}
      data-cw-drawer-side={side}
      data-cw-drawer-size={size}
      initialFocus={initialFocus}
      dismissible={!locked}
      dismissOnBackdrop={dismissOnBackdrop}
      onDismiss={dismiss}
      className={[css.drawer, className].filter(Boolean).join(' ')}
    >
      <InspectorHeader
        className={css.header}
        title={title}
        titleId={titleId}
        eyebrow={eyebrow}
        description={description}
        descriptionId={description ? descriptionId : undefined}
        close={
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={closeLabel}
            disabled={busy}
            onClick={dismiss}
          >
            <Close />
          </IconButton>
        }
      />
      <div className={[css.body, bodyClassName].filter(Boolean).join(' ')}>{children}</div>
      {footer && <footer className={css.footer}>{footer}</footer>}
    </Modal>
  )
}
