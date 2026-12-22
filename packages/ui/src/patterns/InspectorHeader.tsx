import type { ReactNode } from 'react'
import css from './InspectorHeader.module.css'

/** Shared header for side inspectors. The container determines modal semantics. */
export function InspectorHeader({
  title,
  close,
  eyebrow,
  description,
  className,
}: {
  title: ReactNode
  close: ReactNode
  eyebrow?: ReactNode
  description?: ReactNode
  className?: string
}) {
  return (
    <header className={[css.header, className].filter(Boolean).join(' ')}>
      <div className={css.copy}>
        {eyebrow && <span>{eyebrow}</span>}
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {close}
    </header>
  )
}
