import css from './ProgressBar.module.css'

export type ProgressBarProps = {
  value: number
  max?: number
  /** Accessible name for the meter. */
  label: string
  /** Human-readable value text; defaults to the numeric ratio. */
  valueText?: string
  tone?: 'accent' | 'success' | 'warning' | 'danger' | 'neutral'
  size?: 'sm' | 'md'
  className?: string
}

/** A labeled determinate meter. Color is semantic, never the only signal:
    pair `tone` with `valueText` when the ratio alone is ambiguous. */
export function ProgressBar({
  value,
  max = 100,
  label,
  valueText,
  tone = 'accent',
  size = 'md',
  className,
}: ProgressBarProps) {
  const bound = Number.isFinite(max) && max > 0 ? max : 100
  const safe = Number.isFinite(value) ? value : 0
  const clamped = Math.min(Math.max(safe, 0), bound)
  const ratio = bound > 0 ? clamped / bound : 0
  return (
    <div
      className={[css.bar, className].filter(Boolean).join(' ')}
      role="progressbar"
      aria-label={label}
      aria-valuenow={clamped}
      aria-valuemin={0}
      aria-valuemax={bound}
      aria-valuetext={valueText}
      data-cw-progress-tone={tone}
      data-cw-progress-size={size}
    >
      <span className={css.fill} style={{ transform: `scaleX(${ratio})` }} aria-hidden="true" />
    </div>
  )
}
