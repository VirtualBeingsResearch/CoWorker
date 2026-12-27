import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { Close } from '../icons/index.js'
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
  const removeButton = onRemove ? (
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
      <Close size={12} />
    </button>
  ) : null

  if (onClick && !onRemove) {
    return (
      <button
        {...props}
        type="button"
        disabled={disabled}
        onClick={onClick}
        data-cw-chip=""
        data-cw-tone={tone}
        className={classes}
      >
        <span className={css.label}>{children}</span>
        {actionIcon}
      </button>
    )
  }

  if (onClick && onRemove) {
    return (
      <span
        {...props}
        data-cw-chip=""
        data-cw-tone={tone}
        data-cw-chip-split=""
        className={classes}
      >
        <button type="button" className={css.action} disabled={disabled} onClick={onClick}>
          <span className={css.label}>{children}</span>
          {actionIcon}
        </button>
        {removeButton}
      </span>
    )
  }

  return (
    <span {...props} data-cw-chip="" data-cw-tone={tone} className={classes}>
      <span className={css.label}>{children}</span>
      {actionIcon}
      {removeButton}
    </span>
  )
}
