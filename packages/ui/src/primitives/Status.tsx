import type { ComponentPropsWithoutRef } from 'react'
import css from './Status.module.css'

export type StateDotTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type TagTone = StateDotTone | 'muted' | 'info' | 'attention'

export function Tag({
  children,
  tone = 'neutral',
  className,
  ...props
}: ComponentPropsWithoutRef<'span'> & {
  tone?: TagTone
  [key: `data-${string}`]: string | boolean | undefined
}) {
  return (
    <span
      {...props}
      className={className ? `${css.tag} ${className}` : css.tag}
      data-cw-tone={tone}
    >
      {children}
    </span>
  )
}

/** Provide a localized label for a standalone dot. A dot beside matching text is decorative. */
export function StateDot({ tone = 'neutral', label }: { tone?: StateDotTone; label?: string }) {
  return (
    <span
      className={css.dot}
      data-cw-tone={tone}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  )
}

/** A visible connection label. The caller decides whether changes should be announced. */
export function ConnectionIndicator({ tone, label }: { tone: StateDotTone; label: string }) {
  return (
    <span className={css.connection} data-cw-tone={tone}>
      <StateDot tone={tone} />
      {label}
    </span>
  )
}
