import type { ComponentPropsWithoutRef } from 'react'
import css from './Status.module.css'

export type StateDotTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type TagTone = StateDotTone | 'muted' | 'info' | 'attention'

export function Tag({
  children,
  tone = 'neutral',
  shape = 'tag',
  dot = false,
  className,
  ...props
}: ComponentPropsWithoutRef<'span'> & {
  tone?: TagTone
  /** `pill` renders a rounded capsule instead of the default rectangular tag. */
  shape?: 'tag' | 'pill'
  /** Prepends a status dot painted in the tag tone. */
  dot?: boolean
  [key: `data-${string}`]: string | boolean | undefined
}) {
  return (
    <span
      {...props}
      className={[css.tag, shape === 'pill' && css.pill, className].filter(Boolean).join(' ')}
      data-cw-tone={tone}
      data-cw-shape={shape}
    >
      {dot && (
        <StateDot
          tone={
            tone === 'info'
              ? 'accent'
              : tone === 'attention'
                ? 'warning'
                : tone === 'muted'
                  ? 'neutral'
                  : tone
          }
        />
      )}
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
