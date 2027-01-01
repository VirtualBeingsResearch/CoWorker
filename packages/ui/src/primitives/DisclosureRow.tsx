import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import css from './DisclosureRow.module.css'

export type DisclosureRowVariant = 'inline' | 'card'

export type DisclosureRowProps = Omit<ComponentPropsWithoutRef<'details'>, 'title'> & {
  summary: ReactNode
  /** Secondary line rendered below `summary` in the card header. */
  description?: ReactNode
  /** Trailing badge or status content before the chevron in the card header. */
  badge?: ReactNode
  /** Leading icon in the card header. */
  icon?: ReactNode
  /**
   * `card` renders a bordered card header with a trailing rotating chevron and a
   * divided body surface. `inline` (default) preserves the bare disclosure row.
   */
  variant?: DisclosureRowVariant
  /** Overrides the variant's default chevron visibility. */
  chevron?: boolean
  contentClassName?: string
  contentProps?: ComponentPropsWithoutRef<'div'>
}

export function DisclosureRow({
  summary,
  description,
  badge,
  icon,
  variant = 'inline',
  chevron,
  contentClassName,
  contentProps,
  className,
  children,
  ...props
}: DisclosureRowProps) {
  const isCard = variant === 'card'
  const showChevron = chevron ?? isCard

  const body =
    contentClassName !== undefined || isCard ? (
      <div
        {...contentProps}
        className={[contentClassName, isCard ? css.body : undefined].filter(Boolean).join(' ')}
      >
        {children}
      </div>
    ) : (
      children
    )

  if (!isCard) {
    return (
      <details {...props} data-cw-disclosure="" data-cw-variant="inline" className={className}>
        <summary className={css.summary}>{summary}</summary>
        {body}
      </details>
    )
  }

  return (
    <details
      {...props}
      data-cw-disclosure=""
      data-cw-variant={variant}
      className={[css.root, isCard && css.card, className].filter(Boolean).join(' ')}
    >
      <summary className={css.cardSummary}>
        {icon && <span className={css.icon}>{icon}</span>}
        {description ? (
          <span className={css.text}>
            <span className={css.title}>{summary}</span>
            <span className={css.description}>{description}</span>
          </span>
        ) : (
          summary
        )}
        {badge && <span className={css.badge}>{badge}</span>}
        {showChevron && (
          <span className={css.chevron} aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="m4 6 4 4 4-4"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        )}
      </summary>
      {body}
    </details>
  )
}
