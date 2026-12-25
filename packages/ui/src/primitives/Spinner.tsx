import css from './Spinner.module.css'

export interface SpinnerProps {
  label: string
  size?: number
  className?: string
}

/** A busy indicator that names what it waits for. */
export function Spinner({ label, size = 14, className }: SpinnerProps) {
  return (
    <span
      className={[css.spinner, className].filter(Boolean).join(' ')}
      data-cw-spinner
      role="status"
      aria-label={label}
      style={{ width: size, height: size }}
    />
  )
}
