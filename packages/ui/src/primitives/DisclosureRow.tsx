import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import css from './DisclosureRow.module.css'

type DisclosureRowProps = ComponentPropsWithoutRef<'details'> & { summary: ReactNode }

/** Keeps native summary activation, the open attribute, and toggle events. */
export function DisclosureRow({ summary, children, ...props }: DisclosureRowProps) {
  return (
    <details {...props}>
      <summary className={css.summary}>{summary}</summary>
      {children}
    </details>
  )
}
