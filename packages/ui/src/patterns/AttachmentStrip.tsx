import type { ReactNode } from 'react'
import css from './AttachmentStrip.module.css'

export function AttachmentStrip({
  className,
  layout = 'list',
  children,
}: {
  className?: string
  layout?: 'list' | 'grid'
  children: ReactNode
}) {
  return (
    <ul
      role="list"
      className={[css.strip, layout === 'grid' && css.grid, className].filter(Boolean).join(' ')}
    >
      {children}
    </ul>
  )
}

export function AttachmentItem({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return <li className={[css.item, className].filter(Boolean).join(' ')}>{children}</li>
}
