import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import css from './AttachmentStrip.module.css'

export function AttachmentStrip({
  className,
  layout = 'list',
  children,
}: {
  className?: string
  layout?: 'list' | 'grid' | 'row'
  children: ReactNode
}) {
  return (
    <ul
      role="list"
      className={[css.strip, layout === 'grid' && css.grid, layout === 'row' && css.row, className]
        .filter(Boolean)
        .join(' ')}
    >
      {children}
    </ul>
  )
}

export function AttachmentItem({ className, children, ...props }: ComponentPropsWithoutRef<'li'>) {
  return (
    <li {...props} className={[css.item, className].filter(Boolean).join(' ')}>
      {children}
    </li>
  )
}
