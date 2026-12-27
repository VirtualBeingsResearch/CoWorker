import type { ReactNode } from 'react'
import css from './InspectorHeader.module.css'

/** Shared header for side inspectors. The container determines modal semantics. */
export function InspectorHeader({
  title,
  close,
  eyebrow,
  description,
  titleId,
  descriptionId,
  className,
}: {
  title: ReactNode
  close: ReactNode
  eyebrow?: ReactNode
  description?: ReactNode
  titleId?: string
  descriptionId?: string
  className?: string
}) {
  return (
    <header className={[css.header, className].filter(Boolean).join(' ')}>
      <div className={css.copy}>
        {eyebrow && <span>{eyebrow}</span>}
        <h2 id={titleId}>{title}</h2>
        {description && <p id={descriptionId}>{description}</p>}
      </div>
      {close}
    </header>
  )
}
