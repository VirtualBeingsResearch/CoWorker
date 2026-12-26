import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import css from './Chip.module.css'

export type ChipTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type ChipProps = ComponentPropsWithoutRef<'span'> & {
  tone?: ChipTone
  /** Provided handlers render a remove affordance inside the chip. */
  onRemove?: () => void
  /** Names the remove affordance for assistive technology. */
  removeLabel?: string
  /** Extra trailing affordance beside the label (e.g. an icon action). */
  actionIcon?: ReactNode
  /** Provided handlers render the chip as a pressable button. */
  onClick?: () => void
  disabled?: boolean
}

/** A compact removable data item: rule entries, overrides, selected objects.
    `Tag` stays read-only annotation and `Pill` stays a persistent filter. */
export function Chip({
  tone = 'neutral',
  onRemove,
  removeLabel,
  actionIcon,
  onClick,
  disabled,
  className,
  children,
  ...props
}: ChipProps) {
  const classes = [css.chip, className].filter(Boolean).join(' ')
  const body = (
    <>
      <span className={css.label}>{children}</span>
      {actionIcon}
      {onRemove && (
        <button
          type="button"
          className={css.remove}
          disabled={disabled}
          aria-label={removeLabel}
          title={removeLabel}
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
        >
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none">
            <path
              d="m4 4 8 8M12 4l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
    </>
  )
  if (onClick) {
    return (
      <button
        {...props}
        type="button"
        disabled={disabled}
        onClick={onClick}
        data-cw-chip={tone}
        className={classes}
      >
        {body}
      </button>
    )
  }
  return (
    <span {...props} data-cw-chip={tone} className={classes}>
      {body}
    </span>
  )
}
